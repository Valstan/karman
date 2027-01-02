import 'server-only';
import { and, asc, eq, gt, isNotNull, isNull, lt, lte, notInArray, or, sql } from 'drizzle-orm';
import { db, pool } from '@/lib/db/client';
import {
  tokenHarborAccount,
  tokenHarborActivation,
  tokenHarborSetting,
  type TokenHarborAccountRow,
  type TokenHarborActivationSource,
} from '@/lib/db/schema';
import { ownership, type SessionUser } from '@/lib/auth/rbac';
import { decryptSecret, encryptSecret } from '@/lib/secrets/crypto';
import { hashSecret } from '@/lib/secrets/secret-key';
import { isUniqueViolation } from '@/lib/db/pg-error';
import { pgAdvisoryLockPool, withSessionAdvisoryLock } from '@/lib/db/advisory-lock';
import { resolvePoolOwner } from '@/lib/services/minimax';
import { logAudit } from '@/lib/services/secrets/internal';
import {
  effectiveTokenHarborExhausted,
  isTokenHarborAvailable,
  isTokenHarborWindowActive,
  sortTokenHarborAccounts,
} from '@/lib/services/tokenharbor-sort';

export {
  effectiveTokenHarborExhausted,
  isTokenHarborAvailable,
  isTokenHarborWindowActive,
};

/**
 * База аккаунтов TokenHarbor (заказ владельца 23.12.2026; мониторинг остатка
 * и окно 7 суток + 1 час — заказ владельца 25.12.2026).
 *
 * ## Два разных срока
 *
 * У TokenHarbor бесплатные модели живут в личном окне 7 суток: оно стартует
 * с ПЕРВОГО запроса и не прерывается, если ключ скопировали ещё раз. Поэтому
 * здесь два независимых поля:
 *
 *  - `window_started_at` / `window_ends_at` — окно КАРМАНА (7 суток + 1 час
 *    буфера). Запускается первым копированием после сброса. Повторное
 *    копирование и «Освободить» его НЕ сбрасывают. По прошествии окна
 *    следующее копирование запускает новое;
 *  - `available_at` — только занятость: до какого времени ключ выдан/занят.
 *    «Освободить» и доклад `released` очищают её, но окно не трогают.
 *
 * ## Остаток
 *
 * Фоновый обход раз в 5 минут читает `GET /api/cli/free-tier` по одному
 * аккаунту за тик — только по аккаунтам с идущим окном, активацией не старше
 * 2 часов и неисчерпанным лимитом — и складывает `used_pct`, `exhausted`,
 * `reset_at` и план в `allowance_*`. Ручная кнопка проверяет выбранный аккаунт
 * в любой момент. Страница не ходит к вендору на каждый рендер.
 */

export const TOKENHARBOR_LIMIT_MS = 7 * 24 * 60 * 60 * 1000;
export const TOKENHARBOR_BUFFER_MS = 60 * 60 * 1000;
export const TOKENHARBOR_COOLDOWN_MS = TOKENHARBOR_LIMIT_MS + TOKENHARBOR_BUFFER_MS;
export const TOKENHARBOR_BASE_URL = 'https://tokenharbor.ai/v1';
export const TOKENHARBOR_MODEL_HINT = 'deepseek-v4.1-flash:free';
export const TOKENHARBOR_ALLOWANCE_URL = 'https://tokenharbor.ai/api/cli/free-tier';
export const TOKENHARBOR_ALLOWANCE_TIMEOUT_MS = 10_000;
// Один запрос за раз и пауза между ними: вендор режет частоту по IP
// (100 запросов/мин), а не только по аккаунту. 1 запрос/с — 60/мин.
export const TOKENHARBOR_ALLOWANCE_CONCURRENCY = 1;
export const TOKENHARBOR_ALLOWANCE_DELAY_MS = 1_000;
// После ошибки (в том числе 429) не долбим аккаунт 15 минут.
export const TOKENHARBOR_ALLOWANCE_ERROR_BACKOFF_MS = 15 * 60 * 1000;
// Автопроверка остатка — не дольше 2 часов после активации (в пределах
// просьбы владельца «не дольше 3 часов»; за 2 часа не истратили — забыли).
export const TOKENHARBOR_ALLOWANCE_TRACKING_MS = 2 * 60 * 60 * 1000;
/** Произвольная константа advisory-lock: один обход остатков за раз. */
export const TOKENHARBOR_ALLOWANCE_LOCK_KEY = 738_202;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** AAD шифротекста: привязывает ключ к владельцу и названию записи. */
export function tokenHarborAad(userId: number, name: string): string {
  return `tokenharbor:account:${userId}:${name}`;
}

/** AAD общего пароля аккаунтов: один пароль на владельца. */
export function tokenHarborPasswordAad(userId: number): string {
  return `tokenharbor:password:${userId}`;
}

/** Когда окно снова откроется: usedAt + 7 суток + 1 час. */
export function tokenHarborAvailableAt(usedAt: Date | string): string {
  const ms = new Date(usedAt).getTime();
  if (!Number.isFinite(ms)) throw new Error('Некорректное время использования ключа');
  return new Date(ms + TOKENHARBOR_COOLDOWN_MS).toISOString();
}

function normalizeProject(value: string | null | undefined): string | null {
  const trimmed = value?.trim().slice(0, 120) ?? '';
  return trimmed || null;
}

function isoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export type TokenHarborAccountView = {
  id: number;
  name: string;
  project: string | null;
  usedAt: string | null;
  availableAt: string | null;
  windowStartedAt: string | null;
  windowEndsAt: string | null;
  allowanceUsedPct: number | null;
  allowanceExhausted: boolean | null;
  allowanceResetAt: string | null;
  allowanceTrackedUntil: string | null;
  allowancePlan: string | null;
  allowanceCheckedAt: string | null;
  allowanceError: string | null;
  allowanceErrorAt: string | null;
  allowanceInvalid: boolean;
  createdAt: string;
};

export type TokenHarborCreateResult =
  | { ok: true; data: { id: number } }
  | { ok: false; error: string };

export type TokenHarborKeyResult =
  | { ok: true; data: { apiKey: string } }
  | { ok: false; error: string };

export type TokenHarborUseResult =
  | {
      ok: true;
      data: {
        apiKey: string;
        usedAt: string;
        availableAt: string;
        windowStartedAt: string;
        windowEndsAt: string;
        project: string | null;
        windowStarted: boolean;
      };
    }
  | { ok: false; error: string };

export type TokenHarborReleaseResult =
  | { ok: true; data: { releasedAt: string } }
  | { ok: false; error: string };

export type TokenHarborPasswordResult =
  | { ok: true; data: { password: string } }
  | { ok: false; error: string };

export type TokenHarborPasswordSaveResult =
  | { ok: true; data: { updatedAt: string } }
  | { ok: false; error: string };

export type TokenHarborProjectStat = {
  project: string;
  activations: number;
  active: number;
  lastActivatedAt: string | null;
};

