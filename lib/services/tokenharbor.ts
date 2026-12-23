import 'server-only';
import { and, eq, isNull, lte, or } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { tokenHarborAccount } from '@/lib/db/schema';
import { ownership, type SessionUser } from '@/lib/auth/rbac';
import { decryptSecret, encryptSecret } from '@/lib/secrets/crypto';
import { isUniqueViolation } from '@/lib/db/pg-error';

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
