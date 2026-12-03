/**
 * Сборка напоминания — ОДНО место: и запрос, и спека.
 *
 * ## Что было
 *
 * Правило «из значений формы (или из разобранного запроса) собрать спеку
 * расписания» было написано в проекте ТРИЖДЫ:
 *
 *  - `lib/services/reminders.ts` → `buildSpec` — сервер, из разобранного zod-входа;
 *  - `lib/reminders/spec-display.ts` → `formValuesToSpec` — клиентское зеркало для
 *    предпросмотра «когда сработает»;
 *  - `components/app/reminder-form-dialog.tsx` → тело запроса в `onSubmit` — третья
 *    копия, и именно в ней подставлялись дефолты тихих часов.
 *
 * Три копии одного правила — и они разошлись молча. Человек в форме видел
 * предпросмотр, который считался по одной копии, а сохранялось напоминание,
 * посчитанное по другой. Расхождения были тихими (никакой ошибки, просто
 * «не то» время):
 *
 *  - **тихие часы:** форма подставляла дефолт 22:00→08:00→08:00 при сохранении,
 *    а зеркало — нет. Стоило очистить одно поле тихих часов, и предпросмотр
 *    показывал срабатывание в 22:00, а напоминание срабатывало в 08:00;
 *  - **пустая дата:** форма добавляет пустую строку даты («Добавить дату»), и
 *    зеркало строило спеку с пустой датой — движок расписания на такой дате
 *    бросал исключение, и предпросмотр гас целиком, хотя даты были и сервер их
 *    сохранил бы;
 *  - **хвосты другого режима:** переключил режим повтора, а `endType`/`monthday`
 *    остались в состоянии формы — предпросмотр обещал «5 раз» или «31-е число»,
 *    а сохранялось «бесконечно» и «по дню якоря».
 *
 * ## Теперь
 *
 * Правило одно — здесь:
 *
 *  - `reminderRequest(values)` — значения формы → ТЕЛО ЗАПРОСА (то, что уходит
 *    в Server Action и что сервер разберёт zod'ом);
 *  - `buildReminderSpec(source)` — тело запроса (или разобранный zod-ом вход) →
 *    `ScheduleSpec`, то есть расписание, которое сохраняется в базе.
 *
 * Сервер берёт спеку из разобранного запроса, клиент — из того же самого
 * запроса, который отправляет. Значит предпросмотр и сохранённое напоминание
 * считаются по одному правилу ПО ПОСТРОЕНИЮ, а не по совпадению двух
 * реализаций, которые завтра снова разъедутся.
 *
 * Модуль чистый: без `server-only`, без БД и без сети — его импортируют и
 * сервер, и клиент, и тесты.
 */

import type { QuietHours, ScheduleEnd, ScheduleSpec } from './types';

/** Время по умолчанию для режима «по датам», если человек не выбрал время. */
export const DEFAULT_DATES_TIME = '09:00';

/** Дефолт тихих часов при включённом чекбоксе: ночь 22:00–08:00 → перенос на 08:00. */
export const QUIET_HOURS_DEFAULT = { from: '22:00', to: '08:00', deferTo: '08:00' };

/** Поля формы напоминания (UI). */
export type ReminderFormValues = {
  title: string;
  body: string;
  at: string; // 'YYYY-MM-DDTHH:MM' (МСК)
  priority: 'normal' | 'high';
  silent: boolean;
  repeat: 'none' | 'daily' | 'weekly' | 'monthly' | 'yearly' | 'dates';
  interval: number;
  weekdays: number[]; // 0=Вс..6=Сб
  /**
   * Число месяца. Значение числового поля формы приходит СТРОКОЙ
   * (react-hook-form отдаёт value как есть), поэтому в типе — и строка, и
   * число: `'0'` и `0` — разные вещи (строка истинна, число нет), а правило
   * «задано ли число месяца» проверяется ДО приведения к числу.
   */
  monthday: number | string | '';
  dates: string[]; // repeat:'dates' — произвольные даты 'YYYY-MM-DD'
  datesTime: string; // repeat:'dates' — единое время 'HH:MM' | ''
  endType: 'never' | 'afterN' | 'until';
  /** Сколько срабатываний («после N раз»). Тоже строка из формы — см. `monthday`. */
  endN: number | string | '';
  endUntil: string; // 'YYYY-MM-DD' | ''
  businessDaysOnly: boolean;
  quietEnabled: boolean;
  quietFrom: string; // 'HH:MM' | ''
  quietTo: string; // 'HH:MM' | ''
  quietDefer: string; // 'HH:MM' | ''
};

