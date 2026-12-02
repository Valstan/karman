import { moscowToday } from '@/lib/moscow';

/**
 * Операции над датами-строками `YYYY-MM-DD` без таймзонных конверсий
 * (никаких new Date().toISOString() — чтобы не ловить off-by-one).
 *
 * Исключение одно — `todayStr()`: «сегодня» в проекте это МОСКОВСКИЕ сутки
 * (движок напоминаний, домен «Минимакса», забор суточного бонуса считают по
 * МСК), поэтому дата берётся из московского календаря (`lib/moscow.ts`), а не из
 * локальных часов машины. Локальные часы давали два разных «сегодня» в одном
 * приложении: в 00:00–03:00 МСК UTC-дата ещё вчерашняя, и страницы разделов
 * называли вчерашний день сегодняшним.
 */

function daysInMonth(year: number, monthIndex: number): number {
  // monthIndex: 0..11
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

export function addMonths(dateStr: string, months: number): string {
  const [y, m, d] = dateStr.split('-').map(Number) as [number, number, number];
  const total = (m - 1) + months;
  const year = y + Math.floor(total / 12);
  const monthIndex = ((total % 12) + 12) % 12;
  const day = Math.min(d, daysInMonth(year, monthIndex));
  const mm = String(monthIndex + 1).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${year}-${mm}-${dd}`;
}

/**
 * Сегодня по московским суткам (`YYYY-MM-DD`).
 *
 * Момент времени можно передать — иначе функцию нечем проверить: в CI часы
 * машины в UTC, и «сегодня» по локальным часам совпало бы с московским только
 * 21 час из суток.
 */
export function todayStr(now: Date = new Date()): string {
  return moscowToday(now);
}

function parseUtcMs(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d);
}

/** Целое число дней между двумя `YYYY-MM-DD` (toStr − fromStr), без таймзонных сдвигов. */
export function daysBetween(fromStr: string, toStr: string): number {
  return Math.round((parseUtcMs(toStr) - parseUtcMs(fromStr)) / 86_400_000);
}

/** Сколько дней осталось до `dateStr` от сегодня (отрицательное — дата в прошлом). */
export function daysUntil(dateStr: string, today: string = todayStr()): number {
  return daysBetween(today, dateStr);
}
