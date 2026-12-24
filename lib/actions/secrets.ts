'use server';

import type { ZodType } from 'zod';
import type { SessionUser } from '@/lib/auth/rbac';
import {
  secretProjectCreateSchema,
  secretProjectUpdateSchema,
  secretItemUpsertSchema,
  secretTokenCreateSchema,
  secretCardCreateSchema,
  secretCardUpdateSchema,
  secretCardFieldUpsertSchema,
  secretCardImportSchema,
  secretGrantCreateSchema,
  secretPolicyCreateSchema,
  secretBootstrapCreateSchema,
} from '@/lib/validation/secret';
import {
  createProject,
  updateProject,
  deleteProject,
  upsertItem,
  deleteItem,
  revealItem,
  createToken,
  revokeToken,
  createCard,
  updateCard,
  deleteCard,
  upsertCardField,
  deleteCardField,
  revealCardField,
  importCards,
  createGrant,
  revokeGrant,
  createPolicy,
  revokePolicy,
} from '@/lib/services/secrets';
import { createBootstrap, revokeBootstrap } from '@/lib/services/bootstrap';
import { isUniqueViolation } from '@/lib/db/pg-error';
import { idValue } from '@/lib/validation/common';
import { requireSecretsAccess, revalidateAll, type ActionResult } from './_internal';

type SecretsGuard = Awaited<ReturnType<typeof requireSecretsAccess>>;

/**
 * Общий транспорт действий секретов с телом: гейт доступа уже взят в самом
 * action (его требует `write-paths.test.ts`), здесь — разбор схемы, вызов
 * сервиса и перечитка страниц только при успехе.
 */
async function runSecretsValuesAction<TInput, TData>(
  guard: SecretsGuard,
  values: unknown,
  schema: ZodType<TInput>,
  run: (user: SessionUser, data: TInput) => Promise<ActionResult<TData>>,
): Promise<ActionResult<TData>> {
  if (guard.user === null) return { ok: false, error: guard.error };
  const parsed = schema.safeParse(values);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Некорректные данные' };
  }
  const result = await run(guard.user, parsed.data);
  if (result.ok) revalidateAll();
  return result;
}

/** То же для действий, которые принимают один id. */
async function runSecretsIdAction<TData>(
  guard: SecretsGuard,
  id: number,
  run: (user: SessionUser, id: number) => Promise<ActionResult<TData>>,
  options: { revalidate?: boolean } = {},
): Promise<ActionResult<TData>> {
  if (guard.user === null) return { ok: false, error: guard.error };
  const result = await run(guard.user, id);
  if (result.ok && options.revalidate !== false) revalidateAll();
  return result;
}

export async function createProjectAction(values: unknown): Promise<ActionResult<{ id: number }>> {
  const guard = await requireSecretsAccess();
  if (guard.user === null) return { ok: false, error: guard.error };
  const user = guard.user;
  const parsed = secretProjectCreateSchema.safeParse(values);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Некорректные данные' };
  try {
    const id = await createProject(user, parsed.data);
    revalidateAll();
    return { ok: true, data: { id } };
  } catch (e) {
    if (isUniqueViolation(e)) return { ok: false, error: 'Слаг уже занят' };
    throw e;
  }
}

export async function updateProjectAction(values: unknown): Promise<ActionResult> {
  const guard = await requireSecretsAccess();
  if (guard.user === null) return { ok: false, error: guard.error };
  const user = guard.user;
  const parsed = secretProjectUpdateSchema.safeParse(values);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Некорректные данные' };
  try {
    const ok = await updateProject(user, parsed.data);
    if (!ok) return { ok: false, error: 'Проект не найден' };
    revalidateAll();
    return { ok: true };
  } catch (e) {
    if (isUniqueViolation(e)) return { ok: false, error: 'Слаг уже занят' };
    throw e;
  }
}

export async function deleteProjectAction(id: number): Promise<ActionResult> {
  const guard = await requireSecretsAccess();
  if (guard.user === null) return { ok: false, error: guard.error };
  const user = guard.user;
  const parsedId = idValue().safeParse(id);
  if (!parsedId.success) return { ok: false, error: 'Некорректный id' };
  const ok = await deleteProject(user, parsedId.data);
  if (!ok) return { ok: false, error: 'Проект не найден' };
  revalidateAll();
  return { ok: true };
}

export async function upsertItemAction(values: unknown): Promise<ActionResult> {
  const guard = await requireSecretsAccess();
  if (guard.user === null) return { ok: false, error: guard.error };
  const user = guard.user;
  const parsed = secretItemUpsertSchema.safeParse(values);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Некорректные данные' };
  const ok = await upsertItem(user, parsed.data);
  if (!ok) return { ok: false, error: 'Проект не найден' };
  revalidateAll();
  return { ok: true };
}

export async function deleteItemAction(id: number): Promise<ActionResult> {
  const guard = await requireSecretsAccess();
  if (guard.user === null) return { ok: false, error: guard.error };
  const user = guard.user;
  const parsedId = idValue().safeParse(id);
  if (!parsedId.success) return { ok: false, error: 'Некорректный id' };
  const ok = await deleteItem(user, parsedId.data);
  if (!ok) return { ok: false, error: 'Секрет не найден' };
  revalidateAll();
  return { ok: true };
}

