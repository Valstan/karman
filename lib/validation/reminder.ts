import { z } from 'zod';
import { isCalendarDateTime, isClockTime } from '@/lib/calendar';
import { optionalDateString, dateString, idValue, formBoolean } from './common';

/**
 * Валидация напоминаний. `at` — московский момент 'YYYY-MM-DDTHH:MM' (datetime-local):
 * для разового — когда сработает; для повтора — якорь серии (дата старта + время).
 * Для режима `repeat:'dates'` (произвольные даты) `at` не нужен — расписание задаётся
 * списком `dates` + единым временем `datesTime`.
 */

/**
 * Момент — настоящий: дата есть в календаре, время — в сутках.
 *
 * Проверки ФОРМЫ не хватало: «2026-02-31T10:00» проходил и уезжал на другой
 * день (`Date.UTC` переносит «31 февраля» на 3 марта). Канон — `lib/calendar.ts`.
 */
const localDateTime = z.string().refine(isCalendarDateTime, 'Укажите дату и время');

/** Время суток — настоящее: 00:00–23:59. Канон — `lib/calendar.ts`. */
const localTime = z.string().refine(isClockTime, 'Время в формате ЧЧ:ММ');

/**
 * Поля напоминания — ОДИН список, ДВЕ схемы (создание и правка).
 *
 * ## Почему в списке НЕТ умолчаний
 *
 * Умолчание — не свойство поля, а решение конкретной схемы:
 *
 * - **создание**: «новое напоминание начинается с этого» — умолчание уместно;
 * - **правка**: «не передали» ≠ «стёрли» — умолчание ЗАТИРАЕТ.
 *
 * Пока список был один и умолчания стояли в нём, схема правки их наследовала.
 * В Zod v4 `.partial()` умолчаний НЕ снимает, а отсутствующий ключ приходит
 * ГОТОВЫМ значением: правка без тела приходила как `body → ''`, без приоритета —
 * как `priority → 'normal'`, без режима повтора — как `repeat → 'none'`.
 *
 * ## Что было сломано (промт КАРМАНА #1140)
 *
 * `updateReminder` писал эти поля безусловно, поэтому ПРАВКА НАПОМИНАНИЯ без
 * изменений стирала его наполовину: тело — в пустоту, приоритет — в «обычный»,
 * а ЕЖЕНЕДЕЛЬНОЕ напоминание превращалось в РАЗОВОЕ (режим повтора, дни недели
 * и даты доезжали пустыми). Человек видел «сохранено» — а половина напоминания
 * исчезала молча.
 *
 * Теперь умолчания объявлены ТОЛЬКО в схеме создания, а в схеме правки
 * отсутствующий ключ значит «не передали» — сервис такое поле не трогает.
 *
 * ## Флаги доставки — исключение, и оно не случайное
 *
 * `silent`, `businessDaysOnly` и `quietEnabled` в схеме ПРАВКИ сохраняют
 * умолчание: их поведение закреплено гейтом `lib/validation/form-boolean.test.ts`
 * («правка напоминания без флагов не трогает их»). Менять закреплённое гейтом
 * поведение — решение владельца (как `documentUpdateSchema`); здесь оно
 * оставлено как есть, а расхождение записано в `docs/PENDING_FOLLOWUPS.md`.
 */
const reminderFields = {
  title: z.string().trim().min(1, 'Введите заголовок').max(200),
  body: z.string().trim().max(2000).optional(),
  // Опционально: для repeat:'dates' момент задаётся списком дат (см. superRefine).
  at: localDateTime.optional(),
  priority: z.enum(['normal', 'high']),
  // Флаги доставки — общим правилом `formBoolean`: под `z.coerce.boolean()`
  // строка 'false' превратилась бы в `true` — то есть «со звуком» стал бы
  // «без звука», а «по любому дню» — «только по будням».
  silent: formBoolean,
  // Расписание:
  repeat: z.enum(['none', 'daily', 'weekly', 'monthly', 'yearly', 'dates']),
  interval: z.coerce.number().int().min(1).max(366),
  weekdays: z.array(z.coerce.number().int().min(0).max(6)).optional(),
  monthday: z.coerce.number().int().min(1).max(31).optional(),
  // Произвольные даты (repeat:'dates'): набор дат + единое время для всех.
  dates: z.array(dateString).optional(),
  datesTime: localTime.optional(),
  endType: z.enum(['never', 'afterN', 'until']),
  endN: z.coerce.number().int().min(1).max(1000).optional(),
  // Форма опускает ключ при endType≠'until' — `optionalDateString` теперь сам
  // опускаемый (корневой фикс в common.ts под Zod v4), отдельный .optional() не нужен.
  endUntil: optionalDateString,
  // Доставка (тихие часы / рабочие дни) — применяются движком к повторам:
  businessDaysOnly: formBoolean,
  quietEnabled: formBoolean,
  quietFrom: localTime.optional(),
  quietTo: localTime.optional(),
  quietDefer: localTime.optional(),
};

