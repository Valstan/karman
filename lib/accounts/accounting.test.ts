import { describe, expect, it } from 'vitest';
import {
  buildAccountingReport,
  classifyCell,
  fillDaySeries,
  handedProjectRows,
  operationalDayKey,
  spendProjectRows,
  type LedgerCell,
} from '@/lib/accounts/accounting';

/**
 * Гейт единого источника правды (промт КАРМАНА #458).
 *
 * Заказ владельца: «в одном месте одно показывает, в другом месте совсем другие цифры
 * по таким же позициям… Мне надо знать, сколько аккаунтов тратится в день, какие
 * аккаунты тратятся и по сколько очков на них».
 *
 * Критерии приёмки, которые закрывает этот файл:
 *
 * - **(а)** цифры из двух разных мест совпадают;
 * - **(б)** день с нулём отличается от «нет данных»;
 * - **(в)** сутки не считаются дважды на границе 00:00–03:00 МСК;
 * - **(г)** сумма по аккаунтам равна итогу за день.
 *
 * Модуль чистый (считает по строкам леджера, ничего не зная о БД), поэтому здесь
 * нет ни базы, ни сети: проверяются ПРАВИЛА, по которым живут все экраны.
 */

/**
 * Момент забора в UTC.
 *
 * МСК = UTC+3, поэтому:
 *
 * - `05:00Z` → 08:00 МСК — забор утреннего обхода (смена суток прошла);
 * - `01:00Z` → 04:00 МСК — забор в ночном окне (сутки ещё вчерашние).
 */
const MORNING = '2026-11-30T05:00:00.000Z';
const NIGHT = '2026-12-01T01:00:00.000Z';

/** Строка леджера с заполненными значениями по умолчанию. */
function cell(over: Partial<LedgerCell> & { id: number; accountId: number }): LedgerCell {
  return {
    cell: 3,
    points: 400,
    claimResult: 1,
    claimedAt: MORNING,
    handedAt: null,
    handedPoints: null,
    projectId: null,
    spentAt: null,
    spentPoints: null,
    spentBy: null,
    ...over,
  };
}

describe('граница суток: одно правило, 05:00 → 05:00 МСК', () => {
  it('до 05:00 МСК сутки вчерашние, с 05:00 — сегодняшние', () => {
    expect(operationalDayKey('2026-12-01T01:59:59.000Z')).toBe('2026-11-30'); // 04:59 МСК
    expect(operationalDayKey('2026-12-01T02:00:00.000Z')).toBe('2026-12-01'); // 05:00 МСК
  });

  it('забор в ночном окне относится к ПРЕДЫДУЩИМ суткам, а не к календарной дате', () => {
    const report = buildAccountingReport(
      [cell({ id: 1, accountId: 1, claimedAt: NIGHT, points: 1000 })],
      new Date('2026-12-01T03:00:00.000Z'),
    );
    // Спросили в 06:00 МСК — «сегодня» 01.12, а забор был в 04:00 МСК 01.12,
    // то есть в сутках 30.11.
    expect(report.today).toBe('2026-12-01');
    expect(report.days.map((day) => day.day)).toEqual(['2026-11-30', '2026-12-01']);
    expect(report.days[0]!.collectedPoints).toBe(1000);
    expect(report.days[1]!.collectedPoints).toBe(0);
  });
});

