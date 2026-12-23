import 'server-only';
import { and, asc, eq, isNull, lte, or, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { tokenHarborAccount, type TokenHarborAccountRow } from '@/lib/db/schema';
import { ownership, type SessionUser } from '@/lib/auth/rbac';
import { decryptSecret, encryptSecret } from '@/lib/secrets/crypto';
import { isUniqueViolation } from '@/lib/db/pg-error';
import { resolvePoolOwner } from '@/lib/services/minimax';
import { logAudit } from '@/lib/services/secrets/internal';

/**
 * База аккаунтов TokenHarbor (заказ владельца 23.12.2026).
 *
 * Ключ можно использовать не чаще чем раз в 7 суток. Копирование ключа сразу
 * закрывает его на 7 суток + 1 час буфера: буфер не даёт взять ключ, который
 * вот-вот освободится, и получить отказ от TokenHarbor. До available_at ключ
 * нельзя скопировать повторно; «Освободить» снимает лимит досрочно.
 */

export const TOKENHARBOR_LIMIT_MS = 7 * 24 * 60 * 60 * 1000;
export const TOKENHARBOR_BUFFER_MS = 60 * 60 * 1000;
export const TOKENHARBOR_COOLDOWN_MS = TOKENHARBOR_LIMIT_MS + TOKENHARBOR_BUFFER_MS;
export const TOKENHARBOR_BASE_URL = 'https://tokenharbor.ai/v1';
export const TOKENHARBOR_MODEL_HINT = 'deepseek-v4.1-flash:free';

/** AAD шифротекста: привязывает ключ к владельцу и названию записи. */
export function tokenHarborAad(userId: number, name: string): string {
  return `tokenharbor:account:${userId}:${name}`;
}

/** Когда ключ снова станет доступен: usedAt + 7 суток + 1 час. */
export function tokenHarborAvailableAt(usedAt: Date | string): string {
  const ms = new Date(usedAt).getTime();
  if (!Number.isFinite(ms)) throw new Error('Некорректное время использования ключа');
  return new Date(ms + TOKENHARBOR_COOLDOWN_MS).toISOString();
}

/** Свободен ли ключ: никогда не использовался или буфер уже прошёл. */
export function isTokenHarborAvailable(
  availableAt: string | null | undefined,
  now: Date | string | number = new Date(),
): boolean {
  if (!availableAt) return true;
  const nowMs = typeof now === 'number' ? now : new Date(now).getTime();
  return new Date(availableAt).getTime() <= nowMs;
}

export type TokenHarborAccountView = {
  id: number;
  name: string;
  usedAt: string | null;
  availableAt: string | null;
  createdAt: string;
};

export type TokenHarborCreateResult =
  | { ok: true; data: { id: number } }
  | { ok: false; error: string };

export type TokenHarborMarkResult =
  | { ok: true; data: { usedAt: string; availableAt: string } }
  | { ok: false; error: string };

export type TokenHarborKeyResult =
  | { ok: true; data: { apiKey: string } }
  | { ok: false; error: string };

export type TokenHarborUseResult =
  | { ok: true; data: { apiKey: string; usedAt: string; availableAt: string } }
  | { ok: false; error: string };

export type TokenHarborReleaseResult =
  | { ok: true; data: { releasedAt: string } }
  | { ok: false; error: string };

/** Список аккаунтов владельца: свободные сверху, затем ближайшие к освобождению. */
export async function listTokenHarborAccounts(
  user: SessionUser,
  now: Date = new Date(),
): Promise<TokenHarborAccountView[]> {
  const rows = await db
    .select({
      id: tokenHarborAccount.id,
      name: tokenHarborAccount.name,
      usedAt: tokenHarborAccount.usedAt,
      availableAt: tokenHarborAccount.availableAt,
      createdAt: tokenHarborAccount.createdAt,
    })
    .from(tokenHarborAccount)
    .where(ownership(user, tokenHarborAccount.userId));

  const nowMs = now.getTime();
  return rows.sort((a, b) => {
    const aFree = isTokenHarborAvailable(a.availableAt, nowMs) ? 0 : 1;
    const bFree = isTokenHarborAvailable(b.availableAt, nowMs) ? 0 : 1;
    if (aFree !== bFree) return aFree - bFree;
    const aAt = a.availableAt ? new Date(a.availableAt).getTime() : 0;
    const bAt = b.availableAt ? new Date(b.availableAt).getTime() : 0;
    if (aAt !== bAt) return aAt - bAt;
    return a.name.localeCompare(b.name, 'ru');
  });
}

/** Добавить аккаунт: ключ шифруется до записи и в БД не попадает открытым. */
export async function createTokenHarborAccount(
  user: SessionUser,
  input: { name: string; apiKey: string },
): Promise<TokenHarborCreateResult> {
  const name = input.name.trim();
  const apiKey = input.apiKey.trim();
  const encrypted = encryptSecret(apiKey, tokenHarborAad(user.id, name));
  try {
    const [row] = await db
      .insert(tokenHarborAccount)
      .values({
        userId: user.id,
        name,
        keyCiphertext: encrypted.ciphertext,
        keyIv: encrypted.iv,
        keyAuthTag: encrypted.authTag,
      })
      .returning({ id: tokenHarborAccount.id });
    if (!row) return { ok: false, error: 'Не удалось добавить ключ' };
    return { ok: true, data: { id: row.id } };
  } catch (e) {
    if (isUniqueViolation(e)) {
      return { ok: false, error: 'Ключ с таким названием уже есть в базе' };
    }
    throw e;
  }
}

export type TokenHarborBatchCreateResult =
  | { ok: true; data: { added: number; failed: { name: string; error: string }[] } }
  | { ok: false; error: string };

/**
 * Пакетное добавление аккаунтов (заказ владельца 23.12.2026). Каждый аккаунт
 * пишется тем же путём, что и одиночный, поэтому шифрование и проверка
 * уникальности названия остаются прежними. Конфликт названия не роняет пакет:
 * такие аккаунты возвращаются в `failed`, остальные добавляются.
 */
export async function createTokenHarborAccounts(
  user: SessionUser,
  items: { name: string; apiKey: string }[],
): Promise<TokenHarborBatchCreateResult> {
  if (items.length === 0) return { ok: false, error: 'Список аккаунтов пуст' };

  let added = 0;
  const failed: { name: string; error: string }[] = [];
  for (const item of items) {
    const result = await createTokenHarborAccount(user, item);
    if (result.ok) {
      added += 1;
      continue;
    }
    failed.push({ name: item.name.trim(), error: result.error });
  }
  return { ok: true, data: { added, failed } };
}

/**
 * Закрыть ключ на 7 суток + 1 час (вызывается при копировании). Атомарно
 * только для свободного ключа: два быстрых нажатия не должны продлевать
 * лимит дважды и не должны давать 500.
 */
export async function markTokenHarborUsed(
  user: SessionUser,
  id: number,
  now: Date = new Date(),
): Promise<TokenHarborMarkResult> {
  const usedAt = now.toISOString();
  const availableAt = tokenHarborAvailableAt(usedAt);
  const [row] = await db
    .update(tokenHarborAccount)
    .set({ usedAt, availableAt, updatedAt: usedAt })
    .where(
      and(
        eq(tokenHarborAccount.id, id),
        ownership(user, tokenHarborAccount.userId),
        or(
          isNull(tokenHarborAccount.availableAt),
          lte(tokenHarborAccount.availableAt, usedAt),
        ),
      ),
    )
    .returning({ id: tokenHarborAccount.id });

  if (row) return { ok: true, data: { usedAt, availableAt } };

  const [existing] = await db
    .select({ id: tokenHarborAccount.id, availableAt: tokenHarborAccount.availableAt })
    .from(tokenHarborAccount)
    .where(and(eq(tokenHarborAccount.id, id), ownership(user, tokenHarborAccount.userId)))
    .limit(1);
  if (!existing) return { ok: false, error: 'Ключ не найден' };
  return { ok: false, error: 'Лимит ещё не сброшен — ключ пока нельзя использовать повторно' };
}

/** Отдать ключ для копирования: только владельцу и только когда лимит сброшен. */
export async function getTokenHarborKey(
  user: SessionUser,
  id: number,
  now: Date = new Date(),
): Promise<TokenHarborKeyResult> {
  const [row] = await db
    .select({
      id: tokenHarborAccount.id,
      name: tokenHarborAccount.name,
      keyCiphertext: tokenHarborAccount.keyCiphertext,
      keyIv: tokenHarborAccount.keyIv,
      keyAuthTag: tokenHarborAccount.keyAuthTag,
      availableAt: tokenHarborAccount.availableAt,
    })
    .from(tokenHarborAccount)
    .where(and(eq(tokenHarborAccount.id, id), ownership(user, tokenHarborAccount.userId)))
    .limit(1);

  if (!row) return { ok: false, error: 'Ключ не найден' };
  if (!isTokenHarborAvailable(row.availableAt, now)) {
    return { ok: false, error: 'Лимит ещё не сброшен — ключ пока нельзя использовать' };
  }
  try {
    const apiKey = decryptSecret(
      {
        ciphertext: row.keyCiphertext,
        iv: row.keyIv,
        authTag: row.keyAuthTag,
      },
      tokenHarborAad(user.id, row.name),
    );
    return { ok: true, data: { apiKey } };
  } catch {
    return { ok: false, error: 'Не удалось расшифровать ключ' };
  }
}

/**
 * Взять ключ для копирования и сразу закрыть лимит: кнопка «Скопировать ключ»
 * означает, что ключ пошёл в работу. Если лимит снять нельзя, ключ не отдаём.
 */
export async function copyTokenHarborKey(
  user: SessionUser,
  id: number,
  now: Date = new Date(),
): Promise<TokenHarborUseResult> {
  const key = await getTokenHarborKey(user, id, now);
  if (!key.ok) return key;
  const used = await markTokenHarborUsed(user, id, now);
  if (!used.ok) return used;
  return {
    ok: true,
    data: {
      apiKey: key.data.apiKey,
      usedAt: used.data.usedAt,
      availableAt: used.data.availableAt,
    },
  };
}

/**
 * Снять лимит досрочно: «Освободить» делает ключ доступным прямо сейчас.
 * used_at остаётся историей последнего использования, available_at очищается.
 */
export async function releaseTokenHarborAccount(
  user: SessionUser,
  id: number,
  now: Date = new Date(),
): Promise<TokenHarborReleaseResult> {
  const releasedAt = now.toISOString();
  const [row] = await db
    .update(tokenHarborAccount)
    .set({ availableAt: null, updatedAt: releasedAt })
    .where(and(eq(tokenHarborAccount.id, id), ownership(user, tokenHarborAccount.userId)))
    .returning({ id: tokenHarborAccount.id });
  if (!row) return { ok: false, error: 'Ключ не найден' };
  return { ok: true, data: { releasedAt } };
}

export type TokenHarborIssueReason = 'no_accounts' | 'all_busy';
export type TokenHarborReportOutcome = 'exhausted' | 'invalid' | 'released';

/** Ответ машинной выдачи ключа (совместим с прежним контрактом сторожа). */
export type TokenHarborOffer = {
  key: string | null;
  account: {
    id: number;
    name: string;
    title: string;
    email: null;
    used_at: string | null;
    available_at: string | null;
  } | null;
  lease: { consumer: string; leased_until: string | null } | null;
  base_url: string;
  model_hint: string;
  reason: TokenHarborIssueReason | null;
};

export type TokenHarborMachineError = { error: { status: number; error: string } };

export type TokenHarborReportResult =
  | {
      account_id: number;
      outcome: TokenHarborReportOutcome;
      state: 'active' | 'busy';
      exhausted: boolean;
      reset_at: string | null;
    }
  | TokenHarborMachineError;

function isoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Имя потребителя: `X-TokenHarbor-Project` (trim, ≤64) или slug комнаты. */
export function tokenHarborConsumer(
  project: string | null | undefined,
  fallback: string,
): string {
  const trimmed = project?.trim().slice(0, 64) ?? '';
  return (trimmed || fallback.trim().slice(0, 64) || 'room').slice(0, 64);
}

function offerFromRow(
  owner: SessionUser,
  row: TokenHarborAccountRow,
  consumer: string,
): TokenHarborOffer | TokenHarborMachineError {
  let apiKey: string;
  try {
    apiKey = decryptSecret(
      {
        ciphertext: row.keyCiphertext,
        iv: row.keyIv,
        authTag: row.keyAuthTag,
      },
      tokenHarborAad(owner.id, row.name),
    );
  } catch {
    return { error: { status: 500, error: 'Не удалось расшифровать ключ' } };
  }
  const availableAt = isoOrNull(row.availableAt);
  return {
    key: apiKey,
    account: {
      id: row.id,
      name: row.name,
      title: row.name,
      email: null,
      used_at: isoOrNull(row.usedAt),
      available_at: availableAt,
    },
    lease: { consumer, leased_until: availableAt },
    base_url: TOKENHARBOR_BASE_URL,
    model_hint: TOKENHARBOR_MODEL_HINT,
    reason: null,
  };
}

/**
 * Машинная выдача ключа без разбора токена (ядро для тестов и роута).
 *
 * Свободным считается только аккаунт, у которого `available_at` пуст или уже
 * прошёл: «погашенный на 7 суток» ключ не выбирается. При выдаче аккаунт сразу
 * закрывается на 7 суток + 1 час — это и есть переход в «Занят» с обратным
 * отсчётом в разделе `/tokenharbor`.
 *
 * `currentAccountId` — необязательная подсказка сторожа: если он уже держит
 * этот аккаунт, ему возвращается тот же ключ, а не тратится следующий. Если
 * срок аккаунта истёк, аренда продлевается новым 7-суточным окном.
 */
export async function issueTokenHarborKeyForOwner(
  owner: SessionUser,
  input: { consumer: string; currentAccountId?: number | null; now?: Date },
): Promise<TokenHarborOffer | TokenHarborMachineError> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const consumer = tokenHarborConsumer(input.consumer, 'room');
  const currentAccountId = input.currentAccountId ?? null;

  if (currentAccountId && Number.isInteger(currentAccountId) && currentAccountId > 0) {
    const [current] = await db
      .select()
      .from(tokenHarborAccount)
      .where(
        and(
          eq(tokenHarborAccount.id, currentAccountId),
          ownership(owner, tokenHarborAccount.userId),
        ),
      )
      .limit(1);

    if (current) {
      if (!isTokenHarborAvailable(current.availableAt, now)) {
        return offerFromRow(owner, current, consumer);
      }
      const availableAt = tokenHarborAvailableAt(nowIso);
      const [renewed] = await db
        .update(tokenHarborAccount)
        .set({ usedAt: nowIso, availableAt, updatedAt: nowIso })
        .where(
          and(
            eq(tokenHarborAccount.id, current.id),
            ownership(owner, tokenHarborAccount.userId),
            or(
              isNull(tokenHarborAccount.availableAt),
              lte(tokenHarborAccount.availableAt, nowIso),
            ),
          ),
        )
        .returning();
      if (renewed) return offerFromRow(owner, renewed, consumer);
      // Параллельный запрос успел занять аккаунт — отдаём его же как занятый.
      const [again] = await db
        .select()
        .from(tokenHarborAccount)
        .where(
          and(
            eq(tokenHarborAccount.id, current.id),
            ownership(owner, tokenHarborAccount.userId),
          ),
        )
        .limit(1);
      if (again) return offerFromRow(owner, again, consumer);
    }
  }

  const selected = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(tokenHarborAccount)
      .where(
        and(
          ownership(owner, tokenHarborAccount.userId),
          or(
            isNull(tokenHarborAccount.availableAt),
            lte(tokenHarborAccount.availableAt, nowIso),
          ),
        ),
      )
      .orderBy(sql`${tokenHarborAccount.usedAt} asc nulls first`, asc(tokenHarborAccount.id))
      .limit(1)
      .for('update');
    if (!row) return null;
    const [updated] = await tx
      .update(tokenHarborAccount)
      .set({
        usedAt: nowIso,
        availableAt: tokenHarborAvailableAt(nowIso),
        updatedAt: nowIso,
      })
      .where(eq(tokenHarborAccount.id, row.id))
      .returning();
    return updated ?? null;
  });

  if (selected) return offerFromRow(owner, selected, consumer);

  const [any] = await db
    .select({ id: tokenHarborAccount.id })
    .from(tokenHarborAccount)
    .where(ownership(owner, tokenHarborAccount.userId))
    .limit(1);
  return {
    key: null,
    account: null,
    lease: null,
    base_url: TOKENHARBOR_BASE_URL,
    model_hint: TOKENHARBOR_MODEL_HINT,
    reason: any ? 'all_busy' : 'no_accounts',
  };
}

