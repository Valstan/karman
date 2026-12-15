import { z } from 'zod';
import { isCalendarDate } from '@/lib/calendar';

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
 * Денежное значение остаётся СТРОГОЙ (конвенция numeric → string).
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

/**
 * Дата в формате YYYY-MM-DD (строкой, без таймзонных конверсий).
 *
 * Проверяется не только ФОРМА, но и СУЩЕСТВОВАНИЕ дня: `2026-02-31` — дата,
 * которой в календаре нет, а колонка `date` такую строку не принимает (Postgres
 * отвечает «date/time field value out of range» — то есть 500 и текст на
 * английском вместо внятного «Неверная дата»).
 *
 * Канон проверки — `isCalendarDate` (`lib/calendar.ts`), один на весь проект.
 */
export const dateString = z.string().refine(isCalendarDate, 'Неверная дата');

/**
 * Слова «да» — ОДНО место на весь проект.
 *
 * Таблица истинности флага из формы: `true`, `'true'`, `'on'`, `'1'`, `'yes'` (в
 * любом регистре, с пробелами вокруг) — истина; всё остальное — ложь.
 */
const TRUE_WORDS = ['true', 'on', '1', 'yes'];

/** Разбор значения флага из формы — по таблице выше. */
function formBooleanValue(value: boolean | string | undefined): boolean {
  return typeof value === 'string'
    ? TRUE_WORDS.includes(value.trim().toLowerCase())
    : Boolean(value);
}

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
 * Истина — `true`, `'true'`, `'on'`, `'1'`, `'yes'` (в любом регистре, с пробелами
 * вокруг). Остальное — ложь: пустая строка, `'false'`, `'0'`, `'off'`, `'no'`.
 * Отсутствующий ключ — тоже ложь (см. `.optional()` ниже).
 *
 * `.optional()` обязателен: union, включающий `undefined`, не делает КЛЮЧ
 * необязательным — Zod продолжает требовать его наличия в объекте.
 *
 * Для схем ПРАВКИ есть вторая форма — `optionalFormBoolean`: та же таблица
 * истинности, но «не передали» остаётся «не передали».
 */
export const formBoolean = z
  .union([z.boolean(), z.string()])
  .optional()
  .transform(formBooleanValue);

/**
 * Тот же флаг из формы, но «не передали» ОСТАЁТСЯ «не передали».
 *
 * ## Зачем вторая форма
 *
 * `formBoolean` намеренно отдаёт `false` на отсутствующем ключе: в схеме
 * СОЗДАНИЯ «не прислал» значит «не выбрано», и флаг должен иметь значение.
 * Для схемы ПРАВКИ это не годится: там «не прислал» значит «не трогай», а
 * присылка `false` значит «СНЯТЬ флаг».
 *
 * ## Почему не `.optional()` поверх `formBoolean`
 *
 * В Zod v4 `ZodOptional` НЕ снимает умолчание внутреннего типа: и
 * `z.string().default('D').optional()`, и `.partial()` на объекте с
 * `.default()` отдают отсутствующий ключ ГОТОВЫМ значением (замерено на zod
 * 4.6.7). Поэтому `.optional()` стоит ПОСЛЕ разбора: тогда отсутствующий ключ
 * остаётся отсутствующим, а пришедшее значение разбирается той же таблицей
 * истинности.
 *
 * Одна таблица истинности на оба варианта — различается только форма, а не
 * правило.
 */
export const optionalFormBoolean = z
  .union([z.boolean(), z.string()])
  .transform(formBooleanValue)
  .optional();

// См. примечание у `optionalMoney`: `.optional()` делает ключ опускаемым (Zod v4),
// финальный `.transform(v ?? null)` держит контракт absent/пусто → null.
export const optionalDateString = z
  .union([z.string(), z.null(), z.undefined()])
  .transform((v) => (v === null || v === undefined || v === '' ? null : v))
  .refine((v) => v === null || isCalendarDate(v), 'Неверная дата')
  .optional()
  .transform((v) => v ?? null);
