import 'server-only';

import { and, asc, eq, gt, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import {
  tokenHarborAccount,
  type TokenHarborAccountRow,
  type TokenHarborState,
} from '@/lib/db/schema';
import { ownership, type SessionUser } from '@/lib/auth/rbac';
import { decryptSecret, encryptSecret } from '@/lib/secrets/crypto';
import { isUniqueViolation } from '@/lib/db/pg-error';
import { resolvePoolOwner, type PoolCallError } from '@/lib/services/minimax';
import { logAudit } from '@/lib/services/secrets/internal';
import {
  tokenHarborAllowanceSchema,
  type TokenHarborAllowance,
} from '@/lib/validation/tokenharbor';

/**
 * Пул API-ключей TokenHarbor (заказ владельца 22.12.2026).
 *
 * ## Что это
 *
 * TokenHarbor — OpenAI-совместимый шлюз (`https://tokenharbor.ai/v1`). У каждого
 * аккаунта TokenHarbor — один API-ключ и свой бесплатный лимит, скользящий
 * (7×24 ч). Владелец вносит аккаунты вручную в разделе `/tokenharbor`; КАРМАН:
 *
 * - хранит ключи шифротекстом AES-256-GCM (AAD привязан к id строки, как у
 *   паролей аккаунтов MiniMax) и показывает только хвост `key_hint`;
 * - читает официальный read-only лимит `GET /api/cli/free-tier` (других
 *   эндпоинтов TokenHarbor мы НЕ вызываем — аккаунты не создаём);
 * - отдаёт проектам (потребителям) ключ в аренду на 7 дней; одна аренда на
 *   потребителя, повторный запрос того же потребителя получает тот же ключ,
 *   пока аренда жива и ключ пригоден.
 *
 * ## Потребитель — DSH-хост, а не сессия
 *
 * DSH использует ОДИН глобальный ключ на все сессии, поэтому `busy_by` — это
 * имя потребителя (заголовок `X-TokenHarbor-Project`, иначе slug комнаты), а
 * не идентификатор сессии. Аренда — на потребителя.
 *
 * ## Права
 *
 * Машинный контур требует токен комнаты с правом записи (как у MiniMax):
 * выдача ключа — операция класса записи. Read-only токен получает 403, чужой /
 * несуществующий — 401. Каждая выдача, доклад и отказ пишутся в аудит комнаты
 * (`tokenharbor_key_issued`, `tokenharbor_key_reported`, `tokenharbor_denied`)
 * БЕЗ значения ключа. Владелец пула — владелец комнаты (`secrets_project.user_id`):
 * правило «чей пул» спрашивается у `resolvePoolOwner` (`lib/services/minimax.ts`).
 *
 * ## Состояния
 *
 * - `active` — ключ можно выдавать (если не занят чужой арендой);
 * - `exhausted` — бесплатный лимит исчерпан (или план исчерпан:
 *   `on_plan && plan_exhausted`); после `reset_at` в списке снова показывается
 *   `active` — «ждёт проверки», но в БД состояние меняет только живая проверка;
 * - `invalid` — 401/403 от TokenHarbor (или доклад потребителя); успешный 200
 *   возвращает ключ в `active`;
 * - `disabled` — выключен владельцем (руками в БД); проверка его не оживляет.
 */

export const TOKENHARBOR_BASE_URL = 'https://tokenharbor.ai/v1';
export const TOKENHARBOR_MODEL_HINT = 'deepseek-v4.1-flash:free';
export const TOKENHARBOR_ALLOWANCE_URL = 'https://tokenharbor.ai/api/cli/free-tier';
/** Срок аренды ключа потребителем — 7 дней. */
export const TOKENHARBOR_LEASE_MS = 7 * 24 * 60 * 60 * 1000;
/** Таймаут живого запроса лимита — 10 секунд. */
export const TOKENHARBOR_CHECK_TIMEOUT_MS = 10_000;

const MAX_CANDIDATES = 5;
const CHECK_CONCURRENCY = 4;

/** Ошибка уникальности почты — внятный текст для формы, а не 500. */
export class TokenHarborDuplicateError extends Error {
  constructor() {
    super('Аккаунт TokenHarbor с такой почтой уже есть');
    this.name = 'TokenHarborDuplicateError';
  }
}

export type TokenHarborCreateInput = { email: string; title?: string; apiKey: string };
export type TokenHarborUpdateInput = {
  id: number;
  email?: string;
  title?: string;
  apiKey?: string;
};

/** Строка списка: без значения ключа, только подсказка `keyHint`. */
export type TokenHarborAccountItem = {
  id: number;
  title: string;
  email: string;
  keyHint: string;
  state: TokenHarborState;
  pendingReset: boolean;
  busyBy: string | null;
  busyAt: string | null;
  leaseExpiresAt: string | null;
  leaseActive: boolean;
  lastIssuedAt: string | null;
  usedPct: number;
  exhausted: boolean;
  resetAt: string | null;
  periodStartedAt: string | null;
  periodEndsAt: string | null;
  planName: string | null;
  onPlan: boolean;
  planUsedPct: number;
  planExhausted: boolean;
  models: unknown;
  activated: boolean | null;
  lastCheckedAt: string | null;
  lastCheckError: string | null;
  createdAt: string;
  updatedAt: string;
};

export type TokenHarborCheckResult = {
  id: number;
  /** true — ответ получен и разобран (200/401/403); false — сеть/5xx/разбор. */
  ok: boolean;
  state: TokenHarborState;
  error: string | null;
  account: TokenHarborAccountItem;
};

export type TokenHarborRefreshSummary = {
  checked: number;
  active: number;
  exhausted: number;
  invalid: number;
  errors: number;
};

export type TokenHarborReportOutcome = 'exhausted' | 'invalid' | 'released';
export type TokenHarborIssueReason = 'no_accounts' | 'all_exhausted' | 'all_busy';

export type TokenHarborAccountSummary = {
  id: number;
  title: string;
  email: string;
  used_pct: number;
  exhausted: boolean;
  reset_at: string | null;
  plan_name: string | null;
  on_plan: boolean;
  plan_used_pct: number;
  plan_exhausted: boolean;
};

export type TokenHarborOffer = {
  key: string | null;
  account: TokenHarborAccountSummary | null;
  lease: { consumer: string; leased_until: string } | null;
  base_url: string;
  model_hint: string;
  reason: TokenHarborIssueReason | null;
};

/** Ошибочный результат машинных функций (статус и текст для JSON-ответа). */
export type TokenHarborCallError = { ok: false; error: PoolCallError };

export type TokenHarborReportResponse = {
  account_id: number;
  outcome: TokenHarborReportOutcome;
  state: TokenHarborState;
  exhausted: boolean;
  reset_at: string | null;
};

/** AAD API-ключа TokenHarbor: шифротекст нельзя переставить в другую строку. */
export function tokenHarborKeyAad(accountId: number): string {
  return `tokenharbor:account:${accountId}:api-key`;
}

/** Хвост ключа для интерфейса: `••••abcd` (короткие ключи не показываем вовсе). */
export function tokenHarborKeyHint(apiKey: string): string {
  return apiKey.length >= 8 ? `••••${apiKey.slice(-4)}` : '••••';
}

/** Процент лимита — целое 0..100 (в БД integer). */
function pct(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

/**
 * tstz-колонки Drizzle читаются строкой в формате PostgreSQL (с часовым
 * поясом), а не всегда ISO. Наружу — в API и UI — отдаём канонический ISO;
 * мусор не прячем, а возвращаем как есть.
 */
function isoOrNull(value: string | null | undefined): string | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toISOString();
}

/** Строка БД → элемент списка; эффективное состояние учитывает истёкший reset_at. */
function toAccountItem(row: TokenHarborAccountRow, now: Date): TokenHarborAccountItem {
  const resetMs = row.resetAt ? new Date(row.resetAt).getTime() : null;
  const pendingReset =
    row.state === 'exhausted' && resetMs !== null && resetMs <= now.getTime();
  const leaseMs = row.leaseExpiresAt ? new Date(row.leaseExpiresAt).getTime() : null;
  return {
    id: row.id,
    title: row.title,
    email: row.email,
    keyHint: row.keyHint,
    state: pendingReset ? 'active' : row.state,
    pendingReset,
    busyBy: row.busyBy,
    busyAt: isoOrNull(row.busyAt),
    leaseExpiresAt: isoOrNull(row.leaseExpiresAt),
    leaseActive: row.busyBy !== null && leaseMs !== null && leaseMs > now.getTime(),
    lastIssuedAt: isoOrNull(row.lastIssuedAt),
    usedPct: row.usedPct,
    exhausted: row.exhausted,
    resetAt: isoOrNull(row.resetAt),
    periodStartedAt: isoOrNull(row.periodStartedAt),
    periodEndsAt: isoOrNull(row.periodEndsAt),
    planName: row.planName,
    onPlan: row.onPlan,
    planUsedPct: row.planUsedPct,
    planExhausted: row.planExhausted,
    models: row.models,
    activated: row.activated,
    lastCheckedAt: isoOrNull(row.lastCheckedAt),
    lastCheckError: row.lastCheckError,
    createdAt: isoOrNull(row.createdAt) ?? row.createdAt,
    updatedAt: isoOrNull(row.updatedAt) ?? row.updatedAt,
  };
}

/** Расшифрованный API-ключ строки (только для выдачи потребителю). */
function accountKey(row: TokenHarborAccountRow): string {
  return decryptSecret(
    { ciphertext: row.keyCt, iv: row.keyIv, authTag: row.keyTag },
    tokenHarborKeyAad(row.id),
  );
}

/**
 * Список аккаунтов владельца. Значения ключа в нём нет — только `keyHint`.
 * Если `state = 'exhausted'` и `reset_at` уже прошёл, эффективное состояние —
 * `active` (ждёт проверки); в БД его поменяет только живая проверка.
 */
export async function listTokenHarborAccounts(
  user: SessionUser,
  now: Date = new Date(),
): Promise<TokenHarborAccountItem[]> {
  const rows = await db
    .select()
    .from(tokenHarborAccount)
    .where(ownership(user, tokenHarborAccount.userId))
    .orderBy(asc(tokenHarborAccount.id));
  return rows.map((row) => toAccountItem(row, now));
}

/**
 * Создаёт аккаунт TokenHarbor. Ключ шифруется AES-256-GCM с AAD от id, поэтому
 * insert и шифрование идут в одной транзакции (insert → update), как у
 * `createAccount`. После вставки — best-effort живая проверка лимита: её сбой
 * не должен ломать создание (аккаунт просто останется с ошибкой проверки).
 */
export async function createTokenHarborAccount(
  user: SessionUser,
  input: TokenHarborCreateInput,
): Promise<number> {
  const email = input.email.trim().toLowerCase();
  const apiKey = input.apiKey.trim();
  if (!email) throw new Error('Укажите почту аккаунта TokenHarbor');
  if (!apiKey) throw new Error('Укажите API-ключ TokenHarbor');
  const title = (input.title?.trim() || email.split('@')[0] || email).slice(0, 200);

  let id: number;
  try {
    id = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(tokenHarborAccount)
        .values({
          userId: user.id,
          title,
          email,
          keyCt: '',
          keyIv: '',
          keyTag: '',
          keyHint: '',
          state: 'active',
        })
        .returning({ id: tokenHarborAccount.id });
      const rowId = created!.id;
      const enc = encryptSecret(apiKey, tokenHarborKeyAad(rowId));
      await tx
        .update(tokenHarborAccount)
        .set({
          keyCt: enc.ciphertext,
          keyIv: enc.iv,
          keyTag: enc.authTag,
          keyHint: tokenHarborKeyHint(apiKey),
        })
        .where(eq(tokenHarborAccount.id, rowId));
      return rowId;
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new TokenHarborDuplicateError();
    throw e;
  }

  try {
    await checkTokenHarborAccount(user, id);
  } catch {
    // Живая проверка — best effort: создание уже состоялось и не откатывается.
  }
  return id;
}

/** Удаляет аккаунт; владение — в предикате DELETE, как в остальных доменах. */
export async function deleteTokenHarborAccount(
  user: SessionUser,
  id: number,
): Promise<boolean> {
  const rows = await db
    .delete(tokenHarborAccount)
    .where(
      and(
        eq(tokenHarborAccount.id, id),
        ownership(user, tokenHarborAccount.userId),
      ),
    )
    .returning({ id: tokenHarborAccount.id });
  return rows.length > 0;
}

/**
 * Итог проверки одной строки: сетевые/5xx ошибки НЕ бросаются наружу —
 * состояние сохраняется, в `last_check_error` пишется причина.
 */
async function markCheckFailure(
  row: TokenHarborAccountRow,
  now: Date,
  message: string,
): Promise<TokenHarborCheckResult> {
  const [updated] = await db
    .update(tokenHarborAccount)
    .set({ lastCheckedAt: now.toISOString(), lastCheckError: message })
    .where(eq(tokenHarborAccount.id, row.id))
    .returning();
  const account = toAccountItem(updated ?? { ...row, lastCheckedAt: now.toISOString(), lastCheckError: message }, now);
  return { id: row.id, ok: false, state: account.state, error: message, account };
}

/**
 * Живая проверка лимита одной строки. 200 → обновляет снимок лимита и план;
 * 401/403 → `invalid`; сеть/5xx/мусор → состояние не меняется, ошибка в
 * `last_check_error`. `disabled` проверка не оживляет.
 */
async function checkAccountRow(
  row: TokenHarborAccountRow,
  now: Date,
): Promise<TokenHarborCheckResult> {
  let apiKey: string;
  try {
    apiKey = accountKey(row);
  } catch {
    return markCheckFailure(row, now, 'Не удалось расшифровать API-ключ');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TOKENHARBOR_CHECK_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(TOKENHARBOR_ALLOWANCE_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
      cache: 'no-store',
    });
  } catch (e) {
    const message =
      e instanceof Error && e.name === 'AbortError'
        ? 'TokenHarbor не ответил за 10 секунд'
        : `TokenHarbor недоступен: ${e instanceof Error ? e.message : 'сетевая ошибка'}`;
    return markCheckFailure(row, now, message);
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 401 || response.status === 403) {
    const message = `Ключ отклонён TokenHarbor (HTTP ${response.status})`;
    const nextState: TokenHarborState = row.state === 'disabled' ? 'disabled' : 'invalid';
    const [updated] = await db
      .update(tokenHarborAccount)
      .set({
        state: nextState,
        lastCheckedAt: now.toISOString(),
        lastCheckError: message,
      })
      .where(eq(tokenHarborAccount.id, row.id))
      .returning();
    const account = toAccountItem(updated ?? { ...row, state: nextState, lastCheckedAt: now.toISOString(), lastCheckError: message }, now);
    return { id: row.id, ok: true, state: account.state, error: message, account };
  }

  if (response.status !== 200) {
    return markCheckFailure(row, now, `TokenHarbor ответил HTTP ${response.status}`);
  }

  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    return markCheckFailure(row, now, 'Ответ TokenHarbor — не JSON');
  }
  const parsed = tokenHarborAllowanceSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues[0]?.message ?? 'схема не сошлась';
    return markCheckFailure(row, now, `Некорректный ответ TokenHarbor: ${detail}`);
  }
  const allowance: TokenHarborAllowance = parsed.data;
  const limitExhausted =
    allowance.exhausted || (allowance.on_plan && allowance.plan_exhausted);
  const nextState: TokenHarborState =
    row.state === 'disabled' ? 'disabled' : limitExhausted ? 'exhausted' : 'active';

  const [updated] = await db
    .update(tokenHarborAccount)
    .set({
      usedPct: pct(allowance.used_pct),
      exhausted: allowance.exhausted,
      resetAt: allowance.reset_at,
      periodStartedAt: allowance.period_started_at,
      periodEndsAt: allowance.period_ends_at,
      planName: allowance.plan_name ? allowance.plan_name.slice(0, 80) : null,
      onPlan: allowance.on_plan,
      planUsedPct: pct(allowance.plan_used_pct),
      planExhausted: allowance.plan_exhausted,
      models: allowance.models ?? null,
      activated: allowance.activated,
      lastCheckedAt: now.toISOString(),
      lastCheckError: null,
      state: nextState,
    })
    .where(eq(tokenHarborAccount.id, row.id))
    .returning();
  const account = toAccountItem(updated ?? row, now);
  return { id: row.id, ok: true, state: account.state, error: null, account };
}

