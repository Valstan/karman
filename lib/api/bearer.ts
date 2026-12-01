import { timingSafeEqual } from 'node:crypto';

/**
 * Bearer-токен машинных каналов — ОДНО место для разбора и сверки.
 *
 * ## Что было дублем
 *
 * Одно и то же правило — «достать токен из `Authorization` и сравнить его с
 * секретом за постоянное время» — было написано в ТРЁХ модулях своими копиями:
 *
 *  - `lib/prompts/auth.ts` → `checkPromptsBearer` (канал Мозга);
 *  - `lib/hotline/auth.ts` → `checkHotlineBearer` (relay Телефона);
 *  - `lib/prompts/section-auth.ts` → `secretsEqual` (токен раздела библиотеки).
 *
 * Три места — значит правка контракта разъезжается молча: правили один, а на
 * бою остались два старых, и отказ приходил туда, где его не ждали.
 *
 * ## Контракт (перенесён как есть — поведение всех трёх копий было ровно таким)
 *
 * - схема `Bearer` — ровно так, с одним пробелом, регистр важен;
 * - токен берётся как есть, без обрезки: `Bearer a b` даст токен `a b`
 *   (такой токен не совпадёт ни с одним секретом — это отказ, а не обход);
 * - пустой токен — как отсутствующий (null);
 * - сравнение — за постоянное время; разная длина — сразу false.
 *
 * ## Отдельно от `lib/api/request.ts`
 *
 * У `/api/secrets*` разбор Bearer МЯГЧЕ: схема нечувствительна к регистру, между
 * схемой и токеном любое число пробельных символов. Это ДРУГОЙ контракт, и он
 * зафиксирован там намеренно (см. `lib/api/request.ts` и его тест) — поэтому
 *vault-каналы остались на своём разборе, а этот модуль обслуживает три
 * канала с общим строгим контрактом.
 */

const BEARER_PREFIX = 'Bearer ';

/**
 * Токен из заголовка `Authorization`; null — заголовка нет, схема не та или
 * токен пустой.
 */
export function bearerValue(authHeader: string | null | undefined): string | null {
  if (!authHeader || !authHeader.startsWith(BEARER_PREFIX)) {
    return null;
  }
  const value = authHeader.slice(BEARER_PREFIX.length);
  return value.length > 0 ? value : null;
}

/** Сравнение двух строк за постоянное время; разная длина — сразу false. */
export function secretsEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}