/**
 * `GET /api/tokenharbor/keys/available` — выдать потребителю свободный ключ.
 * Авторизация — токен комнаты с правом записи (как у пула MiniMax).
 */
export async function issueTokenHarborKeyForConsumer(
  rawToken: string,
  ip: string | null,
  options: { project?: string | null; currentAccountId?: number | null; now?: Date } = {},
): Promise<TokenHarborOffer | TokenHarborMachineError> {
  const resolved = await resolvePoolOwner(rawToken, ip);
  if (!resolved.ok) {
    await logAudit(null, null, 'tokenharbor_denied', resolved.error.error, ip);
    return { error: resolved.error };
  }
  const consumer = tokenHarborConsumer(
    options.project,
    resolved.roomSlug || resolved.roomName || `room-${resolved.roomId}`,
  );
  const result = await issueTokenHarborKeyForOwner(resolved.owner, {
    consumer,
    currentAccountId: options.currentAccountId,
    now: options.now,
  });
  if ('error' in result) return result;

  const detail = result.key
    ? `выдан ключ TokenHarbor: аккаунт #${result.account?.id} «${result.account?.name}», потребитель ${consumer}, до ${result.lease?.leased_until ?? '—'}`
    : `ключ TokenHarbor не выдан: ${result.reason ?? 'unknown'}, потребитель ${consumer}`;
  await logAudit(
    resolved.roomId,
    resolved.tokenId,
    result.key ? 'tokenharbor_key_issued' : 'tokenharbor_denied',
    detail,
    ip,
    resolved.actor,
  );
  return result;
}

