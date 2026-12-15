/**
 * Календарные значения из клиента: **существует ли такая дата и такое время?**
 *
 * ## Что было не так
 *
 * Проверка формы (`^\d{4}-\d{2}-\d{2}$`) отвечает на вопрос «похоже на дату?»,
 * а не на вопрос «такая дата есть в календаре?». Разница видна на «2026-02-31»:
 * форма сходится, а даты такой нет.
 *
 * Что из этого следует — измерено на живом Postgres и на JS:
 *
 * - **Колонка `date` такой строки не принимает.** Postgres отвечает
 *   «date/time field value out of range: "2026-02-31"» — то есть ошибка прилетает
 *   ИЗ БАЗЫ, уже после того, как запрос собран. Для Server Action это 500 и
 *   сообщение на английском вместо внятного «Неверная дата».
 * - **JS `Date.UTC` такую дату молча «чинит».** `Date.UTC(2026, 1, 31)` — это
 *   2026-03-03. То есть в движке расписаний напоминание, поставленное на
 *   «31 февраля», тихо срабатывает 3 марта — молча и неверно.
 *
 * ## Почему правило одно
 *
 * Проверка «день настоящий» в проекте УЖЕ была — в `lib/services/day-window.ts`
 * (`assertDay`, круговой переход `Date.UTC` туда-обратно). Но она жила только
 * там, где параметр «сегодня» приходит от приложения, и до клиентских полей
 * не доходила. Теперь правило объявлено здесь и берётся всеми, кто спрашивает.
 *
 * Границы взяты у Postgres, а не у JS: год 0 Postgres не принимает
 * («0000-01-01» → out of range), год 1 — принимает. В JS `Date.UTC` годы 0..99
 * трактует как 1900..1999, поэтому год проверяется сравнением, а не переносом.
 */

/** Год, который принимает Postgres в колонке `date` (год 0 — не принимает). */
const MIN_YEAR = 1;
const MAX_YEAR = 9999;

/**
 * Настоящая календарная дата? Строгая форма `YYYY-MM-DD` И существование дня.
 *
 * Год 0 не бывает (Postgres его не принимает), 29 февраля бывает только в
 * високосный год — обе границы взяты у базы, чтобы валидация и база говорили
 * одно и то же слово.
 */
export function isCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < MIN_YEAR || year > MAX_YEAR) return false;
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > 31) return false;
  // Круговой переход: дата, которой нет, «переезжает» на другой день
  // (2026-02-31 → 2026-03-03). Возврат по всем трём полям и ловит такой
  // переезд. setUTCFullYear, а не Date.UTC: тому годы 0..99 достаются как
  // 1900..1999, и год 1 «переехал» бы в 1901.
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/**
 * Настоящее время суток? Строгая форма `HH:MM` И диапазон 00:00–23:59.
 *
 * Та же причина, что у даты: «99:99» проходит проверку формы, а времени
 * такого нет. В движке расписаний `Date.UTC` такой час молча переносит момент
 * на следующие сутки, а `toMinutes` считает 6039 минут — тихая неправда.
 */
export function isClockTime(value: string): boolean {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) return false;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours <= 23 && minutes <= 59;
}

/**
 * Настоящий московский момент? Форма `YYYY-MM-DDTHH:MM`, и обе части
 * настоящие: дата есть в календаре, время — в сутках.
 */
export function isCalendarDateTime(value: string): boolean {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/.exec(value);
  if (!match) return false;
  const date = match[1];
  const time = match[2];
  if (date === undefined || time === undefined) return false;
  return isCalendarDate(date) && isClockTime(time);
}
