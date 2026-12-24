import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import {
  accountsAccount,
  accountsDailyBonus,
  accountsUsage,
  secretsProject,
  secretsToken,
} from '@/lib/db/schema';
import { importAccounts, listAccount } from '@/lib/services/accounts';
import { acceptGrantByToken, proposeGrantByToken, pullByToken, pushByToken } from '@/lib/services/secrets';
import { generateToken } from '@/lib/secrets/token';
import { moscowToday } from '@/lib/accounts/rotation';
import { operationalDayKey } from '@/lib/accounts/accounting';
import type { SessionUser } from '@/lib/auth/rbac';

/**
 * Гейт «нет поштучных запросов на строку» (тех-долг от 16.12, найден в нитке
 * #1569).
 *
 * Четыре места читали или писали базу в цикле по списку:
 * - `importAccounts` — по `SELECT` на каждый импортируемый аккаунт;
 * - `listAccount` — чек-ины и клетки бонуса всех аккаунтов владельца вместо одного;
 * - `pullByToken` — по `SELECT` на каждый выданный ключ;
 * - `pushByToken` — по `INSERT` на каждый ключ.
 *
 * Считается SQL через перехват `pg.query` — так же, как в гейте
 * `lib/services/ledger-snapshot.test.ts`: драйвер Drizzle ходит в базу именно
 * через него.
 */
const refs = vi.hoisted(() => ({ current: undefined as TestDb | undefined }));
vi.mock('@/lib/db/client', () => ({
  get db() {
    return refs.current;
  },
}));

process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 11).toString('base64');

let pg: PGlite | undefined;

const owner: SessionUser = {
  id: 1,
  username: 'admin',
  email: 'admin@example.com',
  firstName: '',
  lastName: '',
  isSuperuser: true,
};

const NOW = new Date('2026-12-24T10:00:00Z');

type Recorded = { sql: string; rows: number };
let recorded: Recorded[] = [];
const instrumented = new WeakSet<PGlite>();

function instrument(target: PGlite): void {
  if (instrumented.has(target)) return;
  instrumented.add(target);
  const original = target.query.bind(target) as unknown as (
    ...args: unknown[]
  ) => Promise<{ rows: unknown[] }>;
  (target as unknown as { query: unknown }).query = async (...args: unknown[]) => {
    const result = await original(...args);
    recorded.push({ sql: String(args[0]), rows: result.rows.length });
    return result;
  };
}

function selectsFrom(table: string): Recorded[] {
  return recorded.filter((entry) => {
    const sql = entry.sql.trimStart().toLowerCase();
    return sql.startsWith('select') && entry.sql.toLowerCase().includes(table);
  });
}

function insertsInto(table: string): Recorded[] {
  return recorded.filter((entry) => {
    const sql = entry.sql.trimStart().toLowerCase();
    return sql.startsWith('insert') && entry.sql.toLowerCase().includes(table);
  });
}

async function makeAccount(title: string, email: string): Promise<number> {
  const [row] = await refs.current!
    .insert(accountsAccount)
    .values({ userId: owner.id, title, email, passwordCt: '', passwordIv: '', passwordTag: '' })
    .returning({ id: accountsAccount.id });
  return row!.id;
}

type Room = { projectId: number; rwToken: string; roToken: string };

async function makeRoom(slug: string): Promise<Room> {
  const db = refs.current!;
  const [p] = await db
    .insert(secretsProject)
    .values({ userId: 1, name: slug, slug })
    .returning({ id: secretsProject.id });
  async function mint(canWrite: boolean): Promise<string> {
    const t = generateToken();
    await db.insert(secretsToken).values({
      projectId: p!.id,
      name: 'test',
      tokenPrefix: t.prefix,
      tokenHash: t.hash,
      canWrite,
    });
    return t.token;
  }
  return { projectId: p!.id, rwToken: await mint(true), roToken: await mint(false) };
}

beforeEach(async () => {
  const t = await createTestDb();
  pg = t.pg;
  refs.current = t.db;
  instrument(pg);
  recorded = [];
});

afterEach(async () => {
  refs.current = undefined;
  await pg?.close();
});

