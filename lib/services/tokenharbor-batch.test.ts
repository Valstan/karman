import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import type { SessionUser } from '@/lib/auth/rbac';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import { tokenHarborAccount } from '@/lib/db/schema';
import { createTokenHarborAccounts } from './tokenharbor';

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

describe('TokenHarbor: пакетное добавление в базу', () => {
  it('добавляет новые аккаунты и возвращает конфликт названия в failed', async () => {
    const first = await createTokenHarborAccounts(owner, [
      { name: 'основной', apiKey: 'thk_live_batch_key_1' },
      { name: 'резервный', apiKey: 'thk_live_batch_key_2' },
    ]);
    expect(first).toEqual({ ok: true, data: { added: 2, failed: [] } });

    const second = await createTokenHarborAccounts(owner, [
      { name: 'основной', apiKey: 'thk_live_batch_key_3' },
      { name: 'третий', apiKey: 'thk_live_batch_key_4' },
    ]);
    expect(second).toEqual({
      ok: true,
      data: {
        added: 1,
        failed: [{ name: 'основной', error: 'Ключ с таким названием уже есть в базе' }],
      },
    });

    const rows = await refs.current!.select({ name: tokenHarborAccount.name }).from(tokenHarborAccount);
    expect(rows.map((row) => row.name).sort()).toEqual(['основной', 'резервный', 'третий'].sort());
  });

  it('отклоняет пустой список', async () => {
    expect(await createTokenHarborAccounts(owner, [])).toEqual({
      ok: false,
      error: 'Список аккаунтов пуст',
    });
  });
});
