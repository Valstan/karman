import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import type { SessionUser } from '@/lib/auth/rbac';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import {
  copyTokenHarborKey,
  createTokenHarborAccount,
  getTokenHarborKey,
  isTokenHarborAvailable,
  listTokenHarborAccounts,
  releaseTokenHarborAccount,
} from './tokenharbor';

const refs = vi.hoisted(() => ({ current: undefined as TestDb | undefined }));
vi.mock('@/lib/db/client', () => ({
  get db() {
    return refs.current;
  },
}));

// Фикстура мастер-ключа: crypto читает env при каждом вызове.
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 9).toString('base64');

const owner: SessionUser = {
  id: 1,
  username: 'admin',
  email: '',
  firstName: '',
  lastName: '',
  isSuperuser: true,
};

let pg: PGlite | undefined;

beforeAll(async () => {
  const t = await createTestDb();
  pg = t.pg;
  refs.current = t.db;
});

afterAll(async () => {
  refs.current = undefined;
  await pg?.close();
});

describe('TokenHarbor: копирование закрывает лимит, «Освободить» снимает его', () => {
  it('копирование сразу закрывает ключ на 7 суток + 1 час', async () => {
    const created = await createTokenHarborAccount(owner, {
      name: 'копирование',
      apiKey: 'thk_live_use_key_1',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const now = new Date('2026-12-23T10:00:00.000Z');
    expect(await copyTokenHarborKey(owner, created.data.id, now)).toEqual({
      ok: true,
      data: {
        apiKey: 'thk_live_use_key_1',
        usedAt: '2026-12-23T10:00:00.000Z',
        availableAt: '2026-12-30T11:00:00.000Z',
      },
    });

    expect(await copyTokenHarborKey(owner, created.data.id, now)).toEqual({
      ok: false,
      error: 'Лимит ещё не сброшен — ключ пока нельзя использовать',
    });
  });

  it('«Освободить» снимает лимит сразу и сохраняет историю использования', async () => {
    const created = await createTokenHarborAccount(owner, {
      name: 'освобождение',
      apiKey: 'thk_live_use_key_2',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const now = new Date('2026-12-23T11:00:00.000Z');
    expect((await copyTokenHarborKey(owner, created.data.id, now)).ok).toBe(true);

    expect(await releaseTokenHarborAccount(owner, created.data.id, now)).toEqual({
      ok: true,
      data: { releasedAt: now.toISOString() },
    });

    const accounts = await listTokenHarborAccounts(owner, now);
    const row = accounts.find((account) => account.id === created.data.id);
    expect(row).toBeDefined();
    expect(row?.usedAt ? new Date(row.usedAt).getTime() : NaN).toBe(now.getTime());
    expect(row?.availableAt).toBeNull();
    expect(isTokenHarborAvailable(row?.availableAt, now)).toBe(true);

    expect(await getTokenHarborKey(owner, created.data.id, now)).toEqual({
      ok: true,
      data: { apiKey: 'thk_live_use_key_2' },
    });
  });

  it('освободить несуществующий ключ нельзя', async () => {
    expect(await releaseTokenHarborAccount(owner, 999_999, new Date())).toEqual({
      ok: false,
      error: 'Ключ не найден',
    });
  });
});
