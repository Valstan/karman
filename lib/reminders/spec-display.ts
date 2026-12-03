import type { ReminderFormValues } from './spec-build';
import type { ScheduleSpec } from './types';

/**
 * Отображение спецификации расписания: спека → поля формы и обратно.
 *
 * ## Где что живёт
 *
 * Сборка спеки (форма/запрос → `ScheduleSpec`) — в `lib/reminders/spec-build.ts`:
 * это ОДНО место, его зовёт и сервер, и предпросмотр в форме. Здесь осталось
 * только отображение: спека → значения формы (чтобы открыть существующее
 * напоминание на правку) и спека → человеческий текст (таблица напоминаний).
 *
 * Модуль чистый: без `server-only` и без БД — тестируется юнитами и импортируется
 * клиентом.
 */

/**
 * Печать московского времени — канон в `lib/moscow.ts` (промт КАРМАНА #1037).
 *
 * Своя копия правила жила здесь, и копий было четыре на проект: полная подпись
 * «ДД.ММ.ГГГГ ЧЧ:ММ» — здесь и в таблице напоминаний, короткая «ДД.ММ ЧЧ:ММ» —
 * в «Текучке» и в обратном отсчёте. Копии уже разошлись в поведении: одна на
 * мусорной метке времени отдавала «—», а три остальные падали.
 *
 * Имя и место экспорта прежние — модуль `spec-display` публичный, его читает
 * форма напоминания; переехало только ТЕЛО правила.
 */
export { formatMoscowInstant } from '@/lib/moscow';

export const WEEKDAY_LABELS = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
/** Порядок показа: Пн..Вс. */
export const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

const FREQ_LABEL: Record<string, string> = {
  daily: 'Ежедневно',
  weekly: 'Еженедельно',
  monthly: 'Ежемесячно',
  yearly: 'Ежегодно',
};
const INTERVAL_UNIT: Record<string, string> = {
  daily: 'дн.',
  weekly: 'нед.',
  monthly: 'мес.',
  yearly: 'г.',
};

/**
 * Спека → значения формы (часть полей): открыть напоминание на правку.
 *
 * Обратное преобразование — `buildReminderSpec` в `lib/reminders/spec-build.ts`;
 * здесь только отображение спеки в поля формы.
 */
export function specToFormValues(spec: ScheduleSpec | null): Partial<ReminderFormValues> {
  if (!spec) {
    return { repeat: 'none', interval: 1, weekdays: [], endType: 'never' };
  }
  const end = spec.end;
  const endFields = {
    endType: end?.type === 'afterN' ? ('afterN' as const) : end?.type === 'until' ? ('until' as const) : ('never' as const),
    endN: end?.type === 'afterN' ? end.n : ('' as const),
    endUntil: end?.type === 'until' ? end.until : '',
  };

  if (spec.kind === 'oneoff') {
    return { at: spec.at, repeat: 'none', interval: 1, weekdays: [], ...endFields };
  }
  if (spec.kind === 'dates') {
    return {
      repeat: 'dates',
      interval: 1,
      weekdays: [],
      dates: spec.dates,
      datesTime: spec.times[0] ?? '',
      ...endFields,
    };
  }
  if (spec.kind === 'recurring') {
    return {
      at: `${spec.startDate}T${spec.time}`,
      repeat: spec.freq,
      interval: spec.interval,
      weekdays: spec.weekdays ?? [],
      monthday: spec.monthday ?? '',
      businessDaysOnly: spec.businessDaysOnly ?? false,
      quietEnabled: Boolean(spec.quietHours),
      quietFrom: spec.quietHours?.from ?? '',
      quietTo: spec.quietHours?.to ?? '',
      quietDefer: spec.quietHours?.deferTo ?? '',
      ...endFields,
    };
  }
  // dates / relative — форма их не редактирует (P4/позже)
  return { repeat: 'none', interval: 1, weekdays: [], ...endFields };
}

/** Краткое человекочитаемое описание расписания для таблицы. */
export function describeSpec(spec: ScheduleSpec | null): string {
  if (!spec) return '—';
  if (spec.kind === 'oneoff') return 'Разово';
  if (spec.kind === 'dates') {
    const n = spec.dates.length;
    const time = spec.times[0];
    return `По датам: ${n} ${n === 1 ? 'дата' : 'дат'}${time ? ` в ${time}` : ''}`;
  }
  if (spec.kind === 'relative') return 'Перед событием';

  const every = spec.interval > 1 ? `каждые ${spec.interval} ${INTERVAL_UNIT[spec.freq]}` : FREQ_LABEL[spec.freq];
  let detail = '';
  if (spec.freq === 'weekly' && spec.weekdays?.length) {
    detail = ` (${spec.weekdays.slice().sort((a, b) => a - b).map((d) => WEEKDAY_LABELS[d]).join(', ')})`;
  } else if (spec.freq === 'monthly' && spec.monthday) {
    detail = ` (${spec.monthday}-е)`;
  }
  let end = '';
  if (spec.end?.type === 'afterN') end = `, ${spec.end.n} раз`;
  else if (spec.end?.type === 'until') end = `, до ${spec.end.until}`;
  let delivery = '';
  if (spec.businessDaysOnly) delivery += ' · будни';
  if (spec.quietHours) delivery += ` · тихо ${spec.quietHours.from}–${spec.quietHours.to}`;
  return `${every}${detail} в ${spec.time}${end}${delivery}`;
}
