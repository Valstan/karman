import { describe, it, expect } from 'vitest';
import { formatMoscowInstant, specToFormValues, describeSpec } from './spec-display';
import type { ReminderFormValues } from './spec-build';
import type { ScheduleSpec } from './types';

const base: ReminderFormValues = {
  title: 'T',
  body: '',
  at: '2026-06-20T09:00',
  priority: 'normal',
  silent: false,
  repeat: 'none',
  interval: 1,
  weekdays: [],
  monthday: '',
  dates: [],
  datesTime: '09:00',
  endType: 'never',
  endN: '',
  endUntil: '',
  businessDaysOnly: false,
  quietEnabled: false,
  quietFrom: '',
  quietTo: '',
  quietDefer: '',
};

describe('specToFormValues — спека открывается на правку', () => {
  it('разовое напоминание', () => {
    expect(specToFormValues({ kind: 'oneoff', at: '2026-06-20T09:00' })).toMatchObject({
      at: '2026-06-20T09:00',
      repeat: 'none',
    });
  });

  it('нет спеки — пустая форма', () => {
    expect(specToFormValues(null)).toEqual({
      repeat: 'none',
      interval: 1,
      weekdays: [],
      endType: 'never',
    });
  });

  it('повтор: якорь, дни недели, число месяца, тихие часы', () => {
    const spec: ScheduleSpec = {
      kind: 'recurring',
      freq: 'weekly',
      interval: 2,
      startDate: '2026-06-20',
      time: '09:00',
      weekdays: [1, 3],
      monthday: 15,
      businessDaysOnly: true,
      quietHours: { from: '22:00', to: '08:00', deferTo: '08:00' },
    };
    expect(specToFormValues(spec)).toMatchObject({
      at: '2026-06-20T09:00',
      repeat: 'weekly',
      interval: 2,
      weekdays: [1, 3],
      monthday: 15,
      businessDaysOnly: true,
      quietEnabled: true,
      quietFrom: '22:00',
      quietTo: '08:00',
      quietDefer: '08:00',
    });
  });

  it('окончания открываются в свои поля', () => {
    expect(specToFormValues({ kind: 'oneoff', at: '2026-06-20T09:00', end: { type: 'afterN', n: 5 } })).toMatchObject({
      endType: 'afterN',
      endN: 5,
    });
    expect(
      specToFormValues({ kind: 'oneoff', at: '2026-06-20T09:00', end: { type: 'until', until: '2026-12-31' } }),
    ).toMatchObject({ endType: 'until', endUntil: '2026-12-31' });
  });

  it('форма поверх формы — значения формы не теряются', () => {
    const merged = { ...base, ...specToFormValues({ kind: 'dates', dates: ['2026-07-10'], times: ['18:00'] }) } as ReminderFormValues;
    expect(merged.dates).toEqual(['2026-07-10']);
    expect(merged.datesTime).toBe('18:00');
  });
});

describe('describeSpec', () => {
  it('описывает количество дат и время', () => {
    expect(describeSpec({ kind: 'dates', dates: ['2026-06-30', '2026-07-10'], times: ['18:00'] })).toBe(
      'По датам: 2 дат в 18:00',
    );
    expect(describeSpec({ kind: 'dates', dates: ['2026-06-30'], times: ['09:00'] })).toBe(
      'По датам: 1 дата в 09:00',
    );
  });

  it('описывает повтор с окончанием и доставкой', () => {
    expect(
      describeSpec({
        kind: 'recurring',
        freq: 'daily',
        interval: 2,
        startDate: '2026-06-20',
        time: '09:00',
        end: { type: 'afterN', n: 5 },
        businessDaysOnly: true,
        quietHours: { from: '22:00', to: '08:00', deferTo: '08:00' },
      }),
    ).toBe('каждые 2 дн. в 09:00, 5 раз · будни · тихо 22:00–08:00');
  });
});

describe('formatMoscowInstant', () => {
  it('UTC ISO → ДД.ММ.ГГГГ ЧЧ:ММ по Москве (UTC+3)', () => {
    expect(formatMoscowInstant('2026-06-20T06:00:00.000Z')).toBe('20.06.2026 09:00');
    expect(formatMoscowInstant('2026-12-31T21:00:00.000Z')).toBe('01.01.2027 00:00');
  });
});
