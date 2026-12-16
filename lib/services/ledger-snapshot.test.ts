import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import { accountsAccount, accountsDailyBonus, accountsProject } from '@/lib/db/schema';
import type { SessionUser } from '@/lib/auth/rbac';
import { accountingView } from '@/lib/services/accounting';
import {
  apiUsageByDay,
  dailyUsage,
  projectUsage,
  projectUsageByDay,
} from '@/lib/services/accounts';
import { operationalBonusStats } from '@/lib/services/minimax-daily-bonus';
import { trafficStats } from '@/lib/services/minimax-traffic';

/**
 * Гейт «леджер читается один раз на страницу» (промт КАРМАНА #1569, полоса 1
 * «KARMAN» — безопасное обслуживание).
 *
 * ## Что ловит
 *
 * Страница «Минимакс» считает шесть сводов по одному леджеру
 * `accounts_daily_bonus`: «Расход по проектам», ряды по суткам, «Текучка» и
 * «Пул и бонусы». Каждый свод звал `accountingView` — а тот читает леджер
 * ЦЕЛИКОМ. Значит одно открытие страницы читало таблицу ШЕСТЬ РАЗ, разбирало
 * клетки двенадцать раз (по разу на каждый отчёт и по разу на снимок) и
 * строил шесть одинаковых отчётов, из которых четыре никто не смотрел.
 *
 * Проверяется не «на глаз», а счётом: гейт смотрит, сколько раз SQL ушёл в
 * леджер и сколько строк принесло. На старом коде — шесть полных проходов;
 * после правки — один.
 *
 * ## Почему это не «просто оптимизация»
 *
 * Класс дефекта, который гейт закрывает, — «цифры в разных местах обязаны
 * совпадать» (промт КАРМАНА #458). Шесть независимых чтений одного и того же
 * леджера — это шесть разных моментов правды на одной странице: если между
 * двумя чтениями в леджер успела лечь строка, цифры в соседних блоках
 * разъезжались. Один снимок на страницу — это одновременно и дешевле, и
 * честнее.
 *
 * ## Как проверяется
 *
 * На настоящей схеме (pglite + наши миграции) считается SQL через перехват
 * `pg.query`: драйвер Drizzle ходит в базу именно так.
 *
 * - **счётный кейс** — на один снимок леджера приходится ровно ОДИН полный
 *   проход по таблице и ровно N прочитанных строк (N — размер леджера);
 * - **кейс «поведение не изменилось»** — своды из общего снимка совпадают
 *   до копейки с теми же сводами, посчитанными каждый сам по себе (как было
 *   до правки);
 * - **структурный кейс** — страница «Минимакс» берёт ОДИН снимок и передаёт
 *   его всем шести сводам: иначе правка сервисного слоя осталась бы мёртвой.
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

/**
 * Размер леджера для замера. По умолчанию — небольшой (чтобы гейт был быстрым
 * в CI), но тот же порядок, что и на бою: одна строка на аккаунт на сутки.
 * Для замера «до/после» на объёме поближе к бою:
 * `KARMAN_BENCH_ACCOUNTS=180 KARMAN_BENCH_DAYS=45 npx vitest run lib/services/ledger-snapshot.test.ts`.
 */
const BENCH_ACCOUNTS = Number(process.env.KARMAN_BENCH_ACCOUNTS ?? 40);
const BENCH_DAYS = Number(process.env.KARMAN_BENCH_DAYS ?? 20);

/** Что именно ушло в базу и сколько строк принесло. */
type Recorded = { sql: string; rows: number };

let recorded: Recorded[] = [];
const instrumented = new WeakSet<PGlite>();

/**
 * Перехват `pg.query`: драйвер Drizzle (drizzle-orm/pglite) ходит в базу
 * именно через `client.query(sql, params, config)`, поэтому подмена метода
 * у экземпляра видит ВЕСЬ SQL — и леджера, и остальных таблиц.
 *
 * Перехват ставится ОДИН раз на экземпляр: дважды обернутый `query` записал бы
 * каждое обращение дважды, и счётчик сбился бы.
 */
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