/**
 * Проверить один аккаунт владельца. `null` — аккаунта нет или он чужой.
 * Сетевые ошибки не бросаются: результат с `ok: false` и `last_check_error`.
 */
export async function checkTokenHarborAccount(
  user: SessionUser,
  id: number,
  now: Date = new Date(),
): Promise<TokenHarborCheckResult | null> {
  const [row] = await db
    .select()
    .from(tokenHarborAccount)
    .where(
      and(
        eq(tokenHarborAccount.id, id),
        ownership(user, tokenHarborAccount.userId),
      ),
    )
    .limit(1);
  if (!row) return null;
  return checkAccountRow(row, now);
}

/** Сводка по массиву результатов проверки. */
function summarize(results: (TokenHarborCheckResult | null)[]): TokenHarborRefreshSummary {
  const summary: TokenHarborRefreshSummary = {
    checked: 0,
    active: 0,
    exhausted: 0,
    invalid: 0,
    errors: 0,
  };
  for (const result of results) {
    if (!result) continue;
    summary.checked += 1;
    if (!result.ok) summary.errors += 1;
    if (result.state === 'active') summary.active += 1;
    else if (result.state === 'exhausted') summary.exhausted += 1;
    else if (result.state === 'invalid') summary.invalid += 1;
  }
  return summary;
}

