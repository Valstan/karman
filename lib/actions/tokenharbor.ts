'use server';

import { tokenHarborCreateSchema } from '@/lib/validation/tokenharbor';
import { idValue } from '@/lib/validation/common';
import {
  createTokenHarborAccount,
  getTokenHarborKey,
  markTokenHarborUsed,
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

export async function markTokenHarborUsedAction(
  id: number,
): Promise<ActionResult<{ usedAt: string; availableAt: string }>> {
  const user = await currentUserOrNull();
  if (!user) return { ok: false, error: 'Требуется авторизация' };
  if (!user.isSuperuser) return { ok: false, error: 'Недостаточно прав' };
  const parsedId = idValue().safeParse(id);
  if (!parsedId.success) return { ok: false, error: 'Некорректный id' };
  const result = await markTokenHarborUsed(user, parsedId.data);
  if (!result.ok) return { ok: false, error: result.error };
  revalidateAll();
  return { ok: true, data: result.data };
}

export async function getTokenHarborKeyAction(
  id: number,
): Promise<ActionResult<{ apiKey: string }>> {
  const user = await currentUserOrNull();
  if (!user) return { ok: false, error: 'Требуется авторизация' };
  if (!user.isSuperuser) return { ok: false, error: 'Недостаточно прав' };
  const parsedId = idValue().safeParse(id);
  if (!parsedId.success) return { ok: false, error: 'Некорректный id' };
  const result = await getTokenHarborKey(user, parsedId.data);
  if (!result.ok) return { ok: false, error: result.error };
  return { ok: true, data: result.data };
}