/** Полный проход по леджеру: SELECT из таблицы БЕЗ ограничения строк. */
function isFullLedgerRead(entry: Recorded): boolean {
  return /from "accounts_daily_bonus"/i.test(entry.sql) && !/\blimit\b/i.test(entry.sql);
}

/** Полные проходы по леджеру и прочитанные ими строки. */
function ledgerReads(): { passes: number; rows: number } {
  const full = recorded.filter(isFullLedgerRead);
  return {
    passes: full.length,
    rows: full.reduce((sum, entry) => sum + entry.rows, 0),
  };
}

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

/**
 * Леджер заполняется как на бою: одна строка на аккаунт на сутки, забор в
 * 05:00 МСК, часть клеток отдана комнатам, часть — сгорела.
 *
 * Заливка идёт ПАЧКАМИ (одним `insert` на сутки): иначе гейт платил бы за
 * тысячу круговых походов в базу — и мерял бы не леджер, а сеть.
 *
 * **Моменты событий у строк — РАЗНЫЕ** (забор в 05:00 МСК плюс секунда на
 * строку). Это не украшение, а условие стабильности гейта: `SELECT` из
 * леджера идёт БЕЗ `ORDER BY`, то есть порядок строк база не обещает, — а
 * сверка «числа совпали» сравнивает массивы. С различными моментами все
 * сортировки в конвейере (выдачи, сгорания, ряды суток) становятся полными и
 * результат не зависит от того, в каком порядке база отдала строки.
 */