/** Ограниченная конкурентность: проверяем пачкой, но не все разом. */
async function runChecks(
  rows: TokenHarborAccountRow[],
  now: Date,
): Promise<{ summary: TokenHarborRefreshSummary; results: (TokenHarborCheckResult | null)[] }> {
  const results: (TokenHarborCheckResult | null)[] = new Array(rows.length).fill(null);
  let next = 0;
  const worker = async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= rows.length) break;
      results[index] = await checkAccountRow(rows[index]!, now);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(CHECK_CONCURRENCY, rows.length) }, () => worker()),
  );
  return { summary: summarize(results), results };
}

/** «Проверить все»: все включённые аккаунты владельца, с ограниченной очередью. */
export async function checkAllTokenHarborAccounts(
  user: SessionUser,
  now: Date = new Date(),
): Promise<TokenHarborRefreshSummary> {
  const rows = await db
    .select()
    .from(tokenHarborAccount)
    .where(
      and(
        ownership(user, tokenHarborAccount.userId),
        ne(tokenHarborAccount.state, 'disabled'),
      ),
    )
    .orderBy(asc(tokenHarborAccount.id));
  const { summary } = await runChecks(rows, now);
  return summary;
}

/**
 * Проверить только протухшие аккаунты: `last_checked_at` пуст или старше
 * `maxAgeMs`. Возвращает ту же сводку; бросает только ошибки БД.
 */
