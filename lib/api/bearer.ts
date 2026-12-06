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
 * ## И ЧЕТВЁРТАЯ копия (промт КАРМАНА #1390)
 *
 * Когда примитивы сводили в этот файл (PR #445), гейт искал **объявления
 * символов** — и копию, у которой своего объявления нет, он увидеть не мог.
 * Такая копия нашлась: `lib/telegram/config.ts` → `checkInternalBearer` разбирал
 * `Authorization` и сравнивал секрет САМ, своими строками, без `bearerValue` и
 * без `secretsEqual`. Четыре копии правила — и ни одной в гейте.
 *
 * Теперь правило «разобрать Bearer и сверить с секретом» — это `bearerMatches`
 * ниже, и гейт ловит копию по СЛЕДУ (см. `lib/security/one-source.test.ts`:
 * `timingSafeEqual` и литерал `'Bearer '` живут в одном модуле).
 *
 * ## Контракт (перенесён как есть — поведение всех копий было ровно таким)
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

/**
 * Всё правило целиком: «токен из заголовка `Authorization` совпадает с секретом».
 *
 * Разбор и сверка — по отдельности (`bearerValue`, `secretsEqual`), но СОБРАТЬ
 * их в одну проверку — тоже одно место: иначе вызывающий обязан повторить
 * тройку «разобрать → null? → отказ → свернуть», и одна из копий забудет
 * половину (как и вышло с `lib/telegram/config.ts`, см. шапку файла).
 *
 * Контракт — ровно как у трёх прежних копий, поведение не меняется:
 *
 * - схема `Bearer` — ровно так, с одним пробелом, регистр важен;
 * - токен берётся как есть, без обрезки: `Bearer a b` даст токен `a b`
 *   (такой токен не совпадёт ни с одним секретом — это отказ, а не обход);
 * - пустой токен — как отсутствующий (отказ);
 * - сравнение — за постоянное время; разная длина — сразу false.
 */
export function bearerMatches(
  authHeader: string | null | undefined,
  secret: string,
): boolean {
  const provided = bearerValue(authHeader);
  if (provided === null) {
    return false;
  }
  return secretsEqual(provided, secret);
}