/** Тело запроса: расписание + общие поля. Это ровно то, что уходит в действие. */
export type ReminderRequest = {
  title: string;
  body: string;
  priority: 'normal' | 'high';
  silent: boolean;
  repeat: 'none' | 'daily' | 'weekly' | 'monthly' | 'yearly' | 'dates';
  at?: string;
  interval?: number;
  weekdays?: number[];
  monthday?: number;
  dates?: string[];
  datesTime?: string;
  endType?: 'never' | 'afterN' | 'until';
  endN?: number;
  endUntil?: string | null;
  businessDaysOnly?: boolean;
  quietEnabled?: boolean;
  quietFrom?: string;
  quietTo?: string;
  quietDefer?: string;
};

/**
 * Источник сборки спеки: и тело запроса клиента, и разобранный zod-ом вход
 * сервера (у него те же имена полей плюс `title`/`body`/`priority`/`silent`).
 */
export type ReminderSpecSource = {
  repeat?: 'none' | 'daily' | 'weekly' | 'monthly' | 'yearly' | 'dates';
  at?: string;
  interval?: number;
  weekdays?: number[];
  monthday?: number;
  dates?: string[];
  datesTime?: string;
  endType?: 'never' | 'afterN' | 'until';
  endN?: number;
  endUntil?: string | null;
  businessDaysOnly?: boolean;
  quietEnabled?: boolean;
  quietFrom?: string;
  quietTo?: string;
  quietDefer?: string;
};

/**
 * Значения формы → тело запроса.
 *
 * Правила, которые здесь и только здесь:
 *
 *  - **режим «по датам»** — это отдельный запрос: без момента, без повтора, без
 *    окончания и без доставки (форма их и не показывает). Пустые даты (кнопка
 *    «Добавить дату» добавляет пустую строку) и повторы отбрасываются;
 *  - **тихие часы** — включаются только для повтора, а неполный набор
 *    дополняется дефолтом (22:00→08:00→08:00). Наполненные дефолтом поля
 *    едут в запрос, поэтому сервер сохраняет ровно то, что человек видел в
 *    предпросмотре;
 *  - **число месяца** — только когда оно задано; «0» из формы — тоже «задано»
 *    (строка истинна), и такой запрос сервер честно отвергнет валидацией.
 */
export function reminderRequest(values: ReminderFormValues): ReminderRequest {
  const common = {
    title: values.title,
    body: values.body,
    priority: values.priority,
    silent: values.silent,
  };

  if (values.repeat === 'dates') {
    return {
      ...common,
      repeat: 'dates',
      dates: [...new Set(values.dates.filter(Boolean))].sort(),
      ...(values.datesTime ? { datesTime: values.datesTime } : {}),
    };
  }

  const recurring = values.repeat !== 'none';
  const quietOn = recurring && values.quietEnabled;

  return {
    ...common,
    at: values.at,
    repeat: values.repeat,
    interval: Number(values.interval) || 1,
    weekdays: values.repeat === 'weekly' ? values.weekdays : [],
    ...(values.repeat === 'monthly' && values.monthday
      ? { monthday: Number(values.monthday) }
      : {}),
    endType: values.endType,
    ...(values.endType === 'afterN' && values.endN ? { endN: Number(values.endN) } : {}),
    ...(values.endType === 'until' && values.endUntil ? { endUntil: values.endUntil } : {}),
    businessDaysOnly: recurring && values.businessDaysOnly,
    quietEnabled: quietOn,
    ...(quietOn
      ? {
          quietFrom: values.quietFrom || QUIET_HOURS_DEFAULT.from,
          quietTo: values.quietTo || QUIET_HOURS_DEFAULT.to,
          quietDefer: values.quietDefer || QUIET_HOURS_DEFAULT.deferTo,
        }
      : {}),
  };
}

/** Окончание серии: `afterN`/`until`, иначе — «никогда» (окончания нет). */
function buildEnd(source: ReminderSpecSource): ScheduleEnd | undefined {
  const endType = source.endType ?? 'never';
  if (endType === 'afterN' && source.endN !== undefined && source.endN !== null) {
    return { type: 'afterN', n: source.endN };
  }
  if (endType === 'until' && source.endUntil) {
    return { type: 'until', until: source.endUntil };
  }
  return undefined;
}

/** Тихие часы — только полным набором (иначе их нет вовсе). */
function buildQuietHours(source: ReminderSpecSource): QuietHours | undefined {
  if (!source.quietEnabled || !source.quietFrom || !source.quietTo || !source.quietDefer) {
    return undefined;
  }
  return { from: source.quietFrom, to: source.quietTo, deferTo: source.quietDefer };
}

/**
 * Ключи расписания в теле запроса — только они переносятся в спеку.
 *
 * Общие поля напоминания (заголовок, тело, приоритет) в спеку не входят:
 * расписание — отдельная величина, и «не передали» значит «не меняю».
 */
const SCHEDULE_KEYS = [
  'repeat',
  'at',
  'interval',
  'weekdays',
  'monthday',
  'dates',
  'datesTime',
  'endType',
  'endN',
  'endUntil',
  'businessDaysOnly',
  'quietEnabled',
  'quietFrom',
  'quietTo',
  'quietDefer',
] as const;