/**
 * Список аккаунтов владельца: сверху активированные (идёт окно 7 суток),
 * свежие по времени активации выше; ниже свободные с остатком, затем
 * исчерпанные. Внутри групп — больше остатка, затем имя.
 */
export async function listTokenHarborAccounts(
  user: SessionUser,
  now: Date = new Date(),
): Promise<TokenHarborAccountView[]> {
  const rows = await db
    .select({
      id: tokenHarborAccount.id,
      name: tokenHarborAccount.name,
      project: tokenHarborAccount.project,
      usedAt: tokenHarborAccount.usedAt,
      availableAt: tokenHarborAccount.availableAt,
      windowStartedAt: tokenHarborAccount.windowStartedAt,
      windowEndsAt: tokenHarborAccount.windowEndsAt,
      allowanceUsedPct: tokenHarborAccount.allowanceUsedPct,
      allowanceExhausted: tokenHarborAccount.allowanceExhausted,
      allowanceResetAt: tokenHarborAccount.allowanceResetAt,
      allowanceTrackedUntil: tokenHarborAccount.allowanceTrackedUntil,
      allowancePlan: tokenHarborAccount.allowancePlan,
      allowanceCheckedAt: tokenHarborAccount.allowanceCheckedAt,
      allowanceError: tokenHarborAccount.allowanceError,
      allowanceErrorAt: tokenHarborAccount.allowanceErrorAt,
      allowanceInvalid: tokenHarborAccount.allowanceInvalid,
      createdAt: tokenHarborAccount.createdAt,
    })
    .from(tokenHarborAccount)
    .where(ownership(user, tokenHarborAccount.userId));

  const normalized = rows.map((row) => ({
    ...row,
    usedAt: isoOrNull(row.usedAt),
    availableAt: isoOrNull(row.availableAt),
    windowStartedAt: isoOrNull(row.windowStartedAt),
    windowEndsAt: isoOrNull(row.windowEndsAt),
    allowanceResetAt: isoOrNull(row.allowanceResetAt),
    allowanceTrackedUntil: isoOrNull(row.allowanceTrackedUntil),
    allowanceCheckedAt: isoOrNull(row.allowanceCheckedAt),
    allowanceErrorAt: isoOrNull(row.allowanceErrorAt),
    createdAt: isoOrNull(row.createdAt) ?? row.createdAt,
  }));

  const nowMs = now.getTime();
  return sortTokenHarborAccounts(normalized, nowMs);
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

export type TokenHarborUpdateResult =
  | { ok: true; data: { id: number; name: string; keyChanged: boolean } }
  | { ok: false; error: string };

/**
 * Изменить название и/или API-ключ аккаунта. Ключ шифруется с AAD,
 * привязанным к имени (`tokenharbor:account:<uid>:<name>`), поэтому при
 * переименовании его перешифровываем. Смена ключа сбрасывает данные проверки
 * остатка и отметку «отклонён»: новый ключ проверится заново; окно и занятость
 * не трогаем.
 */
export async function updateTokenHarborAccount(
  user: SessionUser,
  id: number,
  input: { name: string; apiKey?: string },
  now: Date = new Date(),
): Promise<TokenHarborUpdateResult> {
  const nowIso = now.toISOString();
  const newName = input.name.trim();
  const newKey = input.apiKey?.trim() ?? '';
  const keyChanged = newKey.length > 0;

  try {
    return await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(tokenHarborAccount)
      .where(and(eq(tokenHarborAccount.id, id), ownership(user, tokenHarborAccount.userId)))
      .limit(1)
      .for('update');
    if (!row) return { ok: false, error: 'Ключ не найден' };

    let plainKey: string;
    try {
      plainKey = keyChanged
        ? newKey
        : decryptSecret(
            {
              ciphertext: row.keyCiphertext,
              iv: row.keyIv,
              authTag: row.keyAuthTag,
            },
            tokenHarborAad(user.id, row.name),
          );
    } catch {
      return { ok: false, error: 'Не удалось расшифровать текущий ключ' };
    }

    const encrypted = encryptSecret(plainKey, tokenHarborAad(user.id, newName));
    const [updated] = await tx
        .update(tokenHarborAccount)
        .set({
          name: newName,
          keyCiphertext: encrypted.ciphertext,
          keyIv: encrypted.iv,
          keyAuthTag: encrypted.authTag,
          ...(keyChanged
            ? {
                allowanceUsedPct: null,
                allowanceExhausted: null,
                allowanceResetAt: null,
                allowancePlan: null,
                allowanceCheckedAt: null,
                allowanceError: null,
                allowanceErrorAt: null,
                allowanceInvalid: false,
                allowanceTrackedUntil: new Date(
                  now.getTime() + TOKENHARBOR_ALLOWANCE_TRACKING_MS,
                ).toISOString(),
              }
            : {}),
          updatedAt: nowIso,
        })
        .where(eq(tokenHarborAccount.id, row.id))
        .returning({ id: tokenHarborAccount.id });
    if (!updated) return { ok: false, error: 'Не удалось сохранить аккаунт' };
    return { ok: true, data: { id: updated.id, name: newName, keyChanged } };
    });
  } catch (e) {
    if (isUniqueViolation(e)) {
      return { ok: false, error: 'Ключ с таким названием уже есть в базе' };
    }
    throw e;
  }
}

/** Есть ли уже сохранённый общий пароль (без расшифровки — для страницы). */
export async function hasTokenHarborPassword(user: SessionUser): Promise<boolean> {
  const [row] = await db
    .select({ userId: tokenHarborSetting.userId })
    .from(tokenHarborSetting)
    .where(ownership(user, tokenHarborSetting.userId))
    .limit(1);
  return Boolean(row);
}

/** Сохранить/обновить общий пароль аккаунтов (шифруется до записи). */
export async function setTokenHarborPassword(
  user: SessionUser,
  password: string,
  now: Date = new Date(),
): Promise<TokenHarborPasswordSaveResult> {
  if (!password.trim()) return { ok: false, error: 'Введите пароль' };
  const encrypted = encryptSecret(password, tokenHarborPasswordAad(user.id));
  const updatedAt = now.toISOString();
  await db
    .insert(tokenHarborSetting)
    .values({
      userId: user.id,
      passwordCiphertext: encrypted.ciphertext,
      passwordIv: encrypted.iv,
      passwordAuthTag: encrypted.authTag,
      updatedAt,
    })
    .onConflictDoUpdate({
      target: tokenHarborSetting.userId,
      set: {
        passwordCiphertext: encrypted.ciphertext,
        passwordIv: encrypted.iv,
        passwordAuthTag: encrypted.authTag,
        updatedAt,
      },
    });
  return { ok: true, data: { updatedAt } };
}

