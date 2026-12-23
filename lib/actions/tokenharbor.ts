'use server';

import {
  parseTokenHarborAccountList,
  tokenHarborBatchSchema,
  tokenHarborCreateSchema,
} from '@/lib/validation/tokenharbor';
import { idValue } from '@/lib/validation/common';
import {
  copyTokenHarborKey,
  createTokenHarborAccount,
  createTokenHarborAccounts,
  releaseTokenHarborAccount,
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

/** Копирование ключа: расшифровка и отметка использования одним действием. */
export async function copyTokenHarborKeyAction(
  id: number,
): Promise<ActionResult<{ apiKey: string; usedAt: string; availableAt: string }>> {
  const user = await currentUserOrNull();
  if (!user) return { ok: false, error: 'Требуется авторизация' };
  if (!user.isSuperuser) return { ok: false, error: 'Недостаточно прав' };
  const parsedId = idValue().safeParse(id);
  if (!parsedId.success) return { ok: false, error: 'Некорректный id' };
  const result = await copyTokenHarborKey(user, parsedId.data);
  if (!result.ok) return { ok: false, error: result.error };
  revalidateAll();
  return { ok: true, data: result.data };
}

/** «Освободить»: снять лимит с ключа досрочно. */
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
