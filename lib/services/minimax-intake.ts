import 'server-only';

import { and, eq } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { accountsAccount, accountToken } from '@/lib/db/schema';
import { encryptSecret } from '@/lib/secrets/crypto';
import { accountPasswordAad } from '@/lib/services/accounts';
import { accountTokenAad } from '@/lib/services/account-tokens';
import { defaultAccountTitle } from '@/lib/accounts/import';
import { operationalDayKey } from '@/lib/accounts/accounting';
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
 *    нет — создаём (пароль, если прислали, шифруется мастер-ключом, AAD от id; не
 *    прислали — учётные данные аккаунта только пара, см. «Пароль — НЕ гейт
 *    приёма»); есть — обновляем пароль и название, НЕ трогая его учёт
 *    (`used_on`, `used_at`, журнал);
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
 * ## Правила пары (здесь, в одном месте)
 *
 * - **Пара — это access И refresh вместе.** Refresh одноразовый, и без него цепочку
 *   не продлить: `ensureLiveAccessToken` не отдаёт аккаунт, если нет хоть одного из
 *   двух. Поэтому половина пары — не «пара без токена», а **брак карточки**: принять
 *   её молча значит положить в базу строку, которая никогда не оживёт (в панели
 *   «Токен получен», а отдать нечего).
 * - **Пустое значение — присланное, но пустое.** Это брак карточки, а не «пары нет».
 *   Не прислать пару вовсе (поля не упомянуты) — законный случай: аккаунт
 *   принимается без пары, токен добывается позже.
 * - **Протухший access — не приговор.** Пара с refresh оживает сама: при выдаче мы
 *   продлеваем цепочку (`ensureLiveAccessToken`). Протухшую пару мы не выбрасываем
 *   (решение владельца 15.12: протухшее — это «требует входа», а не «списать»).
 * - **Брак карточки не оставляет полузаписи.** Пара разбирается ДО первой записи в
 *   базу: битая карточка не создаёт аккаунт и не затирает чужую пару.
 *
 * ## Пароль — НЕ гейт приёма (поломка вендора 15.12.2026)
 *
 * Правило было: «новый аккаунт без пароля — брак карточки, пришлите пароль, чтобы
 * завести новый вход». Оно держалось на обещании, которое вендор 15.12 сломал:
 *
 * - **Пароль не даёт пару.** У MiniMax нет гранта «пароль» (`grant_type=password` →
 *   HTTP 400, `lib/minimax/oauth.ts`): пару даёт только device-flow. Пароль в КАРМАНЕ
 *   лежит шифротекстом и копируется владельцем руками — в вход вендора он не идёт.
 * - **Вендор наш пароль не принимает.** `POST https://account.minimax.io/oauth2/login`
 *   → `1200058 "Password set but incorrect"` (живая проба 15.12, перепроверка 16.12:
 *   пять попыток подряд — тот же код): пароль, выставленный нашей рутиной, для вендора
 *   — неверный. Значит хранить его «на будущее» — хранить значение, которым нельзя
 *   воспользоваться.
 * - **Запрос кода подтверждения у вендора режет антибот — но НЕ ПОСТОЯННО.**
 *   `POST /v1/api/user/login/sms/send` → `1200063` («人机验证未通过», HTTP 200), четыре
 *   попытки подряд — тот же код (15.12, 20:21–20:35 МСК). Обход антибота не делали
 *   (решение владельца). Перепроверка 16.12: антибот НЕСТАБИЛЕН — человеческая проверка
 *   ответила HTTP 201, код пришёл письмом, аккаунт подтвердился. Поэтому на одном отказе
 *   мы не объявляем путь вендора закрытым (подробности — `docs/minimax.md`, раздел
 *   «Перепроверка 16.12: где вендор ломается и как»).
 *
 * Оговорка 16.12 (промт КАРМАНА #1570): **ссылка «Use email verification code» есть
 * НЕ на всех экранах** — на «Enter password» (пароль уже выставлен) она есть, на
 * «Create a password» (новый аккаунт) её нет вовсе (`1200056`). Значит для нового
 * аккаунта пароль выставить обязательно, и запрос кода идёт через эндпоинт, который
 * режет антибот. На контракт приёма это не влияет: пароль у нас и не гейт.
 *
 * Итог: карточка из локального пула, у которой есть **пара токенов** (добыта
 * device-flow'ом с живой сессией), но нет пароля — полноценная карточка. Раньше приём
 * её отбрасывал, и пул не мог расти именно тогда, когда вендор сломал регистрацию.
 *
 * Теперь:
 *
 * - **пароль не обязателен ни для нового аккаунта, ни для существующего** — прислали
 *   ⇒ шифруем и храним (владелец копирует его себе), не прислали ⇒ учётные данные
 *   аккаунта только пара токенов;
 * - **новая пара — полный учётный материал**: с ней аккаунт сразу «годен к выдаче»,
 *   а если цепочка оборвётся — новую пару даёт device-flow владельца (пароль для
 *   этого не нужен: вход вендора делает владелец в браузере);
 * - **половина пары — по-прежнему брак карточки** (см. «Правила пары»): асимметрия
 *   access/refresh — это дефект карточки, а не «аккаунт без пары».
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
  /**
   * Сохранён ли пароль аккаунта.
   *
   * `false` — учётные данные аккаунта только пара токенов (пароль не прислали или
   * прислали пустым). Это законное состояние, а не поломка: пару добывает
   * device-flow владельца, пароль для этого не нужен (см. «Пароль — НЕ гейт
   * приёма»). Сообщаем наружу, чтобы производитель видел: у этого аккаунта нет
   * пароля для копирования.
   */
  password: boolean;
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
 * Срок жизни access-токена чужой пары — в миллисекундах.
 *
 * Три источника, по убыванию точности:
 *
 * - `expires_at_ms` — абсолютный срок (производитель знает, когда пара добыта);
 * - `expires_in` — срок в СЕКУНДАХ от сейчас (так его отдаёт вендор:
 *   `expires_in = 43 200`); удобно, когда у производителя нет абсолютного времени;
 * - ничего не прислали — вендорские 12 часов.
 *
 * Неположительное значение — «срок не пришёл»: берём запасной (не ноль, не минус).
 */
function accessExpiryMs(item: MinimaxIntakeItem, now: Date): number {
  if (item.expires_at_ms && item.expires_at_ms > 0) return item.expires_at_ms;
  if (item.expires_in && item.expires_in > 0) return now.getTime() + item.expires_in * 1000;
  return now.getTime() + DEFAULT_ACCESS_LIFETIME_MS;
}

/**
 * Пара токенов из карточки — или `null`, если пару не прислали.
 *
 * Правила пары — здесь, в одном месте (см. раздел «Правила пары» выше):
 *
 * - не прислали пару вовсе → `null`: аккаунт принимается без пары;
 * - прислали половину (в том числе пустую строку) → **брак карточки**: выбросить
 *   карточку с внятной причиной, ничего не писать в базу.
 *
 * Токены обрезаются от пробелов: пара, прочитанная из файла, часто приходит с
 * хвостовой переводкой строки, а такой токен вендор не примет.
 */
function pairFromItem(item: MinimaxIntakeItem): { access: string; refresh: string } | null {
  const access = item.access_token?.trim();
  const refresh = item.refresh_token?.trim();
  if (access === undefined && refresh === undefined) return null;
  if (!access || !refresh) {
    throw new Error(
      'пара неполная: пришлите access и refresh вместе (без refresh цепочку не продлить) — либо не присылайте пару вовсе',
    );
  }
  return { access, refresh };
}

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
        password: false,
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
  // Пара разбирается ПЕРВОЙ: брак карточки не должен оставить полузапись (аккаунт
  // без пары или пара без аккаунта) и не должен затереть прежнюю пару.
  const pair = pairFromItem(item);

  const [existing] = await db
    .select({ id: accountsAccount.id })
    .from(accountsAccount)
    .where(and(eq(accountsAccount.userId, ownerId), eq(accountsAccount.email, email)))
    .limit(1);

  let accountId: number;
  let action: IntakeAccountResult['action'];
  /** Сохранён ли пароль: прислали (непустой) — да, нет — учётные данные только по паре. */
  const password = item.password?.trim() ?? '';

  if (existing) {
    accountId = existing.id;
    action = 'updated';
    // Пароль и название обновляем только если их прислали: пустое значение не
    // должно затирать то, что уже лежит (у карточки пароль может быть, а прислали
    // только пару токенов).
    const patch: Partial<typeof accountsAccount.$inferInsert> = { updatedAt: now.toISOString() };
    if (password) {
      const enc = encryptSecret(password, accountPasswordAad(accountId));
      patch.passwordCt = enc.ciphertext;
      patch.passwordIv = enc.iv;
      patch.passwordTag = enc.authTag;
    }
    if (item.title) patch.title = item.title;
    if (item.busy) {
      patch.usedAt = now.toISOString();
      // Метка — ОКНО суток (05:00 → 05:00 МСК), а не календарная московская дата:
      // в окне 00:00–05:00 МСК дата уже новая, а окно — ещё вчерашнее, и занятый
      // аккаунт не должен попасть в выдачу ни в одном из этих двух дней.
      patch.usedOn = operationalDayKey(now);
    }
    await db.update(accountsAccount).set(patch).where(eq(accountsAccount.id, accountId));
  } else {
    // НОВЫЙ аккаунт: пароль НЕ обязателен (см. «Пароль — НЕ гейт приёма»).
    // Учётные данные нового аккаунта — это его пара токенов (добыта device-flow'ом
    // с живой сессией владельца); пароль, если прислали, храним рядом, а если нет —
    // учётные данные только по паре. Прежнее правило («без пароля — брак карточки»)
    // ровно в тот момент, когда вендор сломал регистрацию, не пускало в пул карточки
    // с готовой парой — и пул не мог расти.
    const [created] = await db
      .insert(accountsAccount)
      .values({
        userId: ownerId,
        title: item.title?.trim() || defaultAccountTitle(email),
        email,
        passwordCt: '',
        passwordIv: '',
        passwordTag: '',
        ...(item.busy
          ? { usedAt: now.toISOString(), usedOn: operationalDayKey(now) }
          : {}),
      })
      .returning({ id: accountsAccount.id });
    accountId = created!.id;
    action = 'created';
    // Пароль шифруется с AAD от id — id известен только после вставки, поэтому
    // шифруем и дописываем здесь (как в `createAccount`).
    if (password) {
      const enc = encryptSecret(password, accountPasswordAad(accountId));
      await db
        .update(accountsAccount)
        .set({ passwordCt: enc.ciphertext, passwordIv: enc.iv, passwordTag: enc.authTag })
        .where(eq(accountsAccount.id, accountId));
    }
  }

  // Пара токенов: пришла — кладём (и перезаписываем прежнюю, если была).
  let tokenStored = false;
  if (pair) {
    const expiresAt = new Date(accessExpiryMs(item, now));
    const payload = JSON.stringify({
      access: pair.access,
      refresh: pair.refresh,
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
    password: Boolean(password),
    busy: Boolean(item.busy),
  };
}