describe('(в) сутки не считаются дважды на границе 00:00–03:00 МСК', () => {
  // Две клетки ОДНОГО аккаунта в одних операционных сутках: утренний забор
  // 08:00 МСК 30.11 и забор потребителя 04:00 МСК 01.12. На проде таких пар
  // 74 (живая проба 01.12.2026) — их нельзя схлопывать в одну строку.
  const cells: LedgerCell[] = [
    cell({
      id: 1,
      accountId: 7,
      claimedAt: MORNING,
      handedAt: '2026-11-30T05:30:00.000Z',
      handedPoints: 400,
      projectId: 3,
      spentAt: '2026-11-30T06:00:00.000Z',
      spentPoints: 400,
      spentBy: 'consumer',
    }),
    cell({
      id: 2,
      accountId: 7,
      cell: 4,
      points: 1000,
      claimedAt: NIGHT,
      handedAt: '2026-12-01T01:10:00.000Z',
      handedPoints: 1000,
      projectId: 3,
      spentAt: '2026-12-01T01:30:00.000Z',
      spentPoints: 1000,
      spentBy: 'consumer',
    }),
  ];

  const report = buildAccountingReport(cells, new Date('2026-12-01T03:00:00.000Z'));

  it('обе клетки попадают в одни сутки и обе считаются', () => {
    const day = report.days.find((item) => item.day === '2026-11-30')!;
    expect(day.day).toBe('2026-11-30');
    expect(day.spent).toBe(2);
    expect(day.spentPoints).toBe(1400);
  });

  it('аккаунт при этом считается один раз — по нему, а не по клеткам', () => {
    expect(report.days.find((item) => item.day === '2026-11-30')!.spentAccounts).toBe(1);
    expect(report.totals.spentAccounts).toBe(1);
    expect(report.totals.spent).toBe(2);
  });

  it('тот же забор не попадает в чужой день', () => {
    // 01.12 — нулевой день: обе клетки остались в сутках 30.11, ни одна не
    // посчитана второй раз.
    const next = report.days.find((item) => item.day === '2026-12-01')!;
    expect(next.collected).toBe(0);
    expect(next.spent).toBe(0);
    expect(next.spentPoints).toBe(0);
  });
});

describe('(б) день с нулём отличается от «нет данных»', () => {
  const cells: LedgerCell[] = [
    cell({ id: 1, accountId: 1, claimedAt: '2026-11-28T05:00:00.000Z' }),
    cell({ id: 2, accountId: 2, claimedAt: '2026-11-30T05:00:00.000Z' }),
  ];

  const report = buildAccountingReport(cells, new Date('2026-11-30T06:00:00.000Z'));

  it('пустой день внутри ряда есть и равен нулю', () => {
    const days = report.days.map((day) => day.day);
    expect(days).toEqual(['2026-11-28', '2026-11-29', '2026-11-30']);
    const empty = report.days.find((day) => day.day === '2026-11-29')!;
    expect(empty.collected).toBe(0);
    expect(empty.collectedPoints).toBe(0);
    expect(empty.spentPoints).toBe(0);
  });

  it('дни ДО первого дня с данными в ряд не входят — там «нет данных», а не ноль', () => {
    expect(report.firstDay).toBe('2026-11-28');
    expect(report.days.map((day) => day.day)).not.toContain('2026-11-27');
  });

  it('fillDaySeries то же самое: ноль внутри, пусто снаружи', () => {
    const series = fillDaySeries(report.days, '2026-11-29', '2026-12-01');
    expect(series.map((day) => day.day)).toEqual(['2026-11-29', '2026-11-30', '2026-12-01']);
    expect(series[0]!.spentPoints).toBe(0);
    expect(series[2]!.spentPoints).toBe(0);
  });
});