/** Отдать общий пароль владельцу для копирования в буфер. */
export async function getTokenHarborPassword(
  user: SessionUser,
): Promise<TokenHarborPasswordResult> {
  const [row] = await db
    .select({
      passwordCiphertext: tokenHarborSetting.passwordCiphertext,
      passwordIv: tokenHarborSetting.passwordIv,
      passwordAuthTag: tokenHarborSetting.passwordAuthTag,
    })
    .from(tokenHarborSetting)
    .where(ownership(user, tokenHarborSetting.userId))
    .limit(1);
  if (!row) return { ok: false, error: 'Пароль ещё не задан' };
  try {
    const password = decryptSecret(
      {
        ciphertext: row.passwordCiphertext,
        iv: row.passwordIv,
        authTag: row.passwordAuthTag,
      },
      tokenHarborPasswordAad(user.id),
    );
    return { ok: true, data: { password } };
  } catch {
    return { ok: false, error: 'Не удалось расшифровать пароль' };
  }
}

/**
 * Расшифровать ключ. Занятость здесь НЕ проверяется: копирование доступно
 * всегда, а окно 7 суток + 1 час ведёт `copyTokenHarborKey`.
 */
export async function getTokenHarborKey(
  user: SessionUser,
  id: number,
): Promise<TokenHarborKeyResult> {
  const [row] = await db
    .select({
      id: tokenHarborAccount.id,
      name: tokenHarborAccount.name,
      keyCiphertext: tokenHarborAccount.keyCiphertext,
      keyIv: tokenHarborAccount.keyIv,
      keyAuthTag: tokenHarborAccount.keyAuthTag,
    })
    .from(tokenHarborAccount)
    .where(and(eq(tokenHarborAccount.id, id), ownership(user, tokenHarborAccount.userId)))
    .limit(1);

  if (!row) return { ok: false, error: 'Ключ не найден' };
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
 * Скопировать ключ и отметить использование. Кнопка доступна ВСЕГДА:
 *  - если окно 7 суток + 1 час уже идёт, оно не сбрасывается;
 *  - если окно ещё не начиналось или уже прошло, запускается новое;
 *  - `project` — для какого проекта ключ активирован (пустая строка очищает).
 *
 * Строка блокируется на время транзакции, чтобы два быстрых нажатия не
 * запустили два окна и не записали две активации.
 */
export async function copyTokenHarborKey(
  user: SessionUser,
  id: number,
  now: Date = new Date(),
  project?: string,
): Promise<TokenHarborUseResult> {
  const nowIso = now.toISOString();
  const requestedProject = project === undefined ? undefined : normalizeProject(project);

  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(tokenHarborAccount)
      .where(and(eq(tokenHarborAccount.id, id), ownership(user, tokenHarborAccount.userId)))
      .limit(1)
      .for('update');
    if (!row) return { ok: false, error: 'Ключ не найден' };

    let apiKey: string;
    try {
      apiKey = decryptSecret(
        {
          ciphertext: row.keyCiphertext,
          iv: row.keyIv,
          authTag: row.keyAuthTag,
        },
        tokenHarborAad(user.id, row.name),
      );
    } catch {
      return { ok: false, error: 'Не удалось расшифровать ключ' };
    }

    const existingWindowEnd = isoOrNull(row.windowEndsAt);
    const windowActive = isTokenHarborWindowActive(existingWindowEnd, now);
    const windowStarted = !windowActive;
    const windowStartedAt = windowActive
      ? (isoOrNull(row.windowStartedAt) ?? nowIso)
      : nowIso;
    const windowEndsAt = windowActive
      ? existingWindowEnd!
      : tokenHarborAvailableAt(nowIso);
    const nextProject = requestedProject === undefined ? row.project : requestedProject;
    const projectChanged = (row.project ?? '') !== (nextProject ?? '');
    // Новое окно — новый период: старые проценты от прошлого периода не
    // показываем. Исчерпанный/отклонённый аккаунт при повторной активации
    // проверяем один раз: вдруг лимит уже сбросился.
    const wasExhausted = effectiveTokenHarborExhausted(row, now);
    const wasInvalid = row.allowanceInvalid;
    const allowancePatch = windowStarted
      ? {
          allowanceUsedPct: null,
          allowanceExhausted: null,
          allowanceResetAt: null,
          allowancePlan: null,
          allowanceCheckedAt: null,
          allowanceError: null,
          allowanceErrorAt: null,
          allowanceInvalid: false,
        }
      : wasExhausted || wasInvalid
        ? {
            allowanceCheckedAt: null,
            allowanceError: null,
            allowanceErrorAt: null,
            allowanceInvalid: false,
          }
        : {};

    const [updated] = await tx
      .update(tokenHarborAccount)
      .set({
        usedAt: nowIso,
        availableAt: windowEndsAt,
        windowStartedAt,
        windowEndsAt,
        project: nextProject,
        allowanceTrackedUntil: new Date(
          now.getTime() + TOKENHARBOR_ALLOWANCE_TRACKING_MS,
        ).toISOString(),
        ...allowancePatch,
        updatedAt: nowIso,
      })
      .where(eq(tokenHarborAccount.id, row.id))
      .returning();
    if (!updated) return { ok: false, error: 'Не удалось отметить использование ключа' };

    if (windowStarted || projectChanged) {
      await tx.insert(tokenHarborActivation).values({
        accountId: row.id,
        userId: user.id,
        project: nextProject ?? '',
        consumer: null,
        source: 'manual',
        activatedAt: nowIso,
      });
    }

    return {
      ok: true,
      data: {
        apiKey,
        usedAt: nowIso,
        availableAt: windowEndsAt,
        windowStartedAt,
        windowEndsAt,
        project: nextProject,
        windowStarted,
      },
    };
  });
}

/**
 * Снять занятость досрочно: «Освободить» делает ключ доступным для выдачи
 * другим проектам. Окно 7 суток + 1 час и `used_at` НЕ трогаются — у вендора
 * отсчёт не прерывается.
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
export type TokenHarborReportOutcome = 'exhausted' | 'invalid' | 'released' | 'rate_limited';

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
    project: string | null;
    window_started_at: string | null;
    window_ends_at: string | null;
    used_pct: number | null;
    exhausted: boolean;
    invalid: boolean;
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
      invalid: boolean;
      reset_at: string | null;
    }
  | TokenHarborMachineError;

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
  now: Date,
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
      project: row.project,
      window_started_at: isoOrNull(row.windowStartedAt),
      window_ends_at: isoOrNull(row.windowEndsAt),
      used_pct: row.allowanceUsedPct,
      exhausted: effectiveTokenHarborExhausted(row, now),
      invalid: row.allowanceInvalid,
    },
    lease: { consumer, leased_until: availableAt },
    base_url: TOKENHARBOR_BASE_URL,
    model_hint: TOKENHARBOR_MODEL_HINT,
    reason: null,
  };
}

/**
 * Каталог аккаунтов для машинного потребителя (сторожа DSH): что есть в пуле,
 * с каким остатком, занят ли и хэш ключа. Ключ открытым не отдаётся — хэш
 * нужен, чтобы сторож понял, какой аккаунт уже стоит в провайдерах DSH, а
 * какой можно забрать.
 */
export type TokenHarborKeyCatalogEntry = {
  id: number;
  name: string;
  project: string | null;
  used_at: string | null;
  available_at: string | null;
  used_pct: number | null;
  exhausted: boolean;
  reset_at: string | null;
  invalid: boolean;
  checked_at: string | null;
  key_hash: string;
};