/**
 * Поле для схемы ПРАВКИ: «не передали» (ключ отсутствует), а не «стёрли».
 *
 * `.optional()` здесь означает ровно одно: ключ может не прийти, и тогда
 * сервис это поле НЕ трогает. Умолчаний в списке полей нет — они объявлены
 * в схеме создания.
 */
function forUpdate<T extends z.ZodType>(schema: T): z.ZodOptional<T> {
  return schema.optional();
}

/** repeat:'dates' требует ≥1 даты; остальные режимы требуют `at`. */
function refineReminder(
  v: { repeat: string; at?: string; dates: string[] },
  ctx: z.RefinementCtx,
): void {
  if (v.repeat === 'dates') {
    if (v.dates.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['dates'], message: 'Добавьте хотя бы одну дату' });
    }
  } else if (!v.at) {
    ctx.addIssue({ code: 'custom', path: ['at'], message: 'Укажите дату и время' });
  }
}

/**
 * СОЗДАНИЕ: умолчания — «новое напоминание начинается с этого».
 *
 * Умолчания объявлены здесь, а не в списке полей: умолчание — решение этой
 * схемы, и в схеме ПРАВКИ его быть не должно (см. `reminderFields`).
 */
export const reminderCreateSchema = z
  .object({
    ...reminderFields,
    body: reminderFields.body.default(''),
    priority: reminderFields.priority.default('normal'),
    silent: reminderFields.silent.default(false),
    repeat: reminderFields.repeat.default('none'),
    interval: reminderFields.interval.default(1),
    weekdays: reminderFields.weekdays.default([]),
    dates: reminderFields.dates.default([]),
    endType: reminderFields.endType.default('never'),
    businessDaysOnly: reminderFields.businessDaysOnly.default(false),
    quietEnabled: reminderFields.quietEnabled.default(false),
  })
  .superRefine(refineReminder);

/**
 * ПРАВКА: умолчаний нет — «не передали» ≠ «стёрли».
 *
 * Отличие от создания — в требовании момента. Там режим приходит всегда (у него
 * есть умолчание «разово»), и без момента напоминание не собрать. Здесь
 * отсутствие режима означает «режим не меняю» (режим остаётся прежним), и
 * момент требуется только когда режим ПЕРЕДАН.
 */
function refineReminderUpdate(
  v: { repeat?: string; at?: string; dates?: string[] },
  ctx: z.RefinementCtx,
): void {
  if (v.repeat === 'dates') {
    if (!v.dates || v.dates.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['dates'], message: 'Добавьте хотя бы одну дату' });
    }
    return;
  }
  if (v.repeat !== undefined && !v.at) {
    ctx.addIssue({ code: 'custom', path: ['at'], message: 'Укажите дату и время' });
  }
}

/**
 * Статус, который кнопка «пауза» может поставить.
 *
 * Домен статусов шире (`active | paused | done | archived`, `lib/reminders/types.ts`),
 * но поставить из интерфейса можно только два: «работает» и «на паузе».
 * Клиент шлёт значение само, а запись идёт в `reminder.status` как есть, поэтому
 * без этой проверки в базу попадала бы строка вне домена — и подпись в таблице
 * потом читалась бы как «undefined».
 */
export const reminderToggleStatusSchema = z.enum(['active', 'paused']);

export const reminderUpdateSchema = z
  .object({
    // Заголовок — обязателен, как и прежде: правка без названия — это «забыли»,
    // а не «не меняю название». Остальные поля — «не передали» = «не трогаем».
    title: reminderFields.title,
    body: forUpdate(reminderFields.body),
    at: forUpdate(reminderFields.at),
    priority: forUpdate(reminderFields.priority),
    // Флаги доставки сохраняют умолчание — см. примечание к `reminderFields`.
    silent: reminderFields.silent.default(false),
    repeat: forUpdate(reminderFields.repeat),
    interval: forUpdate(reminderFields.interval),
    weekdays: forUpdate(reminderFields.weekdays),
    monthday: forUpdate(reminderFields.monthday),
    dates: forUpdate(reminderFields.dates),
    datesTime: forUpdate(reminderFields.datesTime),
    endType: forUpdate(reminderFields.endType),
    endN: forUpdate(reminderFields.endN),
    endUntil: forUpdate(reminderFields.endUntil),
    businessDaysOnly: reminderFields.businessDaysOnly.default(false),
    quietEnabled: reminderFields.quietEnabled.default(false),
    quietFrom: forUpdate(reminderFields.quietFrom),
    quietTo: forUpdate(reminderFields.quietTo),
    quietDefer: forUpdate(reminderFields.quietDefer),
    id: idValue(),
  })
  .superRefine(refineReminderUpdate);

export type ReminderCreateInput = z.infer<typeof reminderCreateSchema>;
export type ReminderUpdateInput = z.infer<typeof reminderUpdateSchema>;
