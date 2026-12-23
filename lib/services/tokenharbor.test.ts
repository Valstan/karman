import { describe, expect, it } from 'vitest';
import {
  isTokenHarborAvailable,
  TOKENHARBOR_BUFFER_MS,
  TOKENHARBOR_COOLDOWN_MS,
  TOKENHARBOR_LIMIT_MS,
  tokenHarborAvailableAt,
} from './tokenharbor';

describe('TokenHarbor: окно использования ключа', () => {
  it('считает 7 суток + 1 час буфера от момента нажатия', () => {
    expect(TOKENHARBOR_LIMIT_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(TOKENHARBOR_BUFFER_MS).toBe(60 * 60 * 1000);
    expect(TOKENHARBOR_COOLDOWN_MS).toBe(7 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000);

    const usedAt = new Date('2026-12-23T10:00:00.000Z');
    const availableAt = tokenHarborAvailableAt(usedAt);
    expect(availableAt).toBe('2026-12-30T11:00:00.000Z');
  });

  it('ключ недоступен до available_at и доступен ровно в момент сброса', () => {
    const availableAt = '2026-12-30T11:00:00.000Z';
    expect(isTokenHarborAvailable(availableAt, '2026-12-30T10:59:59.999Z')).toBe(false);
    expect(isTokenHarborAvailable(availableAt, '2026-12-30T11:00:00.000Z')).toBe(true);
    expect(isTokenHarborAvailable(availableAt, '2026-12-30T11:00:01.000Z')).toBe(true);
  });

  it('новый ключ без отметки использования свободен', () => {
    expect(isTokenHarborAvailable(null)).toBe(true);
    expect(isTokenHarborAvailable(undefined)).toBe(true);
  });

  it('некорректное время использования не превращается в NaN-дату', () => {
    expect(() => tokenHarborAvailableAt('not-a-date')).toThrow();
  });
});