/** Расшифровывает одно значение для показа владельцу. */
export async function revealItemAction(id: number): Promise<ActionResult<{ value: string }>> {
  const guard = await requireSecretsAccess();
  if (guard.user === null) return { ok: false, error: guard.error };
  const user = guard.user;
  const parsedId = idValue().safeParse(id);
  if (!parsedId.success) return { ok: false, error: 'Некорректный id' };
  try {
    const value = await revealItem(user, parsedId.data);
    if (value === null) return { ok: false, error: 'Секрет не найден' };
    return { ok: true, data: { value } };
  } catch {
    return { ok: false, error: 'Сервис секретов недоступен (мастер-ключ?)' };
  }
}

// --- Карточки секретов (vault Ф1) --------------------------------------------

export async function createCardAction(values: unknown): Promise<ActionResult<{ id: number }>> {
  const guard = await requireSecretsAccess();
  return runSecretsValuesAction(guard, values, secretCardCreateSchema, async (user, data) => {
    try {
      const id = await createCard(user, data);
      if (id === null) return { ok: false, error: 'Проект не найден' };
      return { ok: true, data: { id } };
    } catch (e) {
      if (isUniqueViolation(e)) {
        return { ok: false, error: 'Карточка с таким программным обозначением уже есть' };
      }
      throw e;
    }
  });
}

export async function updateCardAction(values: unknown): Promise<ActionResult> {
  const guard = await requireSecretsAccess();
  return runSecretsValuesAction(guard, values, secretCardUpdateSchema, async (user, data) => {
    try {
      const ok = await updateCard(user, data);
      if (!ok) return { ok: false, error: 'Карточка не найдена' };
      return { ok: true };
    } catch (e) {
      if (isUniqueViolation(e)) {
        return { ok: false, error: 'Карточка с таким программным обозначением уже есть' };
      }
      throw e;
    }
  });
}

export async function deleteCardAction(id: number): Promise<ActionResult> {
  const guard = await requireSecretsAccess();
  const parsedId = idValue().safeParse(id);
  if (!parsedId.success) return { ok: false, error: 'Некорректный id' };
  return runSecretsIdAction(guard, parsedId.data, async (user, cardId) => {
    const ok = await deleteCard(user, cardId);
    return ok ? { ok: true } : { ok: false, error: 'Карточка не найдена' };
  });
}

export async function upsertCardFieldAction(values: unknown): Promise<ActionResult> {
  const guard = await requireSecretsAccess();
  return runSecretsValuesAction(guard, values, secretCardFieldUpsertSchema, async (user, data) => {
    const ok = await upsertCardField(user, data);
    return ok ? { ok: true } : { ok: false, error: 'Карточка не найдена' };
  });
}

export async function deleteCardFieldAction(id: number): Promise<ActionResult> {
  const guard = await requireSecretsAccess();
  const parsedId = idValue().safeParse(id);
  if (!parsedId.success) return { ok: false, error: 'Некорректный id' };
  return runSecretsIdAction(guard, parsedId.data, async (user, fieldId) => {
    const ok = await deleteCardField(user, fieldId);
    return ok ? { ok: true } : { ok: false, error: 'Поле не найдено' };
  });
}

/** Импорт карточек из CSV (браузерный экспорт паролей и т.п.). */
export async function importCardsAction(
  values: unknown,
): Promise<ActionResult<{ imported: number; skipped: number }>> {
  const guard = await requireSecretsAccess();
  return runSecretsValuesAction(guard, values, secretCardImportSchema, async (user, data) => {
    try {
      const result = await importCards(user, data.projectId, data.csv);
      if (result === null) return { ok: false, error: 'Проект не найден' };
      if (result.imported === 0) return { ok: false, error: 'В файле не найдено карточек для импорта' };
      return { ok: true, data: result };
    } catch {
      return { ok: false, error: 'Сервис секретов недоступен (мастер-ключ?)' };
    }
  });
}

/** Расшифровывает значение поля карточки для показа владельцу. */
export async function revealCardFieldAction(id: number): Promise<ActionResult<{ value: string }>> {
  const guard = await requireSecretsAccess();
  const parsedId = idValue().safeParse(id);
  if (!parsedId.success) return { ok: false, error: 'Некорректный id' };
  return runSecretsIdAction(
    guard,
    parsedId.data,
    async (user, fieldId) => {
      try {
        const value = await revealCardField(user, fieldId);
        if (value === null) return { ok: false, error: 'Поле не найдено' };
        return { ok: true, data: { value } };
      } catch {
        return { ok: false, error: 'Сервис секретов недоступен (мастер-ключ?)' };
      }
    },
    { revalidate: false },
  );
}

// --- Выдача доступа между комнатами (grant) ----------------------------------

