'use client';

import { dailyResetAfter } from '@/lib/accounts/rotation';
import { formatMoscowShortInstant } from '@/lib/moscow';

/**
 * Обратный отсчёт до освобождения аккаунта (заказ владельца 04.11: «сколько
 * времени осталось, чтобы примерно понимать, нужно ли создавать ещё аккаунты,
 * или просто надо маленько подождать»).
 *
 * Часы тикает вызывающий (одни на раздел), поэтому счётчик в строках не
 * расходится между собой на минуту.
 */
export function MinimaxCountdown({
  availableAt,
  remainingMs,
  now,
  className,
}: {
  /** Когда аккаунт снова свободен (ISO) или null — если не активировался. */
  availableAt: string | null;
  /** Серверное значение остатка (на момент рендера сервером). */
  remainingMs: number;
  /** Клиентские часы; null — показываем серверное значение. */
  now: number | null;
  className?: string;
}) {
  if (!availableAt) return null;
  const left = now === null ? remainingMs : Math.max(0, new Date(availableAt).getTime() - now);
  return (
    <span className={className}>
      {left <= 0 ? 'свободен' : `свободен через ${formatRemaining(left)}`}
    </span>
  );
}

/** «23 ч 12 мин» — остаток окна простоя. */
export function formatRemaining(ms: number): string {
  const totalMinutes = Math.max(0, Math.ceil(ms / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes} мин`;
  return `${hours} ч ${minutes} мин`;
}

/**
 * «06.11 14:20» — момент освобождения по московскому времени (заказ владельца
 * 05.11: «когда он освободится, дата, сколько, через сколько часов и минут»).
 *
 * Время московское: владелец думает о днях в своих часах, а не в UTC. Печать —
 * канон проекта (`formatMoscowShortInstant` в `lib/moscow.ts`); своя копия
 * правила жила здесь и падала на мусорной метке времени вместо «—»
 * (промт КАРМАНА #1037).
 */
export function formatAvailableAt(iso: string): string {
  return formatMoscowShortInstant(iso);
}

/**
 * Момент освобождения после ТЕКУЩЕЙ активации: до ночного сброса MiniMax.
 * Нужен плавающему окну, где активация происходит на глазах.
 */
export function availableAtFromNow(at: number): string {
  return dailyResetAfter(new Date(at)).toISOString();
}

/**
 * Сколько осталось до освобождения (мс) — плавающему окну для обратного отсчёта.
 */
export function remainingUntilFree(at: number): number {
  return Math.max(0, dailyResetAfter(new Date(at)).getTime() - at);
}