export async function listTokenHarborKeyCatalogForOwner(
  owner: SessionUser,
  now: Date = new Date(),
): Promise<TokenHarborKeyCatalogEntry[]> {
  const rows = await db
    .select({
      id: tokenHarborAccount.id,
      name: tokenHarborAccount.name,
      project: tokenHarborAccount.project,
      usedAt: tokenHarborAccount.usedAt,
      availableAt: tokenHarborAccount.availableAt,
      allowanceUsedPct: tokenHarborAccount.allowanceUsedPct,
      allowanceExhausted: tokenHarborAccount.allowanceExhausted,
      allowanceResetAt: tokenHarborAccount.allowanceResetAt,
      allowanceCheckedAt: tokenHarborAccount.allowanceCheckedAt,
      allowanceInvalid: tokenHarborAccount.allowanceInvalid,
      keyCiphertext: tokenHarborAccount.keyCiphertext,
      keyIv: tokenHarborAccount.keyIv,
      keyAuthTag: tokenHarborAccount.keyAuthTag,
    })
    .from(tokenHarborAccount)
    .where(ownership(owner, tokenHarborAccount.userId));

  const out: TokenHarborKeyCatalogEntry[] = [];
  for (const row of rows) {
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
      continue;
    }
    out.push({
      id: row.id,
      name: row.name,
      project: row.project,
      used_at: isoOrNull(row.usedAt),
      available_at: isoOrNull(row.availableAt),
      used_pct: row.allowanceUsedPct,
      exhausted: effectiveTokenHarborExhausted(row, now),
      reset_at: isoOrNull(row.allowanceResetAt),
      invalid: row.allowanceInvalid,
      checked_at: isoOrNull(row.allowanceCheckedAt),
      key_hash: hashSecret(apiKey),
    });
  }
  return out;
}

export async function listTokenHarborKeyCatalogForConsumer(
  rawToken: string,
  ip: string | null,
): Promise<TokenHarborKeyCatalogEntry[] | TokenHarborMachineError> {
  const resolved = await resolvePoolOwner(rawToken, ip);
  if (!resolved.ok) return { error: resolved.error };
  return listTokenHarborKeyCatalogForOwner(resolved.owner, new Date());
}

/**
 * Машинная выдача ключа без разбора токена (ядро для тестов и роута).
 *
 * Свободным считается аккаунт, у которого `available_at` пуст или уже прошёл,
 * ключ не отклонён вендором и лимит не исчерпан (или уже должен был
 * сброситься). Сначала выбираются аккаунты с идущим окном — их можно
 * докопировать до конца, — затем остальные.
 *
 * При выдаче аккаунт занимается до конца окна. Если окно уже идёт, оно НЕ
 * перезапускается; если окно прошло/не начиналось, запускается новое
 * (7 суток + 1 час). `project` аккаунта становится именем потребителя.
 *
 * `currentAccountId` — необязательная подсказка сторожа: если он уже держит
 * этот аккаунт, ему возвращается тот же ключ, а не тратится следующий. Если
 * окно истекло, запускается новое; если аккаунт исчерпан/отклонён — сторож
 * получает следующий свободный.
 */
export async function issueTokenHarborKeyForOwner(
  owner: SessionUser,
  input: {
    consumer: string;
    currentAccountId?: number | null;
    now?: Date;
    /** Не брать аккаунты, которые использовались позже, чем столько миллисекунд назад. */
    minIdleMs?: number;
    /** Явно не брать эти аккаунты (их уже держат другие провайдеры DSH). */
    excludeAccountIds?: number[];
  },
): Promise<TokenHarborOffer | TokenHarborMachineError> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const trackingUntil = new Date(
    now.getTime() + TOKENHARBOR_ALLOWANCE_TRACKING_MS,
  ).toISOString();
  const consumer = tokenHarborConsumer(input.consumer, 'room');
  const currentAccountId = input.currentAccountId ?? null;

  if (currentAccountId && Number.isInteger(currentAccountId) && currentAccountId > 0) {
    const currentOffer = await db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(tokenHarborAccount)
        .where(
          and(
            eq(tokenHarborAccount.id, currentAccountId),
            ownership(owner, tokenHarborAccount.userId),
          ),
        )
        .limit(1)
        .for('update');
      if (!current) return null;
      if (current.allowanceInvalid) return null;
      if (effectiveTokenHarborExhausted(current, now)) return null;

      const existingWindowEnd = isoOrNull(current.windowEndsAt);
      const windowActive = isTokenHarborWindowActive(existingWindowEnd, now);
      const windowStartedAt = windowActive
        ? (isoOrNull(current.windowStartedAt) ?? nowIso)
        : nowIso;
      const windowEndsAt = windowActive
        ? existingWindowEnd!
        : tokenHarborAvailableAt(nowIso);
      const projectChanged = (current.project ?? '') !== consumer;
      const rearmTracking =
        !windowActive ||
        projectChanged ||
        isTokenHarborAvailable(current.availableAt, now);
      const allowancePatch = windowActive
        ? {}
        : {
            allowanceUsedPct: null,
            allowanceExhausted: null,
            allowanceResetAt: null,
            allowancePlan: null,
            allowanceCheckedAt: null,
            allowanceError: null,
            allowanceErrorAt: null,
            allowanceInvalid: false,
          };

      const [updated] = await tx
        .update(tokenHarborAccount)
        .set({
          usedAt: nowIso,
          availableAt: windowEndsAt,
          windowStartedAt,
          windowEndsAt,
          project: consumer,
          ...(rearmTracking ? { allowanceTrackedUntil: trackingUntil } : {}),
          ...allowancePatch,
          updatedAt: nowIso,
        })
        .where(eq(tokenHarborAccount.id, current.id))
        .returning();
      if (!updated) return null;

      if (!windowActive || projectChanged) {
        await tx.insert(tokenHarborActivation).values({
          accountId: current.id,
          userId: owner.id,
          project: consumer,
          consumer,
          source: 'machine' satisfies TokenHarborActivationSource,
          activatedAt: nowIso,
        });
      }
      return offerFromRow(owner, updated, consumer, now);
    });
    if (currentOffer) return currentOffer;
  }

  const excludeIds = (input.excludeAccountIds ?? []).filter(
    (id) => Number.isInteger(id) && id > 0,
  );
  const idleCutoff =
    input.minIdleMs && input.minIdleMs > 0
      ? new Date(now.getTime() - input.minIdleMs).toISOString()
      : null;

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
          eq(tokenHarborAccount.allowanceInvalid, false),
          or(
            isNull(tokenHarborAccount.allowanceExhausted),
            eq(tokenHarborAccount.allowanceExhausted, false),
            lte(tokenHarborAccount.allowanceResetAt, nowIso),
          ),
          or(
            isNull(tokenHarborAccount.allowanceUsedPct),
            lt(tokenHarborAccount.allowanceUsedPct, 100),
            lte(tokenHarborAccount.allowanceResetAt, nowIso),
          ),
          ...(excludeIds.length
            ? [notInArray(tokenHarborAccount.id, excludeIds)]
            : []),
          ...(idleCutoff
            ? [
                or(
                  isNull(tokenHarborAccount.usedAt),
                  lte(tokenHarborAccount.usedAt, idleCutoff),
                ),
              ]
            : []),
        ),
      )
      .orderBy(
        sql`CASE WHEN ${tokenHarborAccount.windowEndsAt} IS NOT NULL AND ${tokenHarborAccount.windowEndsAt} > ${nowIso} THEN 0 ELSE 1 END`,
        sql`${tokenHarborAccount.windowEndsAt} asc nulls last`,
        sql`${tokenHarborAccount.usedAt} asc nulls first`,
        asc(tokenHarborAccount.id),
      )
      .limit(1)
      .for('update');
    if (!row) return null;

    const existingWindowEnd = isoOrNull(row.windowEndsAt);
    const windowActive = isTokenHarborWindowActive(existingWindowEnd, now);
    const windowStartedAt = windowActive
      ? (isoOrNull(row.windowStartedAt) ?? nowIso)
      : nowIso;
    const windowEndsAt = windowActive
      ? existingWindowEnd!
      : tokenHarborAvailableAt(nowIso);
    const projectChanged = (row.project ?? '') !== consumer;
    const allowancePatch = windowActive
      ? {}
      : {
          allowanceUsedPct: null,
          allowanceExhausted: null,
          allowanceResetAt: null,
          allowancePlan: null,
          allowanceCheckedAt: null,
          allowanceError: null,
          allowanceErrorAt: null,
          allowanceInvalid: false,
        };

    const [updated] = await tx
      .update(tokenHarborAccount)
      .set({
        usedAt: nowIso,
        availableAt: windowEndsAt,
        windowStartedAt,
        windowEndsAt,
        project: consumer,
        allowanceTrackedUntil: trackingUntil,
        ...allowancePatch,
        updatedAt: nowIso,
      })
      .where(eq(tokenHarborAccount.id, row.id))
      .returning();
    if (!updated) return null;

    if (!windowActive || projectChanged) {
      await tx.insert(tokenHarborActivation).values({
        accountId: row.id,
        userId: owner.id,
        project: consumer,
        consumer,
        source: 'machine' satisfies TokenHarborActivationSource,
        activatedAt: nowIso,
      });
    }
    return offerFromRow(owner, updated, consumer, now);
  });

  if (selected) return selected;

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
  options: {
    project?: string | null;
    currentAccountId?: number | null;
    now?: Date;
    minIdleMs?: number;
    excludeAccountIds?: number[];
  } = {},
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
    minIdleMs: options.minIdleMs,
    excludeAccountIds: options.excludeAccountIds,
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
 * занятость досрочно, как кнопка «Освободить» в интерфейсе, но окно не трогает.
 */
