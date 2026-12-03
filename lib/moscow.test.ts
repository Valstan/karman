import { describe, expect, it } from 'vitest';
import {
  formatMoscowInstant,
  formatMoscowShortInstant,
  moscowLocalToUtcIso,
  moscowToday,
  utcToMoscowLocal,
} from './moscow';

/**
 * «Сегодня» в проекте — московские сутки. Тест держит границу: между 00:00 и
 * 03:00 МСК UTC-дата ещё вчерашняя, и именно на этом часе страницы разделов
 * называли вчерашний день сегодняшним.
 */
describe('moscowToday', () => {
  it('после полуночи МСК дата уже новая, хотя UTC-дата ещё вчерашняя', () => {
    // 2026-11-02T21:30Z = 2026-11-03T00:30 МСК
    expect(moscowToday(new Date('2026-11-02T21:30:00Z'))).toBe('2026-11-03');
    // ровно та же дата по UTC — вчерашняя
    expect(new Date('2026-11-02T21:30:00Z').toISOString().slice(0, 10)).toBe('2026-11-02');
  });

  it('до полуночи МСК дата ещё сегодняшняя', () => {
    // 2026-11-02T20:59Z = 2026-11-02T23:59 МСК
    expect(moscowToday(new Date('2026-11-02T20:59:00Z'))).toBe('2026-11-02');
  });

  it('полдень МСК — тот же день', () => {
    expect(moscowToday(new Date('2026-11-02T09:00:00Z'))).toBe('2026-11-02');
  });
});

describe('переводы московского времени', () => {
  it('локальный момент → UTC-инстант', () => {
    expect(moscowLocalToUtcIso('2026-06-20T09:00')).toBe('2026-06-20T06:00:00.000Z');
  });

  it('UTC-инстант → локальный момент', () => {
    expect(utcToMoscowLocal('2026-06-20T06:00:00.000Z')).toBe('2026-06-20T09:00');
  });

  it('ненкорректный локальный момент — исключение, а не «Invalid Date»', () => {
    expect(() => moscowLocalToUtcIso('2026-06-20 09:00')).toThrow();
  });
});

/**
 * Печать московского времени — одно правило (промт КАРМАНА #1037).
 *
 * Правило было написано в проекте ЧЕТЫРЬМЯ копиями, и копии разошлись в
 * поведении: одна на мусорной метке времени отдавала «—», а три остальные падали
 * (`utcToMoscowLocal` на мусоре бросает RangeError — `toISOString()` от NaN).
 * Гейт держит и вид подписи, и то, что мусор не роняет экран.
 */
describe('печать московского времени', () => {
  it('полная подпись: ДД.ММ.ГГГГ ЧЧ:ММ', () => {
    expect(formatMoscowInstant('2026-06-20T06:00:00.000Z')).toBe('20.06.2026 09:00');
    expect(formatMoscowInstant('2026-12-31T21:00:00.000Z')).toBe('01.01.2027 00:00');
  });

  it('короткая подпись: ДД.ММ ЧЧ:ММ', () => {
    expect(formatMoscowShortInstant('2026-06-20T06:00:00.000Z')).toBe('20.06 09:00');
    expect(formatMoscowShortInstant('2026-12-31T21:00:00.000Z')).toBe('01.01 00:00');
  });

  it('Date принимается так же, как строка', () => {
    expect(formatMoscowInstant(new Date('2026-06-20T06:00:00.000Z'))).toBe('20.06.2026 09:00');
  });

  it('мусорная метка времени — «—», а не исключение', () => {
    // Раньше три копии правила падали здесь (RangeError от toISOString на NaN).
    expect(formatMoscowInstant('не дата')).toBe('—');
    expect(formatMoscowShortInstant('не дата')).toBe('—');
  });

  it('пусто и «нет» — «—»', () => {
    expect(formatMoscowInstant(null)).toBe('—');
    expect(formatMoscowInstant(undefined)).toBe('—');
    expect(formatMoscowInstant('')).toBe('—');
    expect(formatMoscowShortInstant(null)).toBe('—');
  });
});
