/**
 * Московское время — единственный календарь проекта.
 *
 * ## Почему отдельный модуль
 *
 * Сутки «Минимакса», расписание напоминаний и забор суточного бонуса считаются по
 * московскому поясу (Europe/Moscow, фиксированный UTC+3 с 2014 г., без DST). Пока
 * эти правила жили в трёх местах — `lib/reminders/time.ts`, `lib/accounts/rotation.ts`
 * и по копии в каждом серверном компоненте — «сегодня» означало то московскую дату,
 * то UTC-дату, то локальную дату машины.
 *
 * Модуль чистый: без БД и без `server-only` — его импортируют и сервер, и клиент.
 *
 * ## Здесь же — печать московского времени
 *
 * Правило «как московский момент выглядит у человека» тоже одно: `ДД.ММ.ГГГГ ЧЧ:ММ`
 * для полной подписи и `ДД.ММ ЧЧ:ММ` для короткой. Оно было написано в проекте
 * ЧЕТЫРЬМЯ копиями — в модуле напоминаний (`lib/reminders/spec-display.ts`), в таблице
 * напоминаний (`components/app/reminders-table.tsx`), в «Текучке»
 * (`components/app/minimax-traffic.tsx`) и в обратном отсчёте
 * (`components/app/minimax-countdown.tsx`) — и копии уже разошлись в поведении: одна
 * на мусорной метке времени отдавала «—», а три остальные падали (см. ниже).
 *
 * Печать живёт здесь, а не в `lib/format.ts`: там — время в местных часах
 * браузера/сервера, здесь — по Москве. Смешивать их в одном модуле значило бы
 * потерять это различие.
 */

const MOSCOW_OFFSET_MINUTES = 3 * 60; // UTC+3, фиксировано

/**
 * Московский локальный момент 'YYYY-MM-DDTHH:MM' → ISO-строка UTC-инстанта.
 * Пример: '2026-06-20T09:00' → '2026-06-20T06:00:00.000Z'.
 */
export function moscowLocalToUtcIso(local: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local.trim());
  if (!match) {
    throw new Error(`Некорректный московский момент: ${local}`);
  }
  const y = Number(match[1]);
  const mo = Number(match[2]);
  const d = Number(match[3]);
  const h = Number(match[4]);
  const mi = Number(match[5]);
  const utcMs = Date.UTC(y, mo - 1, d, h, mi) - MOSCOW_OFFSET_MINUTES * 60_000;
  return new Date(utcMs).toISOString();
}

/** UTC-инстант (ISO/Date) → московский wall-clock 'YYYY-MM-DDTHH:MM'. */
export function utcToMoscowLocal(utc: string | Date): string {
  const ms = (typeof utc === 'string' ? new Date(utc) : utc).getTime() + MOSCOW_OFFSET_MINUTES * 60_000;
  return new Date(ms).toISOString().slice(0, 16);
}

/**
 * Московская дата 'YYYY-MM-DD' для момента времени.
 *
 * «Сегодня» в проекте — московские сутки. Между 00:00 и 03:00 МСК UTC-дата ещё
 * вчерашняя, поэтому считать «сегодня» через `toISOString()` — значит считать
 * не тот день (см. `lib/dates.ts` и серверные страницы разделов).
 */
export function moscowToday(now: Date = new Date()): string {
  return utcToMoscowLocal(now).slice(0, 10);
}

/**
 * Московский wall-clock 'YYYY-MM-DDTHH:MM' по метке времени; null — если метка
 * не разбирается (пусто или мусор).
 *
 * Строгость здесь — единственное, чего не было в копиях правила: `utcToMoscowLocal`
 * на мусоре бросает (`toISOString()` от NaN → RangeError), и три копии печати
 * падали на такой метке вместо того, чтобы сказать «—». Проверка разбираемости
 * стоит ПЕРЕД конверсией, а сама конверсия — та же, что везде (`utcToMoscowLocal`),
 * то есть смещение UTC+3 в проекте по-прежнему определено в одном месте.
 */
function moscowLocalOrNull(utc: string | Date | null | undefined): string | null {
  if (utc === null || utc === undefined || utc === '') return null;
  const ms = (typeof utc === 'string' ? new Date(utc) : utc).getTime();
  if (Number.isNaN(ms)) return null;
  return utcToMoscowLocal(new Date(ms));
}

/**
 * UTC-инстант → 'ДД.ММ.ГГГГ ЧЧ:ММ' по Москве.
 *
 * Канон печати московского времени (полная подпись). Копии правила были в
 * `lib/reminders/spec-display.ts` и `components/app/reminders-table.tsx` — теперь
 * обе берут эту.
 */
export function formatMoscowInstant(utc: string | Date | null | undefined): string {
  const local = moscowLocalOrNull(utc);
  if (local === null) return '—';
  return `${local.slice(8, 10)}.${local.slice(5, 7)}.${local.slice(0, 4)} ${local.slice(11, 16)}`;
}

/**
 * UTC-инстант → 'ДД.ММ ЧЧ:ММ' по Москве.
 *
 * Канон печати московского времени (короткая подпись). Копии правила были в
 * `components/app/minimax-traffic.tsx` и `components/app/minimax-countdown.tsx` —
 * теперь обе берут эту.
 */
export function formatMoscowShortInstant(utc: string | Date | null | undefined): string {
  const local = moscowLocalOrNull(utc);
  if (local === null) return '—';
  return `${local.slice(8, 10)}.${local.slice(5, 7)} ${local.slice(11, 16)}`;
}