describe('(г) сумма по аккаунтам равна итогу за день', () => {
  const cells: LedgerCell[] = [
    cell({
      id: 1,
      accountId: 10,
      claimedAt: MORNING,
      handedAt: '2026-11-30T05:30:00.000Z',
      handedPoints: 400,
      projectId: 3,
      spentAt: '2026-11-30T06:00:00.000Z',
      spentPoints: 400,
      spentBy: 'consumer',
    }),
    cell({
      id: 2,
      accountId: 11,
      cell: 4,
      points: 1000,
      claimedAt: MORNING,
      handedAt: '2026-11-30T05:40:00.000Z',
      handedPoints: 1000,
      projectId: 4,
      spentAt: '2026-11-30T07:00:00.000Z',
      spentPoints: 1000,
      spentBy: 'consumer',
    }),
    cell({
      id: 3,
      accountId: 12,
      cell: 5,
      points: 400,
      claimedAt: MORNING,
      handedAt: '2026-11-30T05:50:00.000Z',
      handedPoints: 400,
      projectId: null,
      spentAt: '2026-11-30T08:00:00.000Z',
      spentPoints: 400,
      spentBy: 'owner',
    }),
  ];

  const report = buildAccountingReport(cells, new Date('2026-11-30T09:00:00.000Z'));

  it('построчные строки расхода дают тот же итог, что и день', () => {
    const day = report.days.find((item) => item.day === '2026-11-30')!;
    const rows = report.spendRows.filter((row) => row.day === '2026-11-30');
    expect(rows).toHaveLength(day.spent);
    expect(rows.reduce((sum, row) => sum + row.points, 0)).toBe(day.spentPoints);
    expect(new Set(rows.map((row) => row.accountId)).size).toBe(day.spentAccounts);
    expect(day.spentPoints).toBe(1800);
    expect(day.spent).toBe(3);
    expect(day.spentAccounts).toBe(3);
  });

  it('итог за период равен сумме по дням', () => {
    const byDays = report.days.reduce((sum, day) => sum + day.spentPoints, 0);
    expect(report.totals.spentPoints).toBe(byDays);
    expect(report.totals.spentPoints).toBe(
      report.spendRows.reduce((sum, row) => sum + row.points, 0),
    );
  });

  it('сумма по аккаунтам равна итогу: ни одна клетка не потерялась и не задвоилась', () => {
    const byAccount = new Map<number, number>();
    for (const row of report.spendRows) {
      byAccount.set(row.accountId, (byAccount.get(row.accountId) ?? 0) + row.points);
    }
    expect([...byAccount.entries()].sort((a, b) => a[0] - b[0])).toEqual([
      [10, 400],
      [11, 1000],
      [12, 400],
    ]);
    expect([...byAccount.values()].reduce((sum, points) => sum + points, 0)).toBe(
      report.totals.spentPoints,
    );
  });
});

describe('(а) цифры из двух разных мест совпадают', () => {
  const cells: LedgerCell[] = [
    cell({
      id: 1,
      accountId: 10,
      claimedAt: MORNING,
      handedAt: '2026-11-30T05:30:00.000Z',
      handedPoints: 400,
      projectId: 3,
      spentAt: '2026-11-30T06:00:00.000Z',
      spentPoints: 400,
      spentBy: 'consumer',
    }),
    cell({
      id: 2,
      accountId: 11,
      cell: 4,
      points: 1000,
      claimedAt: MORNING,
      handedAt: '2026-11-30T05:40:00.000Z',
      handedPoints: 1000,
      projectId: 4,
      spentAt: '2026-11-30T07:00:00.000Z',
      spentPoints: 1000,
      spentBy: 'consumer',
    }),
    // Наша клетка, которую мы ещё НЕ отдали: она в банке.
    cell({ id: 3, accountId: 12, cell: 5, points: 400, claimedAt: MORNING }),
  ];

  const report = buildAccountingReport(cells, new Date('2026-11-30T09:00:00.000Z'));
  const names = new Map([
    [3, 'Мозг'],
    [4, 'Сарафан'],
  ]);

  it('свод по проектам из строк расхода даёт ту же сумму, что и итог за день', () => {
    const rows = spendProjectRows(report.spendRows, (id) => names.get(id) ?? null);
    const sum = rows.reduce((total, row) => total + row.tokens, 0);
    const day = report.days.find((item) => item.day === '2026-11-30')!;
    expect(sum).toBe(day.spentPoints);
    expect(sum).toBe(report.totals.spentPoints);
  });

  it('выдача по проектам сходится с дневным рядом', () => {
    const rows = handedProjectRows(cells.map(classifyCell), (id) => names.get(id) ?? null);
    const sum = rows.reduce((total, row) => total + row.tokens, 0);
    const day = report.days.find((item) => item.day === '2026-11-30')!;
    expect(sum).toBe(day.handedPoints);
    expect(rows).toHaveLength(day.handed);
  });

  it('остаток по аккаунтам сходится с суммой по клеткам', () => {
    // Остаток — независимая прикидка: наши клетки, которые мы ещё не отдали.
    const bank = cells
      .filter((item) => item.claimResult === 1 && item.handedAt === null && item.spentAt === null)
      .reduce((sum, item) => sum + item.points, 0);
    expect(report.balance.points).toBe(bank);
    expect(report.balance.cells).toBe(1);
    expect(report.balance.accounts).toBe(1);
  });
});