describe('SQL не растёт с числом строк (N+1)', () => {
  it('importAccounts проверяет существующие почты одним SELECT', async () => {
    const emails = ['one@example.test', 'two@example.test', 'three@example.test'];
    for (const [index, email] of emails.entries()) {
      await makeAccount(`A${index}`, email);
    }

    recorded = [];
    const result = await importAccounts(owner, [
      ...emails.map((email) => ({ email, password: 'p' })),
      { email: 'four@example.test', password: 'p' },
    ]);

    expect(result.created).toBe(1);
    expect(result.skipped.sort()).toEqual([...emails].sort());
    expect(selectsFrom('accounts_account')).toHaveLength(1);
  });

  it('listAccount читает чек-ины и клетки бонуса только одного аккаунта', async () => {
    const first = await makeAccount('A', 'a@example.test');
    const second = await makeAccount('B', 'b@example.test');
    const today = moscowToday(NOW);
    const bonusDay = operationalDayKey(NOW);
    await refs.current!.insert(accountsUsage).values([
      { userId: owner.id, accountId: first, usedOn: today, tokens: 400, activationIndex: 1, source: 'api' },
      { userId: owner.id, accountId: second, usedOn: today, tokens: 400, activationIndex: 1, source: 'api' },
    ]);
    await refs.current!.insert(accountsDailyBonus).values([
      {
        userId: owner.id,
        accountId: first,
        usedOn: bonusDay,
        dayNo: 3,
        points: 400,
        remaining: 400,
        status: 3,
        claimResult: 1,
      },
      {
        userId: owner.id,
        accountId: second,
        usedOn: bonusDay,
        dayNo: 3,
        points: 400,
        remaining: 400,
        status: 3,
        claimResult: 1,
      },
    ]);

    recorded = [];
    expect(await listAccount(owner, first, NOW)).not.toBeNull();

    expect(selectsFrom('accounts_usage').every((entry) => entry.rows <= 1)).toBe(true);
    expect(selectsFrom('accounts_daily_bonus').every((entry) => entry.rows <= 1)).toBe(true);
  });

  it('pullByToken читает все выданные ключи одним SELECT', async () => {
    const src = await makeRoom('n1-src');
    const dst = await makeRoom('n1-dst');
    await pushByToken(src.rwToken, null, new Map([
      ['K1', 'v1'],
      ['K2', 'v2'],
      ['K3', 'v3'],
    ]));
    for (const n of [1, 2, 3]) {
      const proposed = await proposeGrantByToken(src.rwToken, null, {
        key: `K${n}`,
        target_slug: 'n1-dst',
        alias: `A${n}`,
        note: 'test',
      });
      if (!proposed.ok) throw new Error(`propose failed: ${proposed.error}`);
      const accepted = await acceptGrantByToken(dst.rwToken, null, proposed.id);
      if (!accepted.ok) throw new Error(`accept failed: ${accepted.error}`);
    }

    recorded = [];
    const result = await pullByToken(dst.rwToken, null, ['A1', 'A2', 'A3']);

    expect(result).toEqual({
      ok: true,
      secrets: { A1: 'v1', A2: 'v2', A3: 'v3' },
    });
    expect(selectsFrom('secrets_item')).toHaveLength(2);
  });

  it('pushByToken пишет словарь одним INSERT', async () => {
    const room = await makeRoom('n1-push');

    recorded = [];
    const result = await pushByToken(
      room.rwToken,
      null,
      new Map([
        ['K1', 'v1'],
        ['K2', 'v2'],
        ['K3', 'v3'],
      ]),
    );

    expect(result).toEqual({ ok: true, written: 3 });
    expect(insertsInto('secrets_item')).toHaveLength(1);
    expect(await pullByToken(room.rwToken, null)).toEqual({
      ok: true,
      secrets: { K1: 'v1', K2: 'v2', K3: 'v3' },
    });
  });

  it('pushByToken при отказе не оставляет частично записанных ключей', async () => {
    const room = await makeRoom('n1-push-fail');
    const tooLong = 'K'.repeat(201);

    const result = await pushByToken(
      room.rwToken,
      null,
      new Map([
        ['GOOD', 'v'],
        [tooLong, 'v'],
      ]),
    );

    expect(result.ok).toBe(false);
    expect(await pullByToken(room.rwToken, null)).toEqual({ ok: true, secrets: {} });
  });
});
