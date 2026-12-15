import { describe, expect, it } from 'vitest';
import { poolBonusLines, type BonusStatsView } from '@/lib/accounts/pool-stats';
import { plural } from '@/lib/format';

/**
 * Гейт текста блока «Пул и бонусы» (заказ владельца 21.11, правка 15.12).
 *
 * «Все равно не понимаю эту статистику, каша малаша, одна строка про одно
 * говорит, вторая ей противоречит… Надо доработать переработать статистику,
 * ничего не понимаю где тут правда».
 *
 * Значит, под гейтом не только числа (это `minimax-daily-bonus.test.ts`), но и
 * ТЕКСТ: как называется каждое число и в каком порядке строки идут. Здесь —
 * настоящие числа с прода за 21.11 (срез 16:00 МСК).
 *
 * Правка 15.12 (живой разбор страницы): подписи перестали называть одно и то же
 * разными словами, а четыре числа пула разведены по РАЗНЫМ правилам — каждое
 * со своим пояснением, иначе «0 не заняты» рядом с «178 с целыми очками»
 * читается как противоречие, которого нет.
 */
describe('текст блока «Пул и бонусы»', () => {
  /**
   * `toLocaleString('ru-RU')` разделяет разряды НЕРАЗРЫВНЫМ пробелом — в тесте
   * сравниваем по обычному, иначе ожидания нечитаемы.
   */
  function plain(text: string): string {
    return text.replace(/\u00a0/g, ' ');
  }

  /** Живые числа с прода, 21.11 (окно 05:00 → 05:00 МСК). */
  const stats: BonusStatsView = {
    label: '21.11 → 22.11',
    firstDay: '2026-11-18',
    collected: 135,
    collectedPoints: 85_200,
    consumerTaken: 1,
    consumerTakenPoints: 1_000,
    // Один забор не состоялся (вендор не ответил) — клетку не забрал никто.
    failed: 1,
    claimedAccounts: 136,
    visitedAccounts: 137,
    handed: 9,
    handedPoints: 7_200,
    stockPoints: 173_200,
    stockAccounts: 141,
    thousands: 52,
    freshPoints: 78_000,
    freshCells: 126,
    freshAccounts: 126,
    freshThousands: 46,
    freshThousandsPoints: 46_000,
    olderPoints: 95_200,
    olderCells: 229,
    cells: [
      { cell: 3, points: 400, accounts: 3 },
      { cell: 4, points: 1000, accounts: 28 },
      { cell: 5, points: 400, accounts: 43 },
      { cell: 6, points: 400, accounts: 37 },
      { cell: 7, points: 1000, accounts: 30 },
    ],
    seriesBroken: 0,
    pointsPerDay: 40_533,
    sliceDays: 3,
    sliceFrom: '2026-11-18',
    sliceTo: '2026-11-20',
  };

  /** Пул: 141 в парке, 126 не заняты, 117 из них с целыми очками, 126 готовы. */
  const pool = { park: 141, idle: 126, whole: 117, ready: 126, soon: 0 };

  it('строки идут в порядке «что с чем сравнивается» и не спорят друг с другом', () => {
    const lines = poolBonusLines(stats, pool);
    expect(lines.map((line) => line.label)).toEqual([
      'Сутки',
      'Пул',
      'Свободно в окне',
      'С целыми очками',
      'Готовы к выдаче',
      'Забор',
      'Отдано',
      'Осталось сегодня',
      'С прошлых суток',
      'Мимо нас',
      'Нитки бонусов',
      'Темп отдачи',
    ]);
  });

  it('окно суток названо явно — иначе «забрали 135» читается как чародейство', () => {
    const lines = poolBonusLines(stats, pool);
    expect(plain(lines[0]!.value)).toBe('21.11 → 22.11 · окно 05:00 → 05:00 МСК (забор бонусов в 05:00)');
  });

  /**
   * Числа пула — четыре РАЗНЫХ правила, и каждое названо своим пояснением.
   *
   * Живой случай 15.12: «181 в парке · 0 не заняты · 178 с целыми очками» — все
   * три числа верные, но подписи не говорили, ЧТО считается, и читались как
   * противоречие друг другу.
   */
  it('пул: четыре числа с разными подписями и разными правилами', () => {
    const lines = poolBonusLines(stats, pool);
    expect(plain(lines[1]!.value)).toBe(
      '141 аккаунт в парке — это пул КАРМАНА; локальный резерв на компьютере владельца считается отдельно',
    );
    expect(plain(lines[2]!.value)).toBe(
      '126 аккаунтов — в окне 05:00 → 05:00 МСК ещё не отдавали (неделя не исчерпана)',
    );
    expect(plain(lines[3]!.value)).toBe('117 аккаунтов — очки не сожжены (панель/леджер)');
    expect(plain(lines[4]!.value)).toBe('126 аккаунтов — с добытой парой токенов');
    // «Готовы к выдаче» — из не занятых, значит, меньше или равно.
    expect(pool.ready).toBeLessThanOrEqual(pool.idle);
    expect(pool.whole).toBeLessThanOrEqual(pool.idle);
  });

  it('без пар токенов строка «готовы к выдаче» говорит об этом прямо', () => {
    const lines = poolBonusLines(stats, { ...pool, ready: 0 });
    expect(plain(lines[4]!.value)).toBe(
      '0 аккаунтов — ни у кого нет добытой пары токенов (свободных 126)',
    );
  });

  it('без свободных аккаунтов строка «готовы к выдаче» говорит и это', () => {
    const lines = poolBonusLines(stats, { ...pool, idle: 0, ready: 0 });
    expect(plain(lines[4]!.value)).toBe('0 аккаунтов — свободных аккаунтов нет');
  });

  it('забор: сколько клеток, сколько очков, сколько тысячных, сколько аккаунтов', () => {
    const lines = poolBonusLines(stats, pool);
    expect(plain(lines[5]!.value)).toBe(
      '135 клеток на 85 200 очков (из них 52 — тысячные) · обошли 137 аккаунтов ' +
        '(у 1 аккаунта забор не состоялся — вендор не ответил)',
    );
  });

  it('сбой вендора — отдельное число, а не «мимо нас» и не «забрали мы»', () => {
    const lines = poolBonusLines({ ...stats, failed: 0 }, pool);
    // Без сбоев в строке забора нет упоминания вендора.
    expect(plain(lines[5]!.value)).not.toContain('вендор');
    // «Мимо нас» — только то, что забрал ПОТРЕБИТЕЛЬ.
    expect(plain(lines[9]!.value)).toBe(
      '1 клетка на 1 000 очков — забрал потребитель до нашего забора',
    );
  });

  it('остаток разделён: сегодняшние клетки и клетки прошлых суток — разные числа', () => {
    const lines = poolBonusLines(stats, pool);
    expect(plain(lines[7]!.value)).toBe(
      '78 000 очков на 126 аккаунтах (из них 46 000 — тысячные, 46 аккаунтов)',
    );
    expect(plain(lines[8]!.value)).toBe('95 200 очков в 229 клетках — номинал, не отдано');
    // Старый счёт «на аккаунтах 173 200» больше не выдаётся за «осталось сегодня».
    expect(lines.some((line) => plain(line.value).includes('173 200'))).toBe(false);
  });

  it('нитки бонусов: сколько аккаунтов на тысячной и на обычной клетке', () => {
    const lines = poolBonusLines(stats, pool);
    expect(plain(lines[10]!.value)).toBe(
      '58 аккаунтов на тысячной (клетки 4, 7) · 83 аккаунта на обычной (клетки 3, 5, 6) · ни одна серия не сгорела',
    );
  });

  it('темп отдачи — с фактическими сутками, без недельного прогноза', () => {
    const lines = poolBonusLines(stats, pool);
    expect(plain(lines[11]!.value)).toBe(
      '40 533 очк./сутки (2026-11-18—2026-11-20, 3 суток с выдачами)',
    );
    // Недельного «хватит / НЕ хватает» в блоке нет — по заказу владельца.
    expect(lines.some((line) => plain(line.value).includes('неделю'))).toBe(false);
    expect(lines.some((line) => line.label === 'Серии')).toBe(false);
  });

  it('пустые остатки не показываются пустыми строками', () => {
    const empty: BonusStatsView = {
      ...stats,
      olderCells: 0,
      olderPoints: 0,
      consumerTaken: 0,
      consumerTakenPoints: 0,
      failed: 0,
      thousands: 0,
      freshThousands: 0,
      freshThousandsPoints: 0,
      pointsPerDay: null,
    };
    const labels = poolBonusLines(empty, pool).map((line) => line.label);
    expect(labels).not.toContain('С прошлых суток');
    expect(labels).not.toContain('Мимо нас');
    const lines = poolBonusLines(empty, pool);
    expect(plain(lines[lines.length - 1]!.value)).toBe('—');
  });

  it('окончания по-русски: 1 клетка, 2 клетки, 5 клеток', () => {
    expect(plural(1, 'клетка', 'клетки', 'клеток')).toBe('клетка');
    expect(plural(2, 'клетка', 'клетки', 'клеток')).toBe('клетки');
    expect(plural(5, 'клетка', 'клетки', 'клеток')).toBe('клеток');
    expect(plural(11, 'клетка', 'клетки', 'клеток')).toBe('клеток');
    expect(plural(21, 'клетка', 'клетки', 'клеток')).toBe('клетка');
  });
});
