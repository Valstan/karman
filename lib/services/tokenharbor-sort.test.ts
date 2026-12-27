import { describe, expect, it } from 'vitest';
import {
  effectiveTokenHarborExhausted,
  isTokenHarborAvailable,
  isTokenHarborWindowActive,
  sortTokenHarborAccounts,
  type TokenHarborSortable,
} from './tokenharbor-sort';

const base: TokenHarborSortable = {
  name: 'базовый',
  usedAt: null,
  windowStartedAt: null,
  windowEndsAt: null,
  availableAt: null,
  allowanceUsedPct: null,
  allowanceExhausted: null,
  allowanceResetAt: null,
};

describe('TokenHarbor: общие правила для сервера и UI', () => {
  it('занятость снята после available_at, окно идёт до window_ends_at', () => {
    expect(isTokenHarborAvailable('2026-12-23T12:00:00.000Z', '2026-12-23T13:00:00.000Z')).toBe(
      true,
    );
    expect(isTokenHarborWindowActive('2026-12-23T12:00:00.000Z', '2026-12-23T13:00:00.000Z')).toBe(
      false,
    );
    expect(isTokenHarborWindowActive('2026-12-23T14:00:00.000Z', '2026-12-23T13:00:00.000Z')).toBe(
      true,
    );
  });

  it('старое исчерпание перестаёт считаться после reset_at', () => {
    expect(
      effectiveTokenHarborExhausted(
        {
          allowanceExhausted: true,
          allowanceUsedPct: 100,
          allowanceResetAt: '2026-12-23T12:00:00.000Z',
        },
        '2026-12-23T13:00:00.000Z',
      ),
    ).toBe(false);
  });

  it('сортирует: свежий активный → старый активный → свободный → исчерпанный', () => {
    const frozen = '2026-12-23T13:00:00.000Z';
    const old = {
      ...base,
      name: 'старый активный',
      usedAt: '2026-12-23T09:00:00.000Z',
      windowEndsAt: '2026-12-30T09:00:00.000Z',
    };
    const fresh = {
      ...base,
      name: 'свежий активный',
      usedAt: '2026-12-23T11:00:00.000Z',
      windowEndsAt: '2026-12-30T11:00:00.000Z',
    };
    const free = { ...base, name: 'свободный' };
    const exhausted = {
      ...base,
      name: 'исчерпанный активный',
      usedAt: '2026-12-23T10:00:00.000Z',
      windowEndsAt: '2026-12-30T10:00:00.000Z',
      allowanceUsedPct: 100,
      allowanceExhausted: true,
      allowanceResetAt: '2026-12-30T10:00:00.000Z',
    };

    expect(
      sortTokenHarborAccounts([exhausted, free, old, fresh], frozen).map((account) => account.name),
    ).toEqual(['свежий активный', 'старый активный', 'свободный', 'исчерпанный активный']);
  });
});
