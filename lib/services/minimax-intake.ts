import 'server-only';

import { and, eq } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { accountsAccount, accountToken } from '@/lib/db/schema';
import { encryptSecret } from '@/lib/secrets/crypto';
import { accountPasswordAad } from '@/lib/services/accounts';
import { accountTokenAad } from '@/lib/services/account-tokens';
import { defaultAccountTitle } from '@/lib/accounts/import';
import { moscowToday } from '@/lib/accounts/rotation';
import { resolvePoolOwner, type PoolCallError } from '@/lib/services/minimax';
import type { MinimaxIntakeItem } from '@/lib/validation/account';

/**
 * Приём аккаунта в пул КАРМАНА по HTTP (заказ владельца 15.12.2026).
 *
 * ## Зачем эта ручка
 *
 * До 15.12 пул аккаунтов MiniMax жил на машине владельца (файлы карточек в
 * `C:\Users\valstan\minimax-accounts\pool`), а КАРМАН о нём не знал: в бою у
 * КАРМАНА не было НИ ОДНОЙ ручки, которая принимает аккаунт (в манифесте
 * деплоя — `accounts/available`, `renew`, `activations` и внутренний
 * `daily-bonus`). Импорт списка существовал только как Server Action в
 * интерфейсе владельца, а пара токенов могла попасть в базу только через
 * device-flow с ручным подтверждением в браузере.
 *
 * Владелец решил: КАРМАН — единый пул, локальный пул — источник, который сам в
 * него пополняется. Для этого нужна машинная ручка приёма.
 *
 * ## Что делает
 *
 * Для каждой записи тела:
 *
 * 1. **аккаунт** — по почте (один аккаунт на почту, уникальный индекс БД):
 *    нет — создаём (пароль шифруется мастер-ключом, AAD от id); есть — обновляем
 *    пароль и название, НЕ трогая его учёт (`used_on`, `used_at`, журнал);
 * 2. **пара токенов** — если прислана: кладём в `account_token` (шифротекст
 *    `{access, refresh}`, AAD от id аккаунта). С этого момента аккаунт «годен к
 *    выдаче», а цепочку КАРМАН продлевает сам: refresh одноразовый, но вендор
 *    отдаёт новую пару целиком (`ensureLiveAccessToken`);
 * 3. **занятость** — если прислано `busy: true`, аккаунт встаёт ЗАНЯТЫМ
 *    (`used_at` = сейчас, `used_on` = московская дата): держат десктоп, прод
 *    Сарафана или лайт-клиент — такой аккаунт не должен попасть в выдачу как
 *    свободный.
 *
 * ## Идемпотентность
 *
 * Приём **идемпотентен по почте**: повтор той же карточки не создаёт второго
 * аккаунта и не заводит вторую пару — он обновляет существующие. Поэтому
 * повтор после обрыва связи безопасен: незапринятое можно дослать, а принятое
 * не задваивается.
 *
 * ## Кто может звать
 *
 * Токен комнаты **с правом записи** (`can_write`) — как и у выдачи: приём
 * кладёт в базу учётные данные и пишет в аудит, это операция класса записи.
 * Read-only токен → 403, чужой токен → 401.
 *
 * ## Чего ручка НЕ делает
 *
 * - не отдаёт пароль наружу (он лежит в базе шифротекстом, как и раньше);
 * - не проверяет живость пары у вендора — живость проверяет отправитель
 *   (`GET credit/details`), а КАРМАН проверяет пару в момент выдачи;
 * - не трогает миграцию `0039_accounts_account_released_at` — ручка работает на
 *   существующих таблицах (`accounts_account`, `account_token`).
 */

export type IntakeAccountResult = {
  email: string;
  /** id аккаунта в КАРМАНЕ (null — запись не удалась). */
  id: number | null;
  /** Что сделано с аккаунтом. */
  action: 'created' | 'updated' | 'skipped';
  /** Пара токенов принята. */
  token: boolean;
  /** Аккаунт встал занятым. */
  busy: boolean;
  /** Почему не получилось (для `failed`). */
  reason?: string;
};

export type IntakeOutcome = {
  created: number;
  updated: number;
  skipped: number;
  failed: IntakeAccountResult[];
  accounts: IntakeAccountResult[];
};

/**
 * Срок жизни access-токена, если прислать не указали: 12 часов (вендорские
 * `expires_in = 43 200`). Взят из `lib/minimax/oauth.ts`? — нет: там это
 * константа модуля вендора, а тут нам нужен запасной срок для чужой пары.
 */
const DEFAULT_ACCESS_LIFETIME_MS = 12 * 60 * 60 * 1000;

/**
 * Принять порцию аккаунтов в пул владельца комнаты.
 *
 * Ошибки по одной записи не роняют порцию: каждая приходит отдельной строкой
 * в `failed`, а принятые считаются как принятые. Иначе одна битая карточка
 * уронила бы весь заход — а слив идёт сотнями.
 */