export async function refreshStaleTokenHarborAccounts(
  user: SessionUser,
  maxAgeMs: number,
  now: Date = new Date(),
): Promise<TokenHarborRefreshSummary> {
  const cutoff = new Date(now.getTime() - maxAgeMs).toISOString();
  const rows = await db
    .select()
    .from(tokenHarborAccount)
    .where(
      and(
        ownership(user, tokenHarborAccount.userId),
        ne(tokenHarborAccount.state, 'disabled'),
        or(
          isNull(tokenHarborAccount.lastCheckedAt),
          lte(tokenHarborAccount.lastCheckedAt, cutoff),
        ),
      ),
    )
    .orderBy(asc(tokenHarborAccount.id));
  const { summary } = await runChecks(rows, now);
  return summary;
}

/**
 * Проверка для внутреннего воркера: все аккаунты (или одного `userId`),
 * необязательный `limit`. Без привязки к сессии — владелец не нужен.
 */
export async function refreshTokenHarborAccounts(options: {
  userId?: number;
  limit?: number;
  now?: Date;
} = {}): Promise<TokenHarborRefreshSummary> {
  const now = options.now ?? new Date();
  const conditions = [ne(tokenHarborAccount.state, 'disabled')];
  if (options.userId !== undefined) {
    conditions.push(eq(tokenHarborAccount.userId, options.userId));
  }
  const query = db
    .select()
    .from(tokenHarborAccount)
    .where(and(...conditions))
    .orderBy(asc(tokenHarborAccount.id));
  const rows = options.limit ? await query.limit(options.limit) : await query;
  const { summary } = await runChecks(rows, now);
  return summary;
}

