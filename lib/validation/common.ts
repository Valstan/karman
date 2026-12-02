import { z } from 'zod';

/**
 * Идентификатор строки — ПРАВИЛО ОДНО для всего проекта.
 *
 * ## Что было
 *
 * Правило «положительный целый id» было написано в проекте в сорока с лишним
 * местах: в десяти модулях `lib/validation/*` — как `z.coerce.number().int().positive()`,
 * в четырёх роутах — как `Number.isInteger(x) && x > 0`, и НЕ НАПИСАНО ВООБЩЕ
 * в Server Actions: там параметр объявлялся как `id: number`, а тип в TypeScript —
 * это обещание компилятору, а не проверка. Server Action зовут POST'ом по
 * собственному идентификатору из чужого браузера, поэтому нечисловой id доходил
 * до SQL-предиката и ронял запрос ошибкой Postgres вместо внятного отказа.
 *
 * ## Почему так
 *
 * - **Строго, а не `z.coerce`.** `z.coerce.number()` превращает `true` в 1,
 *   `['5']` в 5, а `null` в 0 — то есть из мусора делает id. Здесь принимается
 *   только число или его строковая запись; всё остальное — отказ.
 * - **Сообщение — одно.** Правило возвращает текст ошибки, а не «Invalid input»
 *   зода: его видит человек в интерфейсе.
 *
 * ## Где применяется
 *
 * Схемы форм (`lib/validation/*`), Server Actions (`lib/actions/*`) и роуты с
 * `[id]` в пути (`app/api/**`) — одно и то же правило, один модуль.
 */
export function idValue(message = 'Некорректный id') {
  return z.preprocess(
    (value) => (typeof value === 'string' && value.trim() !== '' ? Number(value.trim()) : value),
    z.number(message).int(message).positive(message),
  );
}

/**
 * Тело `{ id }` — для действий и форм, где id приходит объектом.
 *
 * Раньше это было `z.object({ id: z.coerce.number().int().positive() })` в
 * `lib/validation/family.ts` — второй экземпляр того же правила.
 */
export const idSchema = z.object({ id: idValue() });

/**
 * Денежное значение остаётся СТРОКОЙ (конвенция numeric → string).
 * Принимаем число или строку, нормализуем в `"123.45"`.
 */
export const money = z
  .union([z.number(), z.string()])
  .transform((v) => (typeof v === 'number' ? v.toString() : v.trim()))
  .refine((v) => /^\d+([.,]\d{1,2})?$/.test(v), 'Неверная сумма')
  .transform((v) => v.replace(',', '.'));

// `.optional()` — чтобы ключ объекта можно было ОПУСТИТЬ целиком. В Zod v4 (в отличие
// от v3) union-с-`z.undefined()` НЕ делает ключ опциональным: отсутствующий ключ даёт
// «expected nonoptional». Финальный `.transform(v ?? null)` возвращает absent → null,
// сохраняя контракт (пусто/отсутствие → null, выход остаётся `string | null`). G54/G70.
export const optionalMoney = z
  .union([z.number(), z.string(), z.null(), z.undefined()])
  .transform((v) => (v === null || v === undefined || v === '' ? null : typeof v === 'number' ? v.toString() : v.trim()))
  .refine((v) => v === null || /^\d+([.,]\d{1,2})?$/.test(v), 'Неверная сумма')
  .transform((v) => (v === null ? null : v.replace(',', '.')))
  .optional()
  .transform((v) => v ?? null);

/** Дата в формате YYYY-MM-DD (строкой, без таймзонных конверсий). */
export const dateString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Неверная дата');

// См. примечание у `optionalMoney`: `.optional()` делает ключ опускаемым (Zod v4),
// финальный `.transform(v ?? null)` держит контракт absent/пусто → null.
export const optionalDateString = z
  .union([z.string(), z.null(), z.undefined()])
  .transform((v) => (v === null || v === undefined || v === '' ? null : v))
  .refine((v) => v === null || /^\d{4}-\d{2}-\d{2}$/.test(v), 'Неверная дата')
  .optional()
  .transform((v) => v ?? null);