export async function reportTokenHarborKeyForConsumer(
  rawToken: string,
  ip: string | null,
  input: {
    accountId?: number;
    key?: string;
    outcome: TokenHarborReportOutcome;
    /** Время сброса лимита у вендора, если потребитель его назвал (ISO). */
    resetAt?: string | null;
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
    key: input.key,
    outcome: input.outcome,
    resetAt: input.resetAt,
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

/**
 * Найти аккаунт по самому ключу. Сторож DSH знает ключ, который стоит в
 * провайдере, но не id аккаунта в КАРМАНе; ключей в пуле сотни, поэтому
 * расшифровываем по одному и сравниваем. Ключ в лог не пишем.
 */
async function findTokenHarborAccountIdByKey(
  owner: SessionUser,
  key: string,
): Promise<number | null> {
  const rows = await db
    .select({
      id: tokenHarborAccount.id,
      name: tokenHarborAccount.name,
      keyCiphertext: tokenHarborAccount.keyCiphertext,
      keyIv: tokenHarborAccount.keyIv,
      keyAuthTag: tokenHarborAccount.keyAuthTag,
    })
    .from(tokenHarborAccount)
    .where(ownership(owner, tokenHarborAccount.userId));
  for (const row of rows) {
    try {
      const value = decryptSecret(
        {
          ciphertext: row.keyCiphertext,
          iv: row.keyIv,
          authTag: row.keyAuthTag,
        },
        tokenHarborAad(owner.id, row.name),
      );
      if (value === key) return row.id;
    } catch {
      // Повреждённая запись не должна ломать поиск остальных.
    }
  }
  return null;
}

/**
 * Время сброса лимита, названное потребителем доклада.
 *
 * Принимаем только настоящую дату: мусор в поле не должен становиться
 * «сбросом» в БД. Дата нормализуется в ISO — сравнения идут по одному формату.
 */
function tokenHarborReportedResetAt(value: string | null | undefined): string | null {
  if (!value) return null;
  const ms = new Date(value).getTime();
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

/** Ядро доклада о ключе без разбора токена (для тестов и машинного роута). */
export async function reportTokenHarborKeyForOwner(
  owner: SessionUser,
  input: {
    accountId?: number;
    key?: string;
    outcome: TokenHarborReportOutcome;
    /**
     * Время сброса лимита у вендора, если потребитель его назвал (ISO).
     *
     * Это ВТОРОЕ время, не занятость: по умолчанию «лимит исчерпан» мы
     * приравнивали к концу нашего окна (7 суток) — то есть аккаунт мог лежать
     * мёртвым заметно дольше реального сброса. Названный потребителем сброс
     * пишется в `allowance_reset_at`: после него исчерпание перестаёт считаться
     * (правило «reset_at прошёл — старые данные не считаются исчерпанием»), и
     * обход снова берёт аккаунт.
     */
    resetAt?: string | null;
    consumer: string;
    now?: Date;
  },
): Promise<TokenHarborReportResult> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  let accountId = input.accountId;
  if (!accountId && input.key) {
    accountId = (await findTokenHarborAccountIdByKey(owner, input.key)) ?? undefined;
    if (!accountId) return { error: { status: 404, error: 'Ключ не найден' } };
  }
  if (!accountId) return { error: { status: 400, error: 'Нужен account_id или key' } };
  const [row] = await db
    .select()
    .from(tokenHarborAccount)
    .where(
      and(
        eq(tokenHarborAccount.id, accountId),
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
  } else if (input.outcome === 'rate_limited') {
    // Частотный лимит: аккаунт не исчерпан, но его нельзя брать сразу снова.
    // Освобождаем и ставим used_at=сейчас, чтобы фильтр «холодных» аккаунтов
    // (min_idle_minutes) не выдал его в ближайшие 2 часа.
    const [cooled] = await db
      .update(tokenHarborAccount)
      .set({ availableAt: null, usedAt: nowIso, updatedAt: nowIso })
      .where(eq(tokenHarborAccount.id, row.id))
      .returning();
    if (cooled) updated = cooled;
  } else {
    const existingWindowEnd = isoOrNull(row.windowEndsAt);
    const windowActive = isTokenHarborWindowActive(existingWindowEnd, now);
    const windowStartedAt = windowActive
      ? (isoOrNull(row.windowStartedAt) ?? nowIso)
      : nowIso;
    const windowEndsAt = windowActive
      ? existingWindowEnd!
      : tokenHarborAvailableAt(nowIso);
    // Сброс лимита, названный потребителем: он знает время реального обновления
    // бесплатного лимита у вендора. Без него мы считаем сбросом конец своего
    // окна — и тогда исчерпанный аккаунт лежит мёртвым дольше нужного.
    const reportedResetAt = tokenHarborReportedResetAt(input.resetAt);
    const [blocked] = await db
      .update(tokenHarborAccount)
      .set(
        input.outcome === 'exhausted'
          ? {
              usedAt: nowIso,
              availableAt: windowEndsAt,
              windowStartedAt,
              windowEndsAt,
              allowanceUsedPct: 100,
              allowanceExhausted: true,
              allowanceResetAt: reportedResetAt ?? windowEndsAt,
              allowanceCheckedAt: nowIso,
              allowanceError: null,
              allowanceErrorAt: null,
              allowanceInvalid: false,
              updatedAt: nowIso,
            }
          : {
              usedAt: nowIso,
              availableAt: windowEndsAt,
              windowStartedAt,
              windowEndsAt,
              allowanceInvalid: true,
              allowanceError: 'Ключ отклонён TokenHarbor',
              allowanceErrorAt: nowIso,
              updatedAt: nowIso,
            },
      )
      .where(eq(tokenHarborAccount.id, row.id))
      .returning();
    if (blocked) updated = blocked;
  }

  const busy = !isTokenHarborAvailable(updated.availableAt, now);
  return {
    account_id: row.id,
    outcome: input.outcome,
    state: busy ? 'busy' : 'active',
    exhausted: effectiveTokenHarborExhausted(updated, now),
    invalid: updated.allowanceInvalid,
    reset_at: isoOrNull(updated.availableAt),
  };
}

// --- Остаток бесплатного лимита TokenHarbor ---------------------------------

export type TokenHarborAllowance = {
  plan: string;
  usedPct: number | null;
  exhausted: boolean | null;
  resetAt: string | null;
  source: 'free' | 'plan' | 'none';
  activated: boolean;
  modelsEnabled: boolean;
  onPlan: boolean;
  planName: string | null;
};

export type TokenHarborAllowanceFetchResult =
  | { ok: true; data: TokenHarborAllowance }
  | { ok: false; error: string; status?: number };

export type TokenHarborAllowanceSweepResult = {
  total: number;
  checked: number;
  updated: number;
  failed: number;
  skipped: number;
  locked: boolean;
};

function allowancePercentage(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < 0 || value > 100) return null;
  return Math.round(value);
}

function allowanceTimestamp(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  return null;
}

function allowanceLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const label = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120);
  return label || null;
}