// --- Машинный контур ---------------------------------------------------------

type ResolvedCaller = {
  owner: SessionUser;
  roomId: number;
  roomSlug: string;
  roomName: string;
  tokenId: number;
  actor: string;
};

/** Авторизация потребителя: тот же `resolvePoolOwner`, что у MiniMax (write-токен). */
async function resolveTokenHarborCaller(
  rawToken: string,
  ip: string | null,
): Promise<{ ok: true; caller: ResolvedCaller } | TokenHarborCallError> {
  const resolved = await resolvePoolOwner(rawToken, ip);
  if (!resolved.ok) {
    await logAudit(null, null, 'tokenharbor_denied', resolved.error.error, ip);
    return { ok: false, error: resolved.error };
  }
  return {
    ok: true,
    caller: {
      owner: resolved.owner,
      roomId: resolved.roomId,
      roomSlug: resolved.roomSlug,
      roomName: resolved.roomName,
      tokenId: resolved.tokenId,
      actor: resolved.actor,
    },
  };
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
  row: TokenHarborAccountRow,
  key: string,
  consumer: string,
  leasedUntil: string,
): TokenHarborOffer {
  return {
    key,
    account: {
      id: row.id,
      title: row.title,
      email: row.email,
      used_pct: row.usedPct,
      exhausted: row.exhausted,
      reset_at: isoOrNull(row.resetAt),
      plan_name: row.planName,
      on_plan: row.onPlan,
      plan_used_pct: row.planUsedPct,
      plan_exhausted: row.planExhausted,
    },
    lease: { consumer, leased_until: leasedUntil },
    base_url: TOKENHARBOR_BASE_URL,
    model_hint: TOKENHARBOR_MODEL_HINT,
    reason: null,
  };
}