/**
 * `POST /api/tokenharbor/keys/report` — доклад потребителя о ключе.
 *
 * `exhausted`/`invalid` не дают ключу вернуться в оборот сразу: если окно уже
 * истекло, аккаунт закрывается ещё на 7 суток + час. `released` снимает
 * занятость досрочно, как кнопка «Освободить» в интерфейсе.
 */
export async function reportTokenHarborKeyForConsumer(
  rawToken: string,
  ip: string | null,
  input: {
    accountId: number;
    outcome: TokenHarborReportOutcome;
    project?: string | null;
    now?: Date;
  },
): Promise<TokenHarborReportResult> {
  const resolved = await resolvePoolOwner(rawToken, ip);
  if (!resolved.ok) {
    await logAudit(null, null, 'tokenharbor_denied', resolved.error.error, ip);
    return { error: resolved.error };
  }
  const consumer = tokenHarborConsumer(
    input.project,
    resolved.roomSlug || resolved.roomName || `room-${resolved.roomId}`,
  );
  const result = await reportTokenHarborKeyForOwner(resolved.owner, {
    accountId: input.accountId,
    outcome: input.outcome,
    consumer,
    now: input.now,
  });
  if ('error' in result) return result;
  await logAudit(
    resolved.roomId,
    resolved.tokenId,
    'tokenharbor_key_reported',
    `аккаунт #${result.account_id}: ${input.outcome}, потребитель ${consumer}`,
    ip,
    resolved.actor,
  );
  return result;
}