/**
 * Разобрать ответ `GET /api/cli/free-tier`. Форма — как у официального
 * клиента TokenHarbor: `on_plan`, `activated`, `models_enabled`, `used_pct`,
 * `exhausted`, `reset_at`, `plan_name`, `plan_used_pct`, `plan_exhausted`.
 *
 * Сначала берём бесплатное окно (`activated && models_enabled`), затем
 * платное (`on_plan`). Если вендор говорит «модели выключены» или «плана
 * нет», процент остаётся пустым, но статус сохраняется — UI показывает его
 * словами, а не выдуманным нулём.
 */
export function parseTokenHarborAllowance(
  payload: unknown,
): { ok: true; data: TokenHarborAllowance } | { ok: false; error: string } {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'TokenHarbor вернул некорректный ответ' };
  }
  const record = payload as Record<string, unknown>;
  const onPlan = record.on_plan;
  const activated = record.activated;
  const modelsEnabled = record.models_enabled;
  if (
    typeof onPlan !== 'boolean' ||
    typeof activated !== 'boolean' ||
    typeof modelsEnabled !== 'boolean'
  ) {
    return { ok: false, error: 'TokenHarbor вернул неполные данные' };
  }

  const planName = allowanceLabel(record.plan_name);
  const resetAt = allowanceTimestamp(record.reset_at) ?? allowanceTimestamp(record.period_ends_at);
  const freePct = allowancePercentage(record.used_pct);
  const freeExhausted = typeof record.exhausted === 'boolean' ? record.exhausted : null;
  const planPct = allowancePercentage(record.plan_used_pct);
  const planExhausted =
    typeof record.plan_exhausted === 'boolean' ? record.plan_exhausted : null;

  if (activated && modelsEnabled) {
    if (freePct === null || freeExhausted === null) {
      return { ok: false, error: 'TokenHarbor вернул неполные данные' };
    }
    return {
      ok: true,
      data: {
        plan: onPlan && planName ? `${planName} · free tier` : 'Free tier',
        usedPct: freePct,
        exhausted: freeExhausted,
        resetAt,
        source: 'free',
        activated,
        modelsEnabled,
        onPlan,
        planName,
      },
    };
  }

  if (onPlan) {
    if (planPct === null || planExhausted === null) {
      return { ok: false, error: 'TokenHarbor вернул неполные данные' };
    }
    return {
      ok: true,
      data: {
        plan: planName ?? 'Pass',
        usedPct: planPct,
        exhausted: planExhausted,
        resetAt,
        source: 'plan',
        activated,
        modelsEnabled,
        onPlan,
        planName,
      },
    };
  }

  return {
    ok: true,
    data: {
      plan: activated ? 'Free models disabled' : 'No active plan',
      usedPct: null,
      exhausted: null,
      resetAt,
      source: 'none',
      activated,
      modelsEnabled,
      onPlan,
      planName,
    },
  };
}