/** Выдаёт другой комнате доступ к одному ключу (значение не копируется). */
export async function createGrantAction(values: unknown): Promise<ActionResult<{ id: number }>> {
  const guard = await requireSecretsAccess();
  if (guard.user === null) return { ok: false, error: guard.error };
  const user = guard.user;
  const parsed = secretGrantCreateSchema.safeParse(values);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Некорректные данные' };
  try {
    const result = await createGrant(user, parsed.data);
    if (!result.ok) return { ok: false, error: result.error };
    revalidateAll();
    return { ok: true, data: { id: result.id } };
  } catch (e) {
    // Гонка двух выдач на одно имя — ловит partial unique в БД.
    if (isUniqueViolation(e)) return { ok: false, error: 'Такой доступ уже выдан' };
    throw e;
  }
}

export async function revokeGrantAction(id: number): Promise<ActionResult> {
  const guard = await requireSecretsAccess();
  if (guard.user === null) return { ok: false, error: guard.error };
  const user = guard.user;
  const parsedId = idValue().safeParse(id);
  if (!parsedId.success) return { ok: false, error: 'Некорректный id' };
  const ok = await revokeGrant(user, parsedId.data);
  if (!ok) return { ok: false, error: 'Выдача не найдена' };
  revalidateAll();
  return { ok: true };
}

// --- Политика приёма (S2, D-119) ----------------------------------------------

/** Объявляет политику приёма своей комнаты: дальше предложения по тройке принимаются сразу. */
export async function createPolicyAction(values: unknown): Promise<ActionResult<{ id: number }>> {
  const guard = await requireSecretsAccess();
  if (guard.user === null) return { ok: false, error: guard.error };
  const user = guard.user;
  const parsed = secretPolicyCreateSchema.safeParse(values);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Некорректные данные' };
  const result = await createPolicy(user, parsed.data);
  if (!result.ok) return { ok: false, error: result.error };
  revalidateAll();
  return { ok: true, data: { id: result.id } };
}

export async function revokePolicyAction(id: number): Promise<ActionResult> {
  const guard = await requireSecretsAccess();
  if (guard.user === null) return { ok: false, error: guard.error };
  const parsedId = idValue().safeParse(id);
  if (!parsedId.success) return { ok: false, error: 'Некорректный id' };
  const ok = await revokePolicy(guard.user, parsedId.data);
  if (!ok) return { ok: false, error: 'Политика приёма не найдена' };
  revalidateAll();
  return { ok: true };
}

/** Создаёт токен; возвращает сам токен ОДИН раз (потом — только хэш в БД). */
export async function createTokenAction(values: unknown): Promise<ActionResult<{ token: string }>> {
  const guard = await requireSecretsAccess();
  if (guard.user === null) return { ok: false, error: guard.error };
  const user = guard.user;
  const parsed = secretTokenCreateSchema.safeParse(values);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Некорректные данные' };
  const token = await createToken(user, parsed.data);
  if (token === null) return { ok: false, error: 'Проект не найден' };
  revalidateAll();
  return { ok: true, data: { token } };
}

export async function revokeTokenAction(id: number): Promise<ActionResult> {
  const guard = await requireSecretsAccess();
  if (guard.user === null) return { ok: false, error: guard.error };
  const user = guard.user;
  const parsedId = idValue().safeParse(id);
  if (!parsedId.success) return { ok: false, error: 'Некорректный id' };
  const ok = await revokeToken(user, parsedId.data);
  if (!ok) return { ok: false, error: 'Токен не найден' };
  revalidateAll();
  return { ok: true };
}

// --- Времянка: одноразовый bootstrap-код комнаты (задача владельца 2026-08-10) ---

/**
 * Выпускает времянку. Код возвращается ОДИН раз и показывается владельцу —
 * именно его можно продиктовать проекту; долгоживущий токен так не пересылается.
 */
export async function createBootstrapAction(
  values: unknown,
): Promise<ActionResult<{ code: string; expiresAt: string; canWrite: boolean }>> {
  const guard = await requireSecretsAccess();
  if (guard.user === null) return { ok: false, error: guard.error };
  const user = guard.user;
  const parsed = secretBootstrapCreateSchema.safeParse(values);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Некорректные данные' };
  const issued = await createBootstrap(user, parsed.data);
  if (!issued) return { ok: false, error: 'Комната не найдена' };
  revalidateAll();
  return { ok: true, data: { code: issued.code, expiresAt: issued.expiresAt, canWrite: issued.canWrite } };
}

/** Гасит невостребованную времянку до срока (передумали / продиктовали не тому). */
export async function revokeBootstrapAction(id: number): Promise<ActionResult> {
  const guard = await requireSecretsAccess();
  if (guard.user === null) return { ok: false, error: guard.error };
  const user = guard.user;
  const parsedId = idValue().safeParse(id);
  if (!parsedId.success) return { ok: false, error: 'Некорректный id' };
  const ok = await revokeBootstrap(user, parsedId.data);
  // Обменянную времянку гасить нечего — она уже мертва; отзывается выданный токен.
  if (!ok) return { ok: false, error: 'Времянка не найдена или уже погашена' };
  revalidateAll();
  return { ok: true };
}
