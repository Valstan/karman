import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import { accountsAccount, accountsDailyBonus, accountsProject } from '@/lib/db/schema';
import type { SessionUser } from '@/lib/auth/rbac';
import { trafficStats } from '@/lib/services/minimax-traffic';
import { operationalBonusStats } from '@/lib/services/minimax-daily-bonus';
import { markCellSpent } from '@/lib/services/accounting';

/**
 * Гейт единого источника правды на уровне СЕРВИСА (промт КАРМАНА #458).
 *
 * Чистые правила проверяет `lib/accounts/accounting.test.ts`. Здесь — то, ради чего
 * владелец и заказывал: **два разных экрана показывают одни и те же числа**, а
 * «потрачено» означает фактический расход очков, а не число выдач.
 *
 * Проверяется на настоящей схеме (pglite + наши миграции).
 */
const refs = vi.hoisted(() => ({ current: undefined as TestDb | undefined }));
vi.mock('@/lib/db/client', () => ({
  get db() {
    return refs.current;
  },
}));

let pg: PGlite | undefined;

const OWNER_ID = 1; // admin из scripts/bootstrap.sql
const OWNER: SessionUser = {
  id: OWNER_ID,
  username: 'admin',
  email: 'admin@example.com',
  firstName: 'Владелец',
  lastName: '',
  isSuperuser: true,
};

// 13:00 МСК → операционные сутки 23.11: окно [2026-11-23T02:00Z, 2026-11-24T02:00Z).
const NOW = new Date('2026-11-23T10:00:00Z');
const IN_WINDOW = '2026-11-23T05:00:00.000Z';

/** Аккаунт пула. */
async function makeAccount(title: string): Promise<number> {
  const [row] = await refs.current!
    .insert(accountsAccount)
    .values({
      userId: OWNER_ID,
      title,
      email: `${title.toLowerCase().replace(/\s+/g, '.')}@example.com`,
      passwordCt: '',
      passwordIv: '',
      passwordTag: '',
    })
    .returning({ id: accountsAccount.id });
  return row!.id;
}

/** Проект-комната. */
async function makeProject(name: string): Promise<number> {
  const [row] = await refs.current!
    .insert(accountsProject)
    .values({ userId: OWNER_ID, name })
    .returning({ id: accountsProject.id });
  return row!.id;
}

/** Строка леджера: клетка, забор, выдача и (по желанию) сгорание. */
async function makeCell(values: {
  accountId: number;
  dayNo: number;
  points: number;
  claimResult?: number;
  claimedAt?: string;
  handedAt?: string | null;
  handedPoints?: number | null;
  projectId?: number | null;
  spentAt?: string | null;
  spentPoints?: number | null;
  spentBy?: string | null;
}): Promise<void> {
  await refs.current!.insert(accountsDailyBonus).values({
    userId: OWNER_ID,
    accountId: values.accountId,
    usedOn: '2026-11-23',
    dayNo: values.dayNo,
    points: values.points,
    claimResult: values.claimResult ?? 1,
    claimedAt: values.claimedAt ?? IN_WINDOW,
    handedAt: values.handedAt ?? null,
    handedPoints: values.handedPoints ?? null,
    handedToProjectId: values.projectId ?? null,
    spentAt: values.spentAt ?? null,
    spentPoints: values.spentPoints ?? null,
    spentBy: values.spentBy ?? null,
  });
}

beforeEach(async () => {
  const t = await createTestDb();
  pg = t.pg;
  refs.current = t.db;
});

afterEach(async () => {
  await pg?.close();
  refs.current = undefined;
});