/**
 * Выдать ключ TokenHarbor потребителю (DSH-хост) на 7 дней.
 *
 * 1. Если у этого потребителя уже есть живая аренда (`busy_by = consumer`,
 *    `state = active`, `lease_expires_at > now`) — живая проверка лимита;
 *    пригоден → аренда продлевается на 7 дней, возвращается ТОТ ЖЕ ключ;
 *    исчерпан/недействителен → помечается, аренда снимается, берём другой.
 * 2. Иначе — свободный активный аккаунт по кругу (`last_issued_at` asc, null
 *    первыми, затем id asc), с живой проверкой перед арендой и атомарным
 *    UPDATE с предикатом свободы (до 5 кандидатов на гонку).
 * 3. Пусто — честный 200 с `key: null` и причиной `no_accounts`,
 *    `all_exhausted` или `all_busy`.
 */
export async function issueTokenHarborKey(
  rawToken: string,
  ip: string | null,
  options: { project?: string | null; now?: Date } = {},
): Promise<TokenHarborOffer | TokenHarborCallError> {
  const resolved = await resolveTokenHarborCaller(rawToken, ip);
  if (!resolved.ok) return resolved;
  const { caller } = resolved;
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const leaseUntilIso = new Date(now.getTime() + TOKENHARBOR_LEASE_MS).toISOString();
  const consumer = tokenHarborConsumer(
    options.project,
    caller.roomSlug || caller.roomName || `room-${caller.roomId}`,
  );

  // 1. Живая аренда этого же потребителя.
  const [existing] = await db
    .select()
    .from(tokenHarborAccount)
    .where(
      and(
        ownership(caller.owner, tokenHarborAccount.userId),
        eq(tokenHarborAccount.busyBy, consumer),
        eq(tokenHarborAccount.state, 'active'),
        gt(tokenHarborAccount.leaseExpiresAt, nowIso),
      ),
    )
    .orderBy(asc(tokenHarborAccount.id))
    .limit(1);
  if (existing) {
    const check = await checkTokenHarborAccount(caller.owner, existing.id, now);
    if (check && check.state === 'active' && !check.account.exhausted) {
      const [renewed] = await db
        .update(tokenHarborAccount)
        .set({ leaseExpiresAt: leaseUntilIso, lastIssuedAt: nowIso })
        .where(
          and(
            eq(tokenHarborAccount.id, existing.id),
            ownership(caller.owner, tokenHarborAccount.userId),
            eq(tokenHarborAccount.busyBy, consumer),
            eq(tokenHarborAccount.state, 'active'),
            eq(tokenHarborAccount.exhausted, false),
          ),
        )
        .returning();
      if (renewed) {
        const key = accountKey(renewed);
        await logAudit(
          caller.roomId,
          caller.tokenId,
          'tokenharbor_key_issued',
          `выдан ключ TokenHarbor (та же аренда): аккаунт #${renewed.id} «${renewed.email}», потребитель ${consumer}, до ${leaseUntilIso}`,
          ip,
          caller.actor,
        );
        return offerFromRow(renewed, key, consumer, leaseUntilIso);
      }
    } else if (check) {
      // Ключ исчерпан/недействителен (или стал disabled) — снимаем аренду.
      await db
        .update(tokenHarborAccount)
        .set({ busyBy: null, busyAt: null, leaseExpiresAt: null })
        .where(
          and(
            eq(tokenHarborAccount.id, existing.id),
            ownership(caller.owner, tokenHarborAccount.userId),
            eq(tokenHarborAccount.busyBy, consumer),
          ),
        );
    }
  }

  // 2. Свободные активные аккаунты по кругу.
  const candidates = await db
    .select()
    .from(tokenHarborAccount)
    .where(
      and(
        ownership(caller.owner, tokenHarborAccount.userId),
        eq(tokenHarborAccount.state, 'active'),
        eq(tokenHarborAccount.exhausted, false),
        or(
          isNull(tokenHarborAccount.busyBy),
          lte(tokenHarborAccount.leaseExpiresAt, nowIso),
        ),
      ),
    )
    .orderBy(sql`${tokenHarborAccount.lastIssuedAt} asc nulls first`, asc(tokenHarborAccount.id))
    .limit(MAX_CANDIDATES);

  for (const candidate of candidates) {
    const check = await checkTokenHarborAccount(caller.owner, candidate.id, now);
    if (!check) continue;
    if (check.state !== 'active' || check.account.exhausted) continue;
    const [leased] = await db
      .update(tokenHarborAccount)
      .set({
        busyBy: consumer,
        busyAt: nowIso,
        leaseExpiresAt: leaseUntilIso,
        lastIssuedAt: nowIso,
      })
      .where(
        and(
          eq(tokenHarborAccount.id, candidate.id),
          ownership(caller.owner, tokenHarborAccount.userId),
          eq(tokenHarborAccount.state, 'active'),
          eq(tokenHarborAccount.exhausted, false),
          or(
            isNull(tokenHarborAccount.busyBy),
            lte(tokenHarborAccount.leaseExpiresAt, nowIso),
          ),
        ),
      )
      .returning();
    if (!leased) continue;
    const key = accountKey(leased);
    await logAudit(
      caller.roomId,
      caller.tokenId,
      'tokenharbor_key_issued',
      `выдан ключ TokenHarbor: аккаунт #${leased.id} «${leased.email}», потребитель ${consumer}, аренда до ${leaseUntilIso}`,
      ip,
      caller.actor,
    );
    return offerFromRow(leased, key, consumer, leaseUntilIso);
  }

  // 3. Пусто — причина честная.
  const rows = await db
    .select({
      state: tokenHarborAccount.state,
      exhausted: tokenHarborAccount.exhausted,
    })
    .from(tokenHarborAccount)
    .where(ownership(caller.owner, tokenHarborAccount.userId));
  const enabled = rows.filter((row) => row.state !== 'disabled');
  let reason: TokenHarborIssueReason;
  if (enabled.length === 0) reason = 'no_accounts';
  else if (enabled.some((row) => row.state === 'active' && !row.exhausted)) {
    reason = 'all_busy';
  } else {
    reason = 'all_exhausted';
  }
  await logAudit(
    caller.roomId,
    caller.tokenId,
    'tokenharbor_denied',
    `ключ TokenHarbor не выдан (${reason}): потребитель ${consumer}`,
    ip,
    caller.actor,
  );
  return {
    key: null,
    account: null,
    lease: null,
    base_url: TOKENHARBOR_BASE_URL,
    model_hint: TOKENHARBOR_MODEL_HINT,
    reason,
  };
}

