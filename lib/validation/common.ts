import { z } from 'zod';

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

/**
 * Флаг из формы — ЕДИН разбор на весь проект (промт КАРМАНА #539).
 *
 * **НЕ `z.coerce.boolean()`:** под ним обычный `Boolean(v)`, а он непустую строку
 * считает истиной — `'false'` и `'0'` дают `true`. То есть выбор «нельзя»,
 * приехавший строкой из `<select>`, из ручного вызова Server Action или из
 * будущего импорта, молча превратился бы в «можно».
 *
 * Здесь это не теория: единственный флаг наших форм — `canWrite`, то есть право
 * писать в комнату с чужими секретами. Пока поле рисуется галочкой, RHF отдаёт
 * настоящий boolean и всё сходится; но право доступа не должно зависеть от того,
 * чем нарисовано поле. Те же «галочки» есть и у обычных данных (`silent`,
 * `businessDaysOnly`, `quietEnabled`, `isActive` документа, `generateSchedule`,
 * `isSelf` в древе семьи) — и они разбирались по-разному: правило, о котором
 * здесь написано, жило в `secret.ts` и до остальных не дошло.
 *
 * Истина — `true`, `'true'`, `'on'`, `'1'`, `'yes'` (в любом регистре, с
 * пробелами вокруг). Остальное — ложь: пустая строка, `'false'`, `'0'`, `'off'`,
 * `'no'`. Отсутствующий ключ — тоже ложь (см. `.optional()` ниже).
 *
 * `.optional()` обязателен: union, включающий `undefined`, не делает КЛЮЧ
 * необязательным — Zod продолжает требовать его наличия в объекте.
 */
export const formBoolean = z
  .union([z.boolean(), z.string()])
  .optional()
  .transform((v) =>
    typeof v === 'string' ? ['true', 'on', '1', 'yes'].includes(v.trim().toLowerCase()) : Boolean(v),
  );

// См. примечание у `optionalMoney`: `.optional()` делает ключ опускаемым (Zod v4),
// финальный `.transform(v ?? null)` держит контракт absent/пусто → null.
export const optionalDateString = z
  .union([z.string(), z.null(), z.undefined()])
  .transform((v) => (v === null || v === undefined || v === '' ? null : v))
  .refine((v) => v === null || /^\d{4}-\d{2}-\d{2}$/.test(v), 'Неверная дата')
  .optional()
  .transform((v) => v ?? null);