describe('два экрана — одни числа (промт КАРМАНА #458)', () => {
  it('«Текучка» и «Пул и бонусы» показывают одно и то же', async () => {
    const projectId = await makeProject('Мозг');
    const first = await makeAccount('Первый');
    const second = await makeAccount('Второй');
    // Одна клетка отдана комнате, другая лежит в банке.
    await makeCell({
      accountId: first,
      dayNo: 4,
      points: 1000,
      handedAt: IN_WINDOW,
      handedPoints: 1000,
      projectId,
    });
    await makeCell({ accountId: second, dayNo: 5, points: 400 });

    const traffic = await trafficStats(OWNER, NOW);
    const bonus = await operationalBonusStats(OWNER, NOW);

    // Выдача — одна и та же цифра в обоих блоках.
    expect(traffic.handed).toBe(bonus.handed);
    expect(traffic.handedPoints).toBe(bonus.handedPoints);
    expect(traffic.handed).toBe(1);
    expect(traffic.handedPoints).toBe(1000);
    // Остаток — тоже один и тот же: наши клетки, которые мы ещё не отдали.
    expect(traffic.balancePoints).toBe(bonus.stockPoints);
    expect(traffic.balanceAccounts).toBe(bonus.stockAccounts);
    expect(traffic.balancePoints).toBe(400);
    expect(traffic.balanceAccounts).toBe(1);
  });

  it('выдача — не расход: расход — это сгоревшие очки', async () => {
    const projectId = await makeProject('Мозг');
    const accountId = await makeAccount('Работающий');
    // Аккаунт отдан комнате, но сигнала о работе не было: очки ещё не сгорели.
    await makeCell({
      accountId,
      dayNo: 4,
      points: 1000,
      handedAt: IN_WINDOW,
      handedPoints: 1000,
      projectId,
    });

    const before = await trafficStats(OWNER, NOW);
    // Выдача состоялась, расхода — нет: это разные вещи.
    expect(before.handed).toBe(1);
    expect(before.spent).toBe(0);
    expect(before.spentPoints).toBe(0);

    // Потребитель отработал на аккаунте — очки клетки сгорели.
    await refs.current!
      .update(accountsDailyBonus)
      .set({ spentAt: IN_WINDOW, spentPoints: 1000, spentBy: 'consumer' })
      .where(eq(accountsDailyBonus.accountId, accountId));

    const after = await trafficStats(OWNER, NOW);
    expect(after.spent).toBe(1);
    expect(after.spentPoints).toBe(1000);
  });
});

describe('запись фактического списания (промт КАРМАНА #458)', () => {
  it('потребитель сжёг клетку, которую мы отдали комнате — и повтор не списывает дважды', async () => {
    const projectId = await makeProject('Мозг');
    const accountId = await makeAccount('Работающий');
    await makeCell({
      accountId,
      dayNo: 4,
      points: 1000,
      handedAt: IN_WINDOW,
      handedPoints: 1000,
      projectId,
    });

    expect(await markCellSpent({ accountId, by: 'consumer', at: new Date(IN_WINDOW) })).toBe(true);
    const [row] = await refs.current!
      .select()
      .from(accountsDailyBonus)
      .where(eq(accountsDailyBonus.accountId, accountId));
    expect(row!.spentAt).not.toBeNull();
    expect(new Date(row!.spentAt!).toISOString()).toBe(IN_WINDOW);
    expect(row!.spentPoints).toBe(1000);
    expect(row!.spentBy).toBe('consumer');

    // Идемпотентно: клетка, уже помеченная сгоревшей, второй раз не помечается.
    expect(await markCellSpent({ accountId, by: 'consumer', at: new Date(IN_WINDOW) })).toBe(false);
  });

  it('владелец сжёг клетку, которую мы забрали и не отдали комнате', async () => {
    const accountId = await makeAccount('Свой');
    await makeCell({ accountId, dayNo: 5, points: 400 });

    expect(await markCellSpent({ accountId, by: 'owner', at: new Date(IN_WINDOW) })).toBe(true);
    const [row] = await refs.current!
      .select()
      .from(accountsDailyBonus)
      .where(eq(accountsDailyBonus.accountId, accountId));
    expect(row!.spentBy).toBe('owner');
    expect(row!.spentPoints).toBe(400);
  });

  it('выдачу владельцу потребитель не списывает — это не его клетка', async () => {
    const accountId = await makeAccount('Выдан владельцу');
    await makeCell({
      accountId,
      dayNo: 4,
      points: 400,
      handedAt: IN_WINDOW,
      handedPoints: 400,
      projectId: null,
    });

    expect(await markCellSpent({ accountId, by: 'consumer', at: new Date(IN_WINDOW) })).toBe(false);
  });
});
