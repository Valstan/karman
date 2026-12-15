import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import { accountsAccount, accountsDailyBonus, accountsProject } from '@/lib/db/schema';
import type { SessionUser } from '@/lib/auth/rbac';
import { trafficStats } from '@/lib/services/minimax-traffic';

/**
 * Гейт блока «Текучка» (заказ владельца 23.11, переписан 01.12.2026 по промту
 * КАРМАНА #458).
 *
 * **Потрачено — это расход очков, а не число активаций.** Блок читает ОДИН
 * источник — леджер `accounts_daily_bonus`; журнал активаций и аудит комнат
 * числами не считают (иначе они были бы вторым источником правды).
 *
 * Проверяется на настоящей схеме (pglite + наши миграции): операционные сутки
 * 05:00→05:00 МСК и леджер бонусов.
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
const BEFORE_WINDOW = '2026-11-22T05:00:00.000Z';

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

describe('блок «Текучка»', () => {
  it('пустая база — нули, а не ошибка', async () => {
    const stats = await trafficStats(OWNER, NOW);
    expect(stats.total).toBe(0);
    expect(stats.spent).toBe(0);
    expect(stats.spentPoints).toBe(0);
    expect(stats.handed).toBe(0);
    expect(stats.consumerTaken).toBe(0);
    expect(stats.manual).toBe(0);
    expect(stats.balancePoints).toBe(0);
    expect(stats.recent).toEqual([]);
    expect(stats.label).toBe('23.11 → 24.11');
  });

  it('потрачено — это СГОРЕВШИЕ очки, а не число выдач', async () => {
    const first = await makeAccount('Матрица РМЗ — 1');
    const second = await makeAccount('Матрица РМЗ — 2');

    // Выдали 1000 очков, и потребитель на них поработал — очки сгорели.
    await makeCell({
      accountId: first,
      dayNo: 7,
      points: 1000,
      handedAt: IN_WINDOW,
      handedPoints: 1000,
      spentAt: IN_WINDOW,
      spentPoints: 1000,
      spentBy: 'consumer',
    });
    // Выдали, но сгорание не зафиксировано — это «в работе», не расход.
    await makeCell({
      accountId: second,
      dayNo: 3,
      points: 400,
      handedAt: IN_WINDOW,
      handedPoints: 400,
    });

    const stats = await trafficStats(OWNER, NOW);
    expect(stats.handed).toBe(2);
    expect(stats.handedPoints).toBe(1400);
    expect(stats.spent).toBe(1);
    expect(stats.spentPoints).toBe(1000);
    expect(stats.inWorkAccounts).toBe(1);
    expect(stats.inWorkCells).toBe(1);
  });

  it('клетка, забранная потребителем мимо нас, — отдельная группа', async () => {
    const third = await makeAccount('Матрица РМЗ — 3');
    await makeCell({
      accountId: third,
      dayNo: 3,
      points: 400,
      claimResult: 2,
      handedAt: null,
    });

    const stats = await trafficStats(OWNER, NOW);
    expect(stats.consumerTaken).toBe(1);
    expect(stats.handed).toBe(0);
  });

  /**
   * Забор, который НЕ состоялся (вендор не ответил), — не «мимо нас».
   *
   * Живой случай 15.12: 36 строк «забора не удалось» шли в «мимо нас», и
   * владелец видел «клетку забрал потребитель» там, где вендор просто лежал.
   * Теперь это отдельное число, а очки в банк такие клетки не кладут.
   */
  it('забор не состоялся (вендор не ответил) — не «мимо нас», а отдельный счёт', async () => {
    const fourth = await makeAccount('Матрица РМЗ — 4');
    await makeCell({
      accountId: fourth,
      dayNo: 0,
      points: 0,
      claimResult: 0,
      handedAt: null,
    });

    const stats = await trafficStats(OWNER, NOW);
    expect(stats.consumerTaken).toBe(0);
    expect(stats.failed).toBe(1);
    expect(stats.balancePoints).toBe(0);
  });

  it('выдача вчера за окном суток не считается', async () => {
    const second = await makeAccount('Матрица РМЗ — 2');
    await makeCell({
      accountId: second,
      dayNo: 3,
      points: 400,
      claimedAt: BEFORE_WINDOW,
      handedAt: BEFORE_WINDOW,
      handedPoints: 400,
    });

    const stats = await trafficStats(OWNER, NOW);
    expect(stats.handed).toBe(0);
    expect(stats.handedPoints).toBe(0);
  });

  it('остаток — очки в банке: наши клетки, которые мы не отдали', async () => {
    const bank = await makeAccount('В банке');
    await makeCell({ accountId: bank, dayNo: 4, points: 1000 });

    const stats = await trafficStats(OWNER, NOW);
    expect(stats.balancePoints).toBe(1000);
    expect(stats.balanceAccounts).toBe(1);
  });

  it('последние выдачи берутся из леджера: кому и сколько очков', async () => {
    const account = await makeAccount('Матрица РМЗ — 1');
    const room = await makeProject('brain');
    await makeCell({
      accountId: account,
      dayNo: 7,
      points: 1000,
      handedAt: IN_WINDOW,
      handedPoints: 1000,
      projectId: room,
    });

    const stats = await trafficStats(OWNER, NOW);
    expect(stats.recent).toHaveLength(1);
    const issue = stats.recent[0]!;
    expect(issue.accountId).toBe(account);
    expect(issue.room).toBe('brain');
    expect(issue.points).toBe(1000);
    expect(issue.owner).toBe(false);
  });

  it('выдача владельца (кнопка «Выдать аккаунт») попадает в список', async () => {
    const account = await makeAccount('Матрица РМЗ — 1');
    await makeCell({
      accountId: account,
      dayNo: 7,
      points: 1000,
      handedAt: IN_WINDOW,
      handedPoints: 1000,
    });

    const stats = await trafficStats(OWNER, NOW);
    expect(stats.recent).toHaveLength(1);
    expect(stats.recent[0]!.owner).toBe(true);
    expect(stats.recent[0]!.points).toBe(1000);
    expect(stats.recent[0]!.title).toBe('Матрица РМЗ — 1');
    // Выдача владельцу — его программирование, а не расход комнаты.
    expect(stats.manual).toBe(1);
  });

  it('в списке — свежие сверху, и их не больше десяти', async () => {
    for (let i = 0; i < 12; i += 1) {
      const account = await makeAccount(`Матрица РМЗ — ${i}`);
      await makeCell({
        accountId: account,
        dayNo: 7,
        points: 400,
        handedAt: new Date(Date.parse(IN_WINDOW) + i * 60_000).toISOString(),
        handedPoints: 400,
      });
    }

    const stats = await trafficStats(OWNER, NOW);
    expect(stats.recent).toHaveLength(10);
    const times = stats.recent.map((issue) => issue.at);
    expect([...times].sort().reverse()).toEqual(times);
  });
});