/** Запросить остаток у TokenHarbor по API-ключу. */
export async function fetchTokenHarborAllowance(
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<TokenHarborAllowanceFetchResult> {
  if (!apiKey) return { ok: false, error: 'API-ключ пуст' };
  let response: Response;
  try {
    response = await fetchImpl(TOKENHARBOR_ALLOWANCE_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(TOKENHARBOR_ALLOWANCE_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, error: 'TokenHarbor не ответил (сеть или таймаут)' };
  }
  if (response.status === 401 || response.status === 403) {
    return {
      ok: false,
      error: `Ключ отклонён TokenHarbor (HTTP ${response.status})`,
      status: response.status,
    };
  }
  if (response.status === 429) {
    return {
      ok: false,
      error: 'TokenHarbor ограничил частоту запросов (HTTP 429)',
      status: response.status,
    };
  }
  if (!response.ok) {
    return {
      ok: false,
      error: `TokenHarbor вернул ошибку HTTP ${response.status}`,
      status: response.status,
    };
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { ok: false, error: 'TokenHarbor вернул некорректный ответ' };
  }
  return parseTokenHarborAllowance(payload);
}

async function recordAllowanceError(
  accountId: number,
  error: string,
  nowIso: string,
  invalid = false,
): Promise<void> {
  const patch: {
    allowanceError: string;
    allowanceErrorAt: string;
    allowanceCheckedAt: string;
    updatedAt: string;
    allowanceInvalid?: boolean;
  } = {
    allowanceError: error,
    allowanceErrorAt: nowIso,
    allowanceCheckedAt: nowIso,
    updatedAt: nowIso,
  };
  if (invalid) patch.allowanceInvalid = true;
  await db
    .update(tokenHarborAccount)
    .set(patch)
    .where(eq(tokenHarborAccount.id, accountId));
}

async function applyAllowanceSuccess(
  accountId: number,
  data: TokenHarborAllowance,
  nowIso: string,
  extra: {
    windowStartedAt?: string;
    windowEndsAt?: string;
    availableAt?: string;
  } = {},
): Promise<void> {
  await db
    .update(tokenHarborAccount)
    .set({
      ...extra,
      allowanceUsedPct: data.usedPct,
      allowanceExhausted: data.exhausted,
      allowanceResetAt: data.resetAt,
      allowancePlan: data.plan,
      allowanceCheckedAt: nowIso,
      allowanceError: null,
      allowanceErrorAt: null,
      allowanceInvalid: false,
      updatedAt: nowIso,
    })
    .where(eq(tokenHarborAccount.id, accountId));
}

/**
 * Обход только тех аккаунтов, у которых сейчас идёт окно и есть что проверять:
 * лимит не исчерпан, ключ не отклонён, нет свежей ошибки. Исчерпанный аккаунт
 * не дёргаем до сброса (`reset_at`) или новой активации; аккаунт без окна —
 * до следующего копирования/выдачи. После копирования `allowance_checked_at`
 * очищается: неисчерпанный аккаунт снова попадёт в обход, исчерпанный — только
 * после `reset_at` или ручной кнопки.
 *
 * Запросы идут по одному с паузой: вендор режет частоту по IP. После ошибки
 * (в том числе 429) аккаунт не проверяется 15 минут.
 * `limit` ограничивает число аккаунтов за проход (воркер берёт 1: один
 * аккаунт за тик, самый давно проверенный / ещё не проверенный).
 *
 * Успешная проверка также подхватывает время сброса с сайта: окно
 * пересчитывается как `reset_at - 7 суток` … `reset_at + 1 час`, а занятость
 * (если аккаунт сейчас занят) продлевается до нового конца окна.
 *
 * Без advisory-блокировки — её берёт `refreshTokenHarborAllowances`; эта
 * функция вынесена для тестов (PGlite) и ручных прогонов.
 */
export async function runTokenHarborAllowanceSweep(
  options: {
    now?: Date;
    fetchImpl?: typeof fetch;
    concurrency?: number;
    delayMs?: number;
    limit?: number;
  } = {},
): Promise<TokenHarborAllowanceSweepResult> {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const fetchImpl = options.fetchImpl ?? fetch;
  const limit = Math.max(1, Math.min(options.limit ?? 1000, 1000));
  const concurrency = Math.max(
    1,
    Math.min(options.concurrency ?? TOKENHARBOR_ALLOWANCE_CONCURRENCY, 20),
  );
  const delayMs = Math.max(0, options.delayMs ?? TOKENHARBOR_ALLOWANCE_DELAY_MS);
  const errorCutoffIso = new Date(
    now.getTime() - TOKENHARBOR_ALLOWANCE_ERROR_BACKOFF_MS,
  ).toISOString();

  // Сброс уже прошёл — старые «исчерпан/100%» больше не блокируют проверку.
  const resetPassed = and(
    isNotNull(tokenHarborAccount.allowanceResetAt),
    lte(tokenHarborAccount.allowanceResetAt, nowIso),
  );
  const notExhausted = or(
    isNull(tokenHarborAccount.allowanceExhausted),
    eq(tokenHarborAccount.allowanceExhausted, false),
    resetPassed,
  );
  const hasRemaining = or(
    isNull(tokenHarborAccount.allowanceUsedPct),
    lt(tokenHarborAccount.allowanceUsedPct, 100),
    resetPassed,
  );
  const noRecentError = or(
    isNull(tokenHarborAccount.allowanceError),
    isNull(tokenHarborAccount.allowanceErrorAt),
    lte(tokenHarborAccount.allowanceErrorAt, errorCutoffIso),
  );
  const hasLimitOrError = or(
    isNotNull(tokenHarborAccount.allowanceUsedPct),
    isNotNull(tokenHarborAccount.allowanceError),
  );
  const rows = await db
    .select({
      id: tokenHarborAccount.id,
      userId: tokenHarborAccount.userId,
      name: tokenHarborAccount.name,
      keyCiphertext: tokenHarborAccount.keyCiphertext,
      keyIv: tokenHarborAccount.keyIv,
      keyAuthTag: tokenHarborAccount.keyAuthTag,
      availableAt: tokenHarborAccount.availableAt,
    })
    .from(tokenHarborAccount)
    .where(
      and(
        isNotNull(tokenHarborAccount.windowEndsAt),
        gt(tokenHarborAccount.windowEndsAt, nowIso),
        isNotNull(tokenHarborAccount.allowanceTrackedUntil),
        gt(tokenHarborAccount.allowanceTrackedUntil, nowIso),
        eq(tokenHarborAccount.allowanceInvalid, false),
        notExhausted,
        hasRemaining,
        noRecentError,
        or(isNull(tokenHarborAccount.allowanceCheckedAt), hasLimitOrError),
      ),
    )
    .orderBy(sql`${tokenHarborAccount.allowanceCheckedAt} asc nulls first`, asc(tokenHarborAccount.id))
    .limit(limit);

  let checked = 0;
  let updated = 0;
  let failed = 0;
  let cursor = 0;

  async function worker(): Promise<void> {
    for (;;) {
      const index = cursor;
      cursor += 1;
      const row = rows[index];
      if (!row) return;

      try {
        let apiKey: string;
        try {
          apiKey = decryptSecret(
            {
              ciphertext: row.keyCiphertext,
              iv: row.keyIv,
              authTag: row.keyAuthTag,
            },
            tokenHarborAad(row.userId, row.name),
          );
        } catch {
          await recordAllowanceError(row.id, 'Не удалось расшифровать ключ', nowIso);
          failed += 1;
          continue;
        }

        const result = await fetchTokenHarborAllowance(apiKey, fetchImpl);
        if (!result.ok) {
          await recordAllowanceError(
            row.id,
            result.error,
            nowIso,
            result.status === 401 || result.status === 403,
          );
          failed += 1;
          continue;
        }

        // Время периода берём с сайта: reset_at — конец 7-суточного лимита,
        // плюс час буфера. Начало — reset_at минус 7 суток. Если аккаунт
        // сейчас занят, занятость продлеваем до нового конца окна.
        const windowPatch: {
          windowStartedAt?: string;
          windowEndsAt?: string;
          availableAt?: string;
        } = {};
        if (result.data.resetAt) {
          const resetMs = new Date(result.data.resetAt).getTime();
          if (Number.isFinite(resetMs)) {
            const vendorEndsAt = new Date(resetMs + TOKENHARBOR_BUFFER_MS).toISOString();
            windowPatch.windowStartedAt = new Date(
              resetMs - TOKENHARBOR_LIMIT_MS,
            ).toISOString();
            windowPatch.windowEndsAt = vendorEndsAt;
            const availableMs = row.availableAt ? new Date(row.availableAt).getTime() : NaN;
            if (Number.isFinite(availableMs) && availableMs > now.getTime()) {
              windowPatch.availableAt = vendorEndsAt;
            }
          }
        }

        await applyAllowanceSuccess(row.id, result.data, nowIso, windowPatch);
        checked += 1;
        updated += 1;
      } finally {
        if (delayMs > 0) await sleep(delayMs);
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(rows.length, 1)) }, () => worker()),
  );

  return {
    total: rows.length,
    checked,
    updated,
    failed,
    skipped: 0,
    locked: false,
  };
}

export type TokenHarborManualCheckResult =
  | {
      ok: true;
      data: {
        usedPct: number | null;
        exhausted: boolean | null;
        resetAt: string | null;
        plan: string | null;
        checkedAt: string;
        error: string | null;
        invalid: boolean;
      };
    }
  | { ok: false; error: string };

/**
 * Разовая принудительная проверка остатка по кнопке «Проверить». Работает
 * независимо от `allowance_tracked_until` (автопроверка уже могла остановиться),
 * но саму метку не двигает и окно/занятость не трогает. Ошибка вендора
 * записывается в allowance-поля и возвращается в `data.error`.
 */
export async function checkTokenHarborAllowanceForOwner(
  user: SessionUser,
  id: number,
  now: Date = new Date(),
  fetchImpl: typeof fetch = fetch,
): Promise<TokenHarborManualCheckResult> {
  const nowIso = now.toISOString();
  const [row] = await db
    .select()
    .from(tokenHarborAccount)
    .where(and(eq(tokenHarborAccount.id, id), ownership(user, tokenHarborAccount.userId)))
    .limit(1);
  if (!row) return { ok: false, error: 'Ключ не найден' };

  let apiKey: string;
  try {
    apiKey = decryptSecret(
      {
        ciphertext: row.keyCiphertext,
        iv: row.keyIv,
        authTag: row.keyAuthTag,
      },
      tokenHarborAad(user.id, row.name),
    );
  } catch {
    await recordAllowanceError(row.id, 'Не удалось расшифровать ключ', nowIso);
    return { ok: false, error: 'Не удалось расшифровать ключ' };
  }

  const result = await fetchTokenHarborAllowance(apiKey, fetchImpl);
  if (!result.ok) {
    await recordAllowanceError(
      row.id,
      result.error,
      nowIso,
      result.status === 401 || result.status === 403,
    );
    return {
      ok: true,
      data: {
        usedPct: row.allowanceUsedPct,
        exhausted: row.allowanceExhausted,
        resetAt: isoOrNull(row.allowanceResetAt),
        plan: row.allowancePlan,
        checkedAt: nowIso,
        error: result.error,
        invalid: row.allowanceInvalid || result.status === 401 || result.status === 403,
      },
    };
  }

  await applyAllowanceSuccess(row.id, result.data, nowIso);
  return {
    ok: true,
    data: {
      usedPct: result.data.usedPct,
      exhausted: result.data.exhausted,
      resetAt: result.data.resetAt,
      plan: result.data.plan,
      checkedAt: nowIso,
      error: null,
      invalid: false,
    },
  };
}

/**
 * Тот же обход, но под сессионной advisory-блокировкой: пересекающиеся тики
 * воркера не пойдут к вендору дважды. Если блокировку держит другой проход,
 * возвращается `locked: true` без работы. За тик — один аккаунт.
 */
export async function refreshTokenHarborAllowances(
  options: {
    now?: Date;
    fetchImpl?: typeof fetch;
    concurrency?: number;
    delayMs?: number;
    limit?: number;
  } = {},
): Promise<TokenHarborAllowanceSweepResult> {
  const outcome = await withSessionAdvisoryLock(
    pgAdvisoryLockPool(pool),
    TOKENHARBOR_ALLOWANCE_LOCK_KEY,
    () => runTokenHarborAllowanceSweep({ ...options, limit: options.limit ?? 1 }),
  );
  if (!outcome.acquired) {
    return { total: 0, checked: 0, updated: 0, failed: 0, skipped: 0, locked: true };
  }
  return outcome.value!;
}

/**
 * Статистика по проектам: сколько раз аккаунт активировали для проекта и
 * сколько аккаунтов сейчас в идущем окне. История — `tokenharbor_activation`
 * (строка на старт окна или смену проекта), текущее окно — `window_ends_at`.
 * Названия сравниваются без учёта регистра и лишних пробелов.
 */
export async function listTokenHarborProjectStats(
  user: SessionUser,
  now: Date = new Date(),
): Promise<TokenHarborProjectStat[]> {
  const [activations, accounts] = await Promise.all([
    db
      .select({
        project: tokenHarborActivation.project,
        activatedAt: tokenHarborActivation.activatedAt,
      })
      .from(tokenHarborActivation)
      .where(ownership(user, tokenHarborActivation.userId)),
    db
      .select({
        project: tokenHarborAccount.project,
        windowEndsAt: tokenHarborAccount.windowEndsAt,
      })
      .from(tokenHarborAccount)
      .where(ownership(user, tokenHarborAccount.userId)),
  ]);

  const stats = new Map<string, TokenHarborProjectStat>();
  const keyOf = (value: string | null | undefined) => (value ?? '').trim().toLowerCase();
  const displayOf = (value: string | null | undefined) => (value ?? '').trim() || 'Без проекта';
  const touch = (value: string | null | undefined): TokenHarborProjectStat => {
    const key = keyOf(value);
    let entry = stats.get(key);
    if (!entry) {
      entry = { project: displayOf(value), activations: 0, active: 0, lastActivatedAt: null };
      stats.set(key, entry);
    } else if (entry.project === 'Без проекта' && (value ?? '').trim()) {
      entry.project = displayOf(value);
    }
    return entry;
  };

  for (const row of activations) {
    const entry = touch(row.project);
    const activatedAt = isoOrNull(row.activatedAt) ?? row.activatedAt;
    entry.activations += 1;
    if (!entry.lastActivatedAt || activatedAt > entry.lastActivatedAt) {
      entry.lastActivatedAt = activatedAt;
    }
  }

  const nowMs = now.getTime();
  for (const row of accounts) {
    const windowEndsAt = isoOrNull(row.windowEndsAt);
    if (!windowEndsAt) continue;
    if (new Date(windowEndsAt).getTime() <= nowMs) continue;
    touch(row.project).active += 1;
  }

  return [...stats.values()].sort(
    (a, b) =>
      b.activations - a.activations ||
      b.active - a.active ||
      a.project.localeCompare(b.project, 'ru'),
  );
}