/**
 * Доклад потребителя о ключе. Только текущий держатель аренды
 * (`busy_by = consumer`) может докладывать; иначе 409. `exhausted` помечает
 * аккаунт исчерпанным (reset_at — если передан) и снимает аренду; `invalid` —
 * недействительным и снимает аренду; `released` — просто снимает аренду,
 * состояние не меняет. Ключ в аудит не пишется.
 */
export async function reportTokenHarborKey(
  rawToken: string,
  ip: string | null,
  input: {
    account_id: number;
    outcome: TokenHarborReportOutcome;
    reset_at?: string;
    project?: string | null;
  },
): Promise<TokenHarborReportResponse | TokenHarborCallError> {
  const resolved = await resolveTokenHarborCaller(rawToken, ip);
  if (!resolved.ok) return resolved;
  const { caller } = resolved;
  const consumer = tokenHarborConsumer(
    input.project,
    caller.roomSlug || caller.roomName || `room-${caller.roomId}`,
  );

  const patch: Partial<typeof tokenHarborAccount.$inferInsert> = {
    busyBy: null,
    busyAt: null,
    leaseExpiresAt: null,
  };
  if (input.outcome === 'exhausted') {
    patch.state = 'exhausted';
    patch.exhausted = true;
    if (input.reset_at !== undefined) {
      const ms = Date.parse(input.reset_at);
      if (Number.isNaN(ms)) {
        return { ok: false, error: { status: 400, error: 'Неверная дата сброса' } };
      }
      patch.resetAt = new Date(ms).toISOString();
    }
  } else if (input.outcome === 'invalid') {
    patch.state = 'invalid';
  }

  const [updated] = await db
    .update(tokenHarborAccount)
    .set(patch)
    .where(
      and(
        eq(tokenHarborAccount.id, input.account_id),
        ownership(caller.owner, tokenHarborAccount.userId),
        eq(tokenHarborAccount.busyBy, consumer),
      ),
    )
    .returning();
  if (!updated) {
    await logAudit(
      caller.roomId,
      caller.tokenId,
      'tokenharbor_denied',
      `доклад по ключу TokenHarbor #${input.account_id} отклонён: аренда не у потребителя ${consumer}`,
      ip,
      caller.actor,
    );
    return { ok: false, error: { status: 409, error: 'Ключ не выдан этому потребителю' } };
  }

  await logAudit(
    caller.roomId,
    caller.tokenId,
    'tokenharbor_key_reported',
    `доклад по ключу TokenHarbor: аккаунт #${updated.id} «${updated.email}», outcome ${input.outcome}, потребитель ${consumer}`,
    ip,
    caller.actor,
  );
  return {
    account_id: updated.id,
    outcome: input.outcome,
    state: updated.state,
    exhausted: updated.exhausted,
    reset_at: isoOrNull(updated.resetAt),
  };
}