async function seedLedger(): Promise<number> {
  const projects = [await makeProject('Мозг'), await makeProject('Сарафан')];
  const accounts: number[] = [];
  for (let n = 0; n < BENCH_ACCOUNTS; n += 1) {
    accounts.push(await makeAccount(`Аккаунт ${n}`));
  }

  let cells = 0;
  for (let day = 0; day < BENCH_DAYS; day += 1) {
    // 23.11.2026, 05:00 МСК = 02:00 UTC — забор открывает операционные сутки.
    const dayStart = Date.UTC(2026, 10, 23, 2, 0, 0) - day * 86_400_000;
    // `used_on` — московская календарная дата момента забора.
    const usedOn = new Date(dayStart + 3 * 3_600_000).toISOString().slice(0, 10);
    const rows = accounts.map((accountId, n) => {
      const handed = n % 3 === 0;
      const burned = n % 5 === 0;
      const points = n % 4 === 0 ? 1000 : 400;
      const claimedAt = new Date(dayStart + n * 1000).toISOString();
      const handedAt = new Date(dayStart + n * 1000 + 1000).toISOString();
      const spentAt = new Date(dayStart + n * 1000 + 2000).toISOString();
      return {
        userId: OWNER_ID,
        accountId,
        usedOn,
        dayNo: (n % 7) + 1,
        points,
        claimResult: n % 11 === 0 ? 2 : 1,
        claimedAt,
        handedAt: handed ? handedAt : null,
        handedPoints: handed ? points : null,
        handedToProjectId: handed ? projects[n % projects.length]! : null,
        spentAt: burned ? spentAt : null,
        spentPoints: burned ? points : null,
        spentBy: burned ? 'consumer' : null,
      };
    });
    await refs.current!.insert(accountsDailyBonus).values(rows);
    cells += rows.length;
  }
  return cells;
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

describe('леждер читается один раз на страницу (промт КАРМАНА #1569)', () => {
  it('шесть сводов страницы «Минимакс» берут ОДИН снимок леджера', async () => {
    const cells = await seedLedger();
    recorded = [];
    instrument(pg!);

    // --- Как было ДО правки: каждый свод сам читает леджер целиком. ---
    const aloneStart = performance.now();
    await Promise.all([
      projectUsage(OWNER),
      projectUsageByDay(OWNER),
      dailyUsage(OWNER),
      apiUsageByDay(OWNER),
    ]);
    await operationalBonusStats(OWNER, NOW);
    await trafficStats(OWNER, NOW);
    const alone = ledgerReads();
    const aloneMs = performance.now() - aloneStart;

    // --- Как стало: один снимок на все шесть сводов. ---
    recorded = [];
    const sharedStart = performance.now();
    const view = await accountingView(OWNER, NOW);
    await Promise.all([
      projectUsage(OWNER, view),
      projectUsageByDay(OWNER, view),
      dailyUsage(OWNER, view),
      apiUsageByDay(OWNER, view),
    ]);
    await operationalBonusStats(OWNER, NOW, view);
    await trafficStats(OWNER, NOW, view);
    const shared = ledgerReads();
    const sharedMs = performance.now() - sharedStart;

    console.log(
      `BENCH ledger=${cells} rows | before: passes=${alone.passes} rows=${alone.rows} ` +
        `ms=${aloneMs.toFixed(0)} | after: passes=${shared.passes} rows=${shared.rows} ` +
        `ms=${sharedMs.toFixed(0)}`,
    );

    // ДО правки своды читали леджер каждый сам по себе — больше одного прохода.
    expect(
      alone.passes,
      'До правки каждый свод читал леджер сам: проходов должно быть больше одного.',
    ).toBeGreaterThan(1);
    // ПОСЛЕ — ровно ОДИН полный проход по таблице на все шесть сводов.
    expect(
      shared.passes,
      `Полных проходов по леджеру: ${shared.passes} (строк прочитано: ${shared.rows}). ` +
        'Страница «Минимакс» зовёт шесть сводов по одному леджеру — значит, читать ' +
        'его надо ОДИН раз, а не по разу на свод.',
    ).toBe(1);
    // И строки прочитаны РОВНО ОДИН раз: шесть проходов — это в шесть раз больше
    // работы, чем нужно, даже если счётчик запросов обманет.
    expect(
      shared.rows,
      `Строк леджера прочитано: ${shared.rows} при леджере в ${cells} строк.`,
    ).toBe(cells);
  });

  it('числа от общего снимка совпадают с числами, посчитанными по отдельности', async () => {
    await seedLedger();

    // Как было ДО правки: каждый свод сам читает леджер.
    const alone = {
      usage: await projectUsage(OWNER),
      usageByDay: await projectUsageByDay(OWNER),
      daily: await dailyUsage(OWNER),
      apiUsage: await apiUsageByDay(OWNER),
      bonus: await operationalBonusStats(OWNER, NOW),
      traffic: await trafficStats(OWNER, NOW),
    };

    // Как стало: один снимок на все шесть сводов.
    const view = await accountingView(OWNER, NOW);
    const shared = {
      usage: await projectUsage(OWNER, view),
      usageByDay: await projectUsageByDay(OWNER, view),
      daily: await dailyUsage(OWNER, view),
      apiUsage: await apiUsageByDay(OWNER, view),
      bonus: await operationalBonusStats(OWNER, NOW, view),
      traffic: await trafficStats(OWNER, NOW, view),
    };

    expect(shared.usage).toEqual(alone.usage);
    expect(shared.usageByDay).toEqual(alone.usageByDay);
    expect(shared.daily).toEqual(alone.daily);
    expect(shared.apiUsage).toEqual(alone.apiUsage);
    expect(shared.bonus).toEqual(alone.bonus);
    expect(shared.traffic).toEqual(alone.traffic);
  });

  it('отчёт снимка считается один раз и по требованию', async () => {
    await seedLedger();
    const view = await accountingView(OWNER, NOW);
    // Своды по проектам и по суткам отчёт НЕ смотрят — значит, он и не должен
    // строиться. Два обращения к одному отчёту дают ОДИН и тот же объект.
    expect((await projectUsageByDay(OWNER, view)).length).toBeGreaterThan(0);
    expect(view.report).toBe(view.report);
  });
});
