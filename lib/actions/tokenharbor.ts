'use server';

import {
  parseTokenHarborAccountList,
  tokenHarborBatchSchema,
  tokenHarborCreateSchema,
  tokenHarborPasswordSchema,
  tokenHarborProjectSchema,
  tokenHarborUpdateSchema,
} from '@/lib/validation/tokenharbor';
import { idValue } from '@/lib/validation/common';
import {
  checkTokenHarborAllowanceForOwner,
  copyTokenHarborKey,
  createTokenHarborAccount,
  createTokenHarborAccounts,
  getTokenHarborPassword,
  releaseTokenHarborAccount,
  setTokenHarborPassword,
  updateTokenHarborAccount,
} from '@/lib/services/tokenharbor';
import { currentUserOrNull, revalidateAll, type ActionResult } from './_internal';

/**
 * Server Actions базы TokenHarbor. Раздел только владельца: проверка стоит
 * в каждом действии, а не только на странице (server action можно вызвать
 * POST'ом из любого браузера с валидной cookie).
 */
export async function createTokenHarborAccountAction(
  values: unknown,
): Promise<ActionResult<{ id: number }>> {
  const user = await currentUserOrNull();
  if (!user) return { ok: false, error: 'Требуется авторизация' };
  if (!user.isSuperuser) return { ok: false, error: 'Недостаточно прав' };
  const parsed = tokenHarborCreateSchema.safeParse(values);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Некорректные данные' };
  }
  const result = await createTokenHarborAccount(user, parsed.data);
  if (!result.ok) return { ok: false, error: result.error };
  revalidateAll();
  return { ok: true, data: result.data };
}

/** Пакетное добавление: текст разбирается на сервере, а не в браузере. */
export async function createTokenHarborAccountsAction(
  values: unknown,
): Promise<ActionResult<{ added: number; failed: { name: string; error: string }[] }>> {
  const user = await currentUserOrNull();
  if (!user) return { ok: false, error: 'Требуется авторизация' };
  if (!user.isSuperuser) return { ok: false, error: 'Недостаточно прав' };
  const parsed = tokenHarborBatchSchema.safeParse(values);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Некорректные данные' };
  }
  const list = parseTokenHarborAccountList(parsed.data.text);
  if (!list.ok) return { ok: false, error: list.error };
  const result = await createTokenHarborAccounts(user, list.items);
  if (!result.ok) return { ok: false, error: result.error };
  if (result.data.added > 0) revalidateAll();
  return { ok: true, data: result.data };
}

/** Изменить название и/или API-ключ аккаунта. Пустой ключ — не менять. */
export async function updateTokenHarborAccountAction(
  id: number,
  values: unknown,
): Promise<ActionResult<{ id: number; name: string; keyChanged: boolean }>> {
  const user = await currentUserOrNull();
  if (!user) return { ok: false, error: 'Требуется авторизация' };
  if (!user.isSuperuser) return { ok: false, error: 'Недостаточно прав' };
  const parsedId = idValue().safeParse(id);
  if (!parsedId.success) return { ok: false, error: 'Некорректный id' };
  const parsed = tokenHarborUpdateSchema.safeParse(values);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Некорректные данные' };
  }
  const result = await updateTokenHarborAccount(user, parsedId.data, parsed.data);
  if (!result.ok) return { ok: false, error: result.error };
  revalidateAll();
  return { ok: true, data: result.data };
}

/**
 * Копирование ключа: расшифровка и отметка использования одним действием.
 * Доступно всегда; повторное копирование окно 7 суток + 1 час не сбрасывает.
 * `project` — для какого проекта активируем (пустая строка очищает проект).
 */
export async function copyTokenHarborKeyAction(
  id: number,
  project?: string,
): Promise<
  ActionResult<{
    apiKey: string;
    usedAt: string;
    availableAt: string;
    windowStartedAt: string;
    windowEndsAt: string;
    project: string | null;
    windowStarted: boolean;
  }>
> {
  const user = await currentUserOrNull();
  if (!user) return { ok: false, error: 'Требуется авторизация' };
  if (!user.isSuperuser) return { ok: false, error: 'Недостаточно прав' };
  const parsedId = idValue().safeParse(id);
  if (!parsedId.success) return { ok: false, error: 'Некорректный id' };

  let projectValue: string | undefined;
  if (project !== undefined) {
    const parsedProject = tokenHarborProjectSchema.safeParse(project);
    if (!parsedProject.success) {
      return { ok: false, error: parsedProject.error.issues[0]?.message ?? 'Некорректный проект' };
    }
    projectValue = parsedProject.data;
  }

  const result = await copyTokenHarborKey(user, parsedId.data, new Date(), projectValue);
  if (!result.ok) return { ok: false, error: result.error };
  revalidateAll();
  return { ok: true, data: result.data };
}

/** «Освободить»: снять занятость с ключа досрочно, окно не сбрасывая. */
export async function releaseTokenHarborAccountAction(
  id: number,
): Promise<ActionResult<{ releasedAt: string }>> {
  const user = await currentUserOrNull();
  if (!user) return { ok: false, error: 'Требуется авторизация' };
  if (!user.isSuperuser) return { ok: false, error: 'Недостаточно прав' };
  const parsedId = idValue().safeParse(id);
  if (!parsedId.success) return { ok: false, error: 'Некорректный id' };
  const result = await releaseTokenHarborAccount(user, parsedId.data);
  if (!result.ok) return { ok: false, error: result.error };
  revalidateAll();
  return { ok: true, data: result.data };
}

/** Разовая принудительная проверка остатка (кнопка «Проверить»). */
export async function checkTokenHarborAllowanceAction(
  id: number,
): Promise<
  ActionResult<{
    usedPct: number | null;
    exhausted: boolean | null;
    resetAt: string | null;
    plan: string | null;
    checkedAt: string;
    error: string | null;
    invalid: boolean;
  }>
> {
  const user = await currentUserOrNull();
  if (!user) return { ok: false, error: 'Требуется авторизация' };
  if (!user.isSuperuser) return { ok: false, error: 'Недостаточно прав' };
  const parsedId = idValue().safeParse(id);
  if (!parsedId.success) return { ok: false, error: 'Некорректный id' };
  const result = await checkTokenHarborAllowanceForOwner(user, parsedId.data);
  if (!result.ok) return { ok: false, error: result.error };
  revalidateAll();
  return { ok: true, data: result.data };
}

/** Сохранить общий пароль всех аккаунтов (шифруется в сервисе). */
export async function saveTokenHarborPasswordAction(
  values: unknown,
): Promise<ActionResult<{ updatedAt: string }>> {
  const user = await currentUserOrNull();
  if (!user) return { ok: false, error: 'Требуется авторизация' };
  if (!user.isSuperuser) return { ok: false, error: 'Недостаточно прав' };
  const parsed = tokenHarborPasswordSchema.safeParse(values);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Некорректные данные' };
  }
  const result = await setTokenHarborPassword(user, parsed.data.password);
  if (!result.ok) return { ok: false, error: result.error };
  revalidateAll();
  return { ok: true, data: result.data };
}

/** Отдать общий пароль для кнопки «Скопировать пароль». */
export async function copyTokenHarborPasswordAction(): Promise<
  ActionResult<{ password: string }>
> {
  const user = await currentUserOrNull();
  if (!user) return { ok: false, error: 'Требуется авторизация' };
  if (!user.isSuperuser) return { ok: false, error: 'Недостаточно прав' };
  const result = await getTokenHarborPassword(user);
  if (!result.ok) return { ok: false, error: result.error };
  return { ok: true, data: result.data };
}