/**
 * Спека → источник сборки (те же имена, что и в теле запроса).
 *
 * Обратная сторона `buildReminderSpec`: спека — это УЖЕ СОБРАННОЕ расписание,
 * а источник — то, чем оно собрано. Нужен для слияния правки с текущей
 * спекой: «не переданное не меняем».
 *
 * `specToFormValues` (`lib/reminders/spec-display.ts`) — та же операция, но для
 * ФОРМЫ (значения формы: строки вместо чисел и пустая строка вместо
 * отсутствия). Здесь — для тела запроса.
 */
function specToSource(spec: ScheduleSpec | null): ReminderSpecSource {
  if (!spec) return {};
  const end = spec.end;
  const endSource =
    end?.type === 'afterN'
      ? { endType: 'afterN' as const, endN: end.n }
      : end?.type === 'until'
        ? { endType: 'until' as const, endUntil: end.until }
        : {};

  if (spec.kind === 'oneoff') {
    return { repeat: 'none', at: spec.at, ...endSource };
  }
  if (spec.kind === 'dates') {
    return { repeat: 'dates', dates: spec.dates, datesTime: spec.times[0] ?? '', ...endSource };
  }
  if (spec.kind === 'recurring') {
    return {
      repeat: spec.freq,
      at: `${spec.startDate}T${spec.time}`,
      interval: spec.interval,
      weekdays: spec.weekdays ?? [],
      ...(spec.monthday !== undefined ? { monthday: spec.monthday } : {}),
      businessDaysOnly: spec.businessDaysOnly ?? false,
      quietEnabled: Boolean(spec.quietHours),
      ...(spec.quietHours
        ? { quietFrom: spec.quietHours.from, quietTo: spec.quietHours.to, quietDefer: spec.quietHours.deferTo }
        : {}),
      ...endSource,
    };
  }
  return {};
}

/**
 * Текущая спека + присланное → источник для пересборки спеки.
 *
 * «Не передали» = «не меняем»: поля, которых нет в запросе, берутся из текущей
 * спеки. Поэтому ПЕРЕИМЕНОВАНИЕ напоминания не превращает еженедельное в
 * разовое, а смена момента не стирает дни недели.
 *
 * Правило то же, что у сервисов правки кредита и платежа («не передали» ≠
 * «стёрли»), но там поле — колонка таблицы, а здесь — часть спеки: расписание
 * собирается целиком, и «частично пересобрать» его нельзя.
 */
export function mergeScheduleSource(
  current: ScheduleSpec | null,
  patch: Record<string, unknown>,
): ReminderSpecSource {
  const merged: Record<string, unknown> = { ...specToSource(current) };
  for (const key of SCHEDULE_KEYS) {
    const value = patch[key];
    if (value !== undefined) merged[key] = value;
  }
  return merged as ReminderSpecSource;
}

/**
 * Тело запроса (или разобранный вход) → спека расписания.
 *
 * Единственная реализация правила: её зовёт и сервер (`lib/services/reminders.ts`),
 * и клиент (предпросмотр в `components/app/reminder-form-dialog.tsx`).
 *
 * Границы домена, за которыми форма не заглядывает, но которые видно здесь:
 * число месяца вне 1..31 — значение вне домена (его сервер отвергнет
 * валидацией), и в спеку оно не попадает: иначе `Math.min(0, дней в месяце)`
 * дал бы дату ПРОШЛОГО месяца. Пустые даты отбрасываются — движок расписания на
 * пустой дате бросает исключение, и испорченная спека роняла бы предпросмотр.
 */
export function buildReminderSpec(source: ReminderSpecSource): ScheduleSpec {
  const repeat = source.repeat ?? 'none';
  const end = buildEnd(source);

  if (repeat === 'dates') {
    return {
      kind: 'dates',
      dates: [...(source.dates ?? [])].filter((date) => date !== '').sort(),
      times: [source.datesTime || DEFAULT_DATES_TIME],
      ...(end ? { end } : {}),
    };
  }

  if (repeat === 'none') {
    return { kind: 'oneoff', at: source.at ?? '', ...(end ? { end } : {}) };
  }

  const at = source.at ?? '';
  const weekdays = source.weekdays ?? [];
  const monthday = source.monthday;
  const quietHours = buildQuietHours(source);

  return {
    kind: 'recurring',
    freq: repeat,
    interval: source.interval ?? 1,
    startDate: at.slice(0, 10),
    time: at.slice(11, 16),
    ...(repeat === 'weekly' && weekdays.length ? { weekdays } : {}),
    ...(repeat === 'monthly' &&
    monthday !== undefined &&
    monthday !== null &&
    monthday >= 1 &&
    monthday <= 31
      ? { monthday }
      : {}),
    ...(source.businessDaysOnly ? { businessDaysOnly: true } : {}),
    ...(quietHours ? { quietHours } : {}),
    ...(end ? { end } : {}),
  };
}
