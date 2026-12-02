'use server';

import {
  cancelTokenFlow,
  claimToken,
  startNextTokenFlow,
  type ClaimResult,
  type NextTokenFlow,
} from '@/lib/services/account-tokens';
import { currentUserOrNull, revalidateAll, type ActionResult } from './_internal';
import { idValue } from '@/lib/validation/common';

/**
 * Токены аккаунтов MiniMax — действия владельца (заказ владельца 14.11).
 *
 * Сценарий владельца: заходит в раздел, жмёт «Следующий», открывает ссылку
 * MiniMax, входит и подтверждает; страница сама дожидается обмена кода и кладёт пару
 * токенов в базу. Аккаунты с уже добытым токеном пропускаются; когда токены есть у
 * всех — процесс останавливается и говорит об этом.
 *
 * Раздел только владельца (там токены агента): проверка — и в действиях, и на
 * странице; отказ — 404, как у раздела секретов.
 */

/**
 * «Следующий» — завести device-flow для аккаунта БЕЗ токена.
 *
 * `accountId` — начать для КОНКРЕТНОГО аккаунта: кнопка «Получить токен» в строке
 * и немедленная добыча сразу после добавления аккаунта (заказ владельца 15.11:
 * «пусть сразу же при добавлении этого аккаунта в карман сразу же получается токен»).
 */
export async function nextTokenFlowAction(accountId?: number): Promise<ActionResult<NextTokenFlow>> {
  const user = await currentUserOrNull();
  if (!user) return { ok: false, error: 'Требуется авторизация' };
  if (!user.isSuperuser) return { ok: false, error: 'Раздел доступен только владельцу' };
  let account: number | undefined;
  if (accountId !== undefined) {
    const parsedId = idValue().safeParse(accountId);
    if (!parsedId.success) return { ok: false, error: 'Некорректный id' };
    account = parsedId.data;
  }
  const started = await startNextTokenFlow(user, new Date(), account);
  if (!started.ok) {
    if (started.error === 'complete') {
      return { ok: false, error: 'Все токены получены — процесс завершён' };
    }
    return { ok: false, error: started.message ?? 'MiniMax не ответил' };
  }
  revalidateAll();
  return { ok: true, data: started.flow };
}

/**
 * Забрать токен: обменять подтверждённый код на пару и положить её в базу.
 *
 * Пока владелец не подтвердил — MiniMax отдаёт `authorization_pending`; это не
 * ошибка, а «жди», поэтому страница опрашивает действие раз в интервал.
 */
export async function claimTokenAction(flowId: number): Promise<ActionResult<ClaimResult>> {
  const user = await currentUserOrNull();
  if (!user) return { ok: false, error: 'Требуется авторизация' };
  if (!user.isSuperuser) return { ok: false, error: 'Раздел доступен только владельцу' };
  const parsedId = idValue().safeParse(flowId);
  if (!parsedId.success) return { ok: false, error: 'Некорректный id' };
  const claimed = await claimToken(user, parsedId.data);
  if (claimed.ok) revalidateAll();
  return { ok: true, data: claimed };
}

/** Отменить открытый flow (владелец передумал или код выдохся). */
export async function cancelTokenFlowAction(flowId: number): Promise<ActionResult> {
  const user = await currentUserOrNull();
  if (!user) return { ok: false, error: 'Требуется авторизация' };
  if (!user.isSuperuser) return { ok: false, error: 'Раздел доступен только владельцу' };
  const parsedId = idValue().safeParse(flowId);
  if (!parsedId.success) return { ok: false, error: 'Некорректный id' };
  await cancelTokenFlow(user, parsedId.data);
  revalidateAll();
  return { ok: true };
}
