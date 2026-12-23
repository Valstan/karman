'use server';

import { revalidatePath } from 'next/cache';
import { currentUserOrNull, type ActionResult } from './_internal';
import { idValue } from '@/lib/validation/common';
import { tokenHarborCreateSchema } from '@/lib/validation/tokenharbor';
import { isUniqueViolation } from '@/lib/db/pg-error';
import type { TokenHarborState } from '@/lib/db/schema';
import {
  TokenHarborDuplicateError,
  checkAllTokenHarborAccounts,
  checkTokenHarborAccount,
  createTokenHarborAccount,
  deleteTokenHarborAccount,
  type TokenHarborRefreshSummary,
} from '@/lib/services/tokenharbor';

/**
 * Server Actions пула TokenHarbor (заказ владельца 22.12.2026).
 *
 * Все действия — ТОЛЬКО для суперпользователя: в разделе лежат API-ключи
 * (шифротекстом), и действие вызывается POST'ом в обход гейта страницы, поэтому
 * проверка прав стоит здесь тоже. Ключ в ответах действий не возвращается.
 */

export async function createTokenHarborAccountAction(
  values: unknown,
): Promise<ActionResult<{ id: number }>> {
  const user = await currentUserOrNull();
  if (!user) return { ok: false, error: 'Требуется авторизация' };
  if (!user.isSuperuser) return { ok: false, error: 'Раздел доступен только владельцу' };
  const parsed = tokenHarborCreateSchema.safeParse(values);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Некорректные данные' };
  }
  try {
    const id = await createTokenHarborAccount(user, parsed.data);
    revalidatePath('/tokenharbor');
    return { ok: true, data: { id } };
  } catch (e) {
    if (e instanceof TokenHarborDuplicateError) {
      return { ok: false, error: e.message };
    }
    if (isUniqueViolation(e)) {
      return { ok: false, error: 'Аккаунт TokenHarbor с такой почтой уже есть' };
    }
    throw e;
  }
}

export async function deleteTokenHarborAccountAction(id: number): Promise<ActionResult> {
  const user = await currentUserOrNull();
  if (!user) return { ok: false, error: 'Требуется авторизация' };
  if (!user.isSuperuser) return { ok: false, error: 'Раздел доступен только владельцу' };
  const parsedId = idValue().safeParse(id);
  if (!parsedId.success) return { ok: false, error: 'Некорректный id' };
  const deleted = await deleteTokenHarborAccount(user, parsedId.data);
  if (!deleted) return { ok: false, error: 'Аккаунт не найден' };
  revalidatePath('/tokenharbor');
  return { ok: true };
}

export async function checkTokenHarborAccountAction(
  id: number,
): Promise<
  ActionResult<{ ok: boolean; state: TokenHarborState; error: string | null }>
> {
  const user = await currentUserOrNull();
  if (!user) return { ok: false, error: 'Требуется авторизация' };
  if (!user.isSuperuser) return { ok: false, error: 'Раздел доступен только владельцу' };
  const parsedId = idValue().safeParse(id);
  if (!parsedId.success) return { ok: false, error: 'Некорректный id' };
  const result = await checkTokenHarborAccount(user, parsedId.data);
  if (!result) return { ok: false, error: 'Аккаунт не найден' };
  revalidatePath('/tokenharbor');
  return {
    ok: true,
    data: { ok: result.ok, state: result.state, error: result.error },
  };
}

export async function checkAllTokenHarborAccountsAction(): Promise<
  ActionResult<TokenHarborRefreshSummary>
> {
  const user = await currentUserOrNull();
  if (!user) return { ok: false, error: 'Требуется авторизация' };
  if (!user.isSuperuser) return { ok: false, error: 'Раздел доступен только владельцу' };
  const summary = await checkAllTokenHarborAccounts(user);
  revalidatePath('/tokenharbor');
  return { ok: true, data: summary };
}