/** Ядро доклада о ключе без разбора токена (для тестов и машинного роута). */
export async function reportTokenHarborKeyForOwner(
  owner: SessionUser,
  input: {
    accountId: number;
    outcome: TokenHarborReportOutcome;
    consumer: string;
    now?: Date;
  },
): Promise<TokenHarborReportResult> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const [row] = await db
    .select()
    .from(tokenHarborAccount)
    .where(
      and(
        eq(tokenHarborAccount.id, input.accountId),
        ownership(owner, tokenHarborAccount.userId),
      ),
    )
    .limit(1);
  if (!row) return { error: { status: 404, error: 'Ключ не найден' } };

  let updated = row;
  if (input.outcome === 'released') {
    const [released] = await db
      .update(tokenHarborAccount)
      .set({ availableAt: null, updatedAt: nowIso })
      .where(eq(tokenHarborAccount.id, row.id))
      .returning();
    if (released) updated = released;
  } else if (isTokenHarborAvailable(row.availableAt, now)) {
    const [blocked] = await db
      .update(tokenHarborAccount)
      .set({
        usedAt: nowIso,
        availableAt: tokenHarborAvailableAt(nowIso),
        updatedAt: nowIso,
      })
      .where(eq(tokenHarborAccount.id, row.id))
      .returning();
    if (blocked) updated = blocked;
  }

  const busy = !isTokenHarborAvailable(updated.availableAt, now);
  return {
    account_id: row.id,
    outcome: input.outcome,
    state: busy ? 'busy' : 'active',
    exhausted: input.outcome === 'exhausted',
    reset_at: isoOrNull(updated.availableAt),
  };
}