describe('остаток и расход разведены по разным вещам', () => {
  it('отданная клетка — это «в работе», а не банк и не расход', () => {
    const report = buildAccountingReport(
      [
        cell({
          id: 1,
          accountId: 1,
          handedAt: '2026-11-30T05:30:00.000Z',
          handedPoints: 400,
          projectId: 3,
        }),
        cell({ id: 2, accountId: 2, points: 1000, claimedAt: '2026-11-30T05:00:00.000Z' }),
      ],
      new Date('2026-11-30T09:00:00.000Z'),
    );
    // В банке — только неотданная наша клетка.
    expect(report.balance.points).toBe(1000);
    expect(report.balance.cells).toBe(1);
    // Отданная клетка — «в работе»: очки ушли, но сгорание не зафиксировано.
    expect(report.balance.inWorkPoints).toBe(400);
    expect(report.balance.inWorkCells).toBe(1);
    // И расхода пока нет: никто не сообщил, что очки сгорели.
    expect(report.totals.spent).toBe(0);
    expect(report.totals.spentPoints).toBe(0);
  });

  it('чужая клетка (забрал потребитель) — не наш остаток и не наш расход', () => {
    const report = buildAccountingReport(
      [
        cell({
          id: 1,
          accountId: 1,
          claimResult: 2,
          points: 1000,
          claimedAt: '2026-11-30T05:00:00.000Z',
        }),
      ],
      new Date('2026-11-30T09:00:00.000Z'),
    );
    expect(report.balance.points).toBe(0);
    expect(report.totals.spentPoints).toBe(0);
    // Но видно отдельной строкой: клетку забрал потребитель мимо нас.
    expect(report.days[0]!.consumerClaimed).toBe(1);
    expect(report.days[0]!.consumerClaimedPoints).toBe(1000);
  });

  /**
   * Забор, который НЕ состоялся (вендор не ответил) — третье состояние.
   *
   * Живой случай 15.12: сбой вендора писал в леджер `claim_result = 0`, а учёт
   * считал любое «не 1» как «клетку забрал потребитель». Страница показывала
   * «мимо нас: 36 клеток» там, где вендор просто лежал, и владелец не мог
   * понять, куда делись очки.
   *
   * Теперь: ни «забрали мы», ни «мимо нас» — отдельный счёт, остаток неизвестен,
   * в банк такие клетки не кладутся.
   */
  it('забор не состоялся (вендор не ответил) — не наш, не мимо нас', () => {
    const report = buildAccountingReport(
      [
        cell({
          id: 1,
          accountId: 1,
          claimResult: 0,
          points: 0,
          claimedAt: '2026-11-30T05:00:00.000Z',
        }),
      ],
      new Date('2026-11-30T09:00:00.000Z'),
    );
    const day = report.days[0]!;
    expect(day.collected).toBe(0);
    expect(day.consumerClaimed).toBe(0);
    expect(day.failed).toBe(1);
    // Обойдён — но клетку не забрали: «обошли» шире, чем «забрали».
    expect(day.visitedAccounts).toBe(1);
    expect(day.claimedAccounts).toBe(0);
    // Остаток неизвестен — в банк такая клетка не идёт.
    expect(report.balance.points).toBe(0);
    expect(report.balance.cells).toBe(0);
  });

  it('разбор клетки различает «забрали мы», «забрал потребитель» и «забора не было»', () => {
    expect(classifyCell(cell({ id: 1, accountId: 1, claimResult: 1 })).ours).toBe(true);
    expect(classifyCell(cell({ id: 2, accountId: 1, claimResult: 1 })).failed).toBe(false);
    expect(classifyCell(cell({ id: 3, accountId: 1, claimResult: 2 })).ours).toBe(false);
    expect(classifyCell(cell({ id: 4, accountId: 1, claimResult: 2 })).failed).toBe(false);
    expect(classifyCell(cell({ id: 5, accountId: 1, claimResult: 0 })).ours).toBe(false);
    expect(classifyCell(cell({ id: 6, accountId: 1, claimResult: 0 })).failed).toBe(true);
  });
});
