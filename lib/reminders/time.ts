/**
 * Конвертация времени для напоминаний. Wall-clock в спеке расписания — московский
 * (Europe/Moscow, фиксированный UTC+3 с 2014 г., без DST); храним и сравниваем —
 * UTC-инстанты. Чистые функции (без server-only) — тестируются юнит-тестами.
 *
 * Формулы дат (`lib/dates.ts`) живут по своему контракту — строки `YYYY-MM-DD` без
 * таймзонных конверсий; московский календарь оттуда не берётся.
 *
 * Сами переводы московского времени живут в `lib/moscow.ts` (единственное место,
 * где определён UTC+3), а здесь они переэкспортированы: имя модуля изначально
 * было «время напоминаний», и переименовывать его — значит менять публичный
 * контракт десятка импортов без нужды.
 */

import { moscowLocalToUtcIso, utcToMoscowLocal } from '@/lib/moscow';

export { moscowLocalToUtcIso, utcToMoscowLocal };

/** ISO-инстант + N часов (для snooze «+1 час»). Чистая, тестируемая. */
export function addHoursIso(fromIso: string, hours: number): string {
  return new Date(new Date(fromIso).getTime() + hours * 3_600_000).toISOString();
}

/**
 * Следующий московский день в `hhmm` (МСК) как UTC-инстант (для snooze «завтра 09:00»).
 * Корректно переносит конец месяца/года через Date.UTC.
 */
export function moscowNextDayAtIso(fromIso: string, hhmm: string): string {
  const datePart = utcToMoscowLocal(fromIso).slice(0, 10);
  const y = Number(datePart.slice(0, 4));
  const m = Number(datePart.slice(5, 7));
  const d = Number(datePart.slice(8, 10));
  const next = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  return moscowLocalToUtcIso(`${next}T${hhmm}`);
}