export async function intakeAccounts(
  rawToken: string,
  ip: string | null,
  items: MinimaxIntakeItem[],
  now: Date = new Date(),
): Promise<{ ok: true; outcome: IntakeOutcome } | { ok: false; error: PoolCallError }> {
  const resolved = await resolvePoolOwner(rawToken, ip);
  if (!resolved.ok) return resolved;
  const owner = resolved.owner;

  const outcome: IntakeOutcome = {
    created: 0,
    updated: 0,
    skipped: 0,
    failed: [],
    accounts: [],
  };

  for (const item of items) {
    const email = item.email.trim().toLowerCase();
    try {
      const result = await intakeOne(owner.id, email, item, now);
      outcome.accounts.push(result);
      if (result.action === 'created') outcome.created += 1;
      if (result.action === 'updated') outcome.updated += 1;
      if (result.action === 'skipped') outcome.skipped += 1;
    } catch (e) {
      const reason = e instanceof Error ? e.message : 'неизвестная ошибка';
      outcome.failed.push({
        email,
        id: null,
        action: 'skipped',
        token: false,
        busy: false,
        reason,
      });
    }
  }

  return { ok: true, outcome };
}

/** Одна запись: аккаунт (+пара токенов, +занятость). */
async function intakeOne(
  ownerId: number,
  email: string,
  item: MinimaxIntakeItem,
  now: Date,
): Promise<IntakeAccountResult> {
  const [existing] = await db
    .select({ id: accountsAccount.id })
    .from(accountsAccount)
    .where(and(eq(accountsAccount.userId, ownerId), eq(accountsAccount.email, email)))
    .limit(1);

  let accountId: number;
  let action: IntakeAccountResult['action'];

  if (existing) {
    accountId = existing.id;
    action = 'updated';
    // Пароль и название обновляем только если их прислали: пустое значение не
    // должно затирать то, что уже лежит (у карточки пароль может быть, а прислали
    // только пару токенов).
    const patch: Partial<typeof accountsAccount.$inferInsert> = { updatedAt: now.toISOString() };
    if (item.password) {
      const enc = encryptSecret(item.password, accountPasswordAad(accountId));
      patch.passwordCt = enc.ciphertext;
      patch.passwordIv = enc.iv;
      patch.passwordTag = enc.authTag;
    }
    if (item.title) patch.title = item.title;
    if (item.busy) {
      patch.usedAt = now.toISOString();
      patch.usedOn = moscowToday(now);
    }
    await db.update(accountsAccount).set(patch).where(eq(accountsAccount.id, accountId));
  } else {
    if (!item.password) {
      throw new Error('новый аккаунт без пароля: пароль нужен, чтобы завести новый вход');
    }
    const [created] = await db
      .insert(accountsAccount)
      .values({
        userId: ownerId,
        title: item.title?.trim() || defaultAccountTitle(email),
        email,
        passwordCt: '',
        passwordIv: '',
        passwordTag: '',
        ...(item.busy ? { usedAt: now.toISOString(), usedOn: moscowToday(now) } : {}),
      })
      .returning({ id: accountsAccount.id });
    accountId = created!.id;
    action = 'created';
    // Пароль шифруется с AAD от id — id известен только после вставки, поэтому
    // шифруем и дописываем здесь (как в `createAccount`).
    const enc = encryptSecret(item.password, accountPasswordAad(accountId));
    await db
      .update(accountsAccount)
      .set({ passwordCt: enc.ciphertext, passwordIv: enc.iv, passwordTag: enc.authTag })
      .where(eq(accountsAccount.id, accountId));
  }

  // Пара токенов: пришла — кладём (и перезаписываем прежнюю, если была).
  let tokenStored = false;
  if (item.access_token) {
    const expiresAt = new Date(
      item.expires_at_ms && item.expires_at_ms > 0
        ? item.expires_at_ms
        : now.getTime() + DEFAULT_ACCESS_LIFETIME_MS,
    );
    const payload = JSON.stringify({
      access: item.access_token,
      refresh: item.refresh_token ?? '',
    });
    const enc = encryptSecret(payload, accountTokenAad(accountId));
    await db
      .insert(accountToken)
      .values({
        userId: ownerId,
        accountId,
        ciphertext: enc.ciphertext,
        iv: enc.iv,
        authTag: enc.authTag,
        expiresAt: expiresAt.toISOString(),
      })
      .onConflictDoUpdate({
        target: accountToken.accountId,
        set: {
          ciphertext: enc.ciphertext,
          iv: enc.iv,
          authTag: enc.authTag,
          expiresAt: expiresAt.toISOString(),
          // Новая пара = цепочка не выдавалась: снимаем отметку «отдано».
          handedOverAt: null,
          updatedAt: now.toISOString(),
        },
      });
    tokenStored = true;
  }

  return {
    email,
    id: accountId,
    action,
    token: tokenStored,
    busy: Boolean(item.busy),
  };
}
