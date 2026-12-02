import { describe, it, expect } from 'vitest';
import { generateSchedule, type ScheduleRow } from './schedule';
import { toKopecks } from '@/lib/money';

function sumPrincipalKopecks(rows: { principalAmount: string | null }[]): number {
  return rows.reduce((acc, r) => acc + (r.principalAmount ? toKopecks(r.principalAmount) : 0), 0);
}

/**
 * Сетка входов для инвариантов графика (промт КАРМАНА #917).
 *
 * Ставки — от нуля до ста процентов годовых, сроки — от одного месяца до
 * шестисот (предел схемы `creditCreateSchema`), суммы — от десяти тысяч до
 * миллиона. Именно по этой сетке аннуитетный график уезжал в отрицательный
 * остаток: проценты округлялись по месяцам, платёж считался один раз по
 * формуле, и накопленная ошибка округления уводила остаток в минус, а
 * «последний платёж, гасящий остаток» брал этот минус.
 */
const GRID = {
  amounts: ['10000.00', '100000.00', '300000.00', '1000000.00', '12345.67'],
  rates: ['0', '1', '10', '12', '18', '25', '30', '50', '100'],
  terms: [1, 6, 12, 24, 36, 60, 120, 240, 360, 600],
} as const;

function everySchedule(): { label: string; rows: ScheduleRow[] }[] {
  const out: { label: string; rows: ScheduleRow[] }[] = [];
  for (const amount of GRID.amounts) {
    for (const rate of GRID.rates) {
      for (const termMonths of GRID.terms) {
        for (const paymentType of ['annuity', 'differentiated'] as const) {
          const rows = generateSchedule({
            amount,
            annualRatePercent: rate,
            termMonths,
            startDate: '2026-01-15',
            paymentType,
          });
          out.push({ label: `${amount} @ ${rate}% / ${termMonths} мес · ${paymentType}`, rows });
        }
      }
    }
  }
  return out;
}

describe('generateSchedule — аннуитет', () => {
  const rows = generateSchedule({
    amount: '300000.00',
    annualRatePercent: '18.5',
    termMonths: 36,
    startDate: '2026-01-15',
    paymentType: 'annuity',
  });

  it('создаёт ровно termMonths строк', () => {
    expect(rows).toHaveLength(36);
  });

  it('сумма тел равна сумме кредита (округление сходится в ноль)', () => {
    expect(sumPrincipalKopecks(rows)).toBe(toKopecks('300000.00'));
  });

  it('первый платёж — через месяц после выдачи', () => {
    expect(rows[0]!.dueDate).toBe('2026-02-15');
    expect(rows.at(-1)!.dueDate).toBe('2029-01-15');
  });

  it('amount = principal + interest в каждой строке', () => {
    for (const r of rows) {
      expect(toKopecks(r.amount)).toBe(toKopecks(r.principalAmount!) + toKopecks(r.interestAmount!));
    }
  });
});

describe('generateSchedule — дифференцированный', () => {
  const rows = generateSchedule({
    amount: '600000.00',
    annualRatePercent: '14',
    termMonths: 24,
    startDate: '2026-05-10',
    paymentType: 'differentiated',
  });

  it('сумма тел равна сумме кредита', () => {
    expect(sumPrincipalKopecks(rows)).toBe(toKopecks('600000.00'));
  });

  it('платежи убывают (тело постоянно, проценты падают)', () => {
    expect(toKopecks(rows[0]!.amount)).toBeGreaterThan(toKopecks(rows.at(-1)!.amount));
  });
});

describe('generateSchedule — крайние случаи', () => {
  it('нулевая ставка: только тело, проценты ноль', () => {
    const rows = generateSchedule({
      amount: '120000.00',
      annualRatePercent: '0',
      termMonths: 12,
      startDate: '2026-01-31',
      paymentType: 'annuity',
    });
    expect(sumPrincipalKopecks(rows)).toBe(toKopecks('120000.00'));
    expect(rows.every((r) => toKopecks(r.interestAmount!) === 0)).toBe(true);
    // клампинг конца месяца: 31 янв → 28/29 фев
    expect(rows[0]!.dueDate).toBe('2026-02-28');
  });

  it('n=1: единственный платёж гасит всё', () => {
    const rows = generateSchedule({
      amount: '50000.00',
      annualRatePercent: '10',
      termMonths: 1,
      startDate: '2026-03-01',
      paymentType: 'annuity',
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.principalAmount).toBe('50000.00');
  });

  it("'other' без monthlyPayment — пустой график", () => {
    expect(
      generateSchedule({
        amount: '50000.00',
        annualRatePercent: '10',
        termMonths: 6,
        startDate: '2026-03-01',
        paymentType: 'other',
      }),
    ).toHaveLength(0);
  });

  it("'other' с monthlyPayment — равные платежи без разбивки", () => {
    const rows = generateSchedule({
      amount: '50000.00',
      annualRatePercent: '10',
      termMonths: 6,
      startDate: '2026-03-01',
      paymentType: 'other',
      monthlyPayment: '9000',
    });
    expect(rows).toHaveLength(6);
    expect(rows.every((r) => r.amount === '9000.00' && r.principalAmount === null)).toBe(true);
  });

  it('нечисловая ставка — графика нет (было: строки «NaN.NaN»)', () => {
    expect(
      generateSchedule({
        amount: '100000.00',
        annualRatePercent: 'abc',
        termMonths: 12,
        startDate: '2026-03-01',
        paymentType: 'annuity',
      }),
    ).toHaveLength(0);
  });
});

/**
 * Инварианты графика (промт КАРМАНА #917).
 *
 * График — это деньги: строки уходят в таблицу `credits_payment` без
 * ограничений, а оттуда — в «остаток» на главной и в карточку кредита.
 * Отрицательный платёж там — это «минус в долгу», то есть бессмыслица,
 * которая молча уезжает в базу.
 */
describe('generateSchedule — инварианты на всей сетке входов', () => {
  const cases = everySchedule();

  it('в графике нет отрицательных сумм', () => {
    const bad: string[] = [];
    for (const { label, rows } of cases) {
      for (const row of rows) {
        const amount = toKopecks(row.amount);
        const principal = toKopecks(row.principalAmount ?? '0');
        const interest = toKopecks(row.interestAmount ?? '0');
        if (amount < 0 || principal < 0 || interest < 0) {
          bad.push(`${label}: ${row.amount} (тело ${row.principalAmount}, проценты ${row.interestAmount})`);
        }
      }
    }
    expect(bad.slice(0, 5)).toEqual([]);
  });

  it('в графике нет нечисловых сумм', () => {
    const bad: string[] = [];
    for (const { label, rows } of cases) {
      for (const row of rows) {
        if (!/^\d+(\.\d{2})?$/.test(row.amount)) bad.push(`${label}: ${row.amount}`);
      }
    }
    expect(bad.slice(0, 5)).toEqual([]);
  });

  it('тело гасится ровно: сумма тел равна сумме кредита', () => {
    const bad: string[] = [];
    for (const { label, rows } of cases) {
      const expected = toKopecks(label.split(' @ ')[0]!);
      if (sumPrincipalKopecks(rows) !== expected) {
        bad.push(`${label}: ${sumPrincipalKopecks(rows)} ≠ ${expected}`);
      }
    }
    expect(bad.slice(0, 5)).toEqual([]);
  });

  it('в каждой строке amount = principal + interest', () => {
    const bad: string[] = [];
    for (const { label, rows } of cases) {
      for (const row of rows) {
        const split = toKopecks(row.principalAmount ?? '0') + toKopecks(row.interestAmount ?? '0');
        if (split !== toKopecks(row.amount)) bad.push(`${label}: ${row.amount}`);
      }
    }
    expect(bad.slice(0, 5)).toEqual([]);
  });
});

/**
 * Снимок типовых графиков — «поведение не изменилось».
 *
 * Правка отрицательных строк не должна двигать ни одной цифры в графиках,
 * которые и раньше были правильными: здесь зафиксированы первые и последние
 * строки четырёх типовых кредитов (значения сняты со старого кода).
 */
describe('generateSchedule — типовые графики не изменились', () => {
  it('аннуитет 300 000 ₽ под 18,5% на 36 месяцев', () => {
    const rows = generateSchedule({
      amount: '300000.00',
      annualRatePercent: '18.5',
      termMonths: 36,
      startDate: '2026-01-15',
      paymentType: 'annuity',
    });
    expect(rows[0]).toEqual({
      dueDate: '2026-02-15',
      amount: '10921.11',
      principalAmount: '6296.11',
      interestAmount: '4625.00',
      status: 'scheduled',
    });
    expect(rows.at(-1)).toEqual({
      dueDate: '2029-01-15',
      amount: '10921.30',
      principalAmount: '10755.49',
      interestAmount: '165.81',
      status: 'scheduled',
    });
  });

  it('аннуитет 100 000 ₽ под 10% на 12 месяцев', () => {
    const rows = generateSchedule({
      amount: '100000.00',
      annualRatePercent: '10',
      termMonths: 12,
      startDate: '2026-01-15',
      paymentType: 'annuity',
    });
    expect(rows[0]!.amount).toBe('8791.59');
    expect(rows[0]!.principalAmount).toBe('7958.26');
    expect(rows[0]!.interestAmount).toBe('833.33');
    expect(rows.at(-1)!.amount).toBe('8791.56');
    expect(rows.at(-1)!.principalAmount).toBe('8718.90');
    expect(rows.at(-1)!.interestAmount).toBe('72.66');
  });

  it('аннуитет без процентов: 120 000 ₽ на 12 месяцев', () => {
    const rows = generateSchedule({
      amount: '120000.00',
      annualRatePercent: '0',
      termMonths: 12,
      startDate: '2026-01-15',
      paymentType: 'annuity',
    });
    expect(rows).toHaveLength(12);
    expect(rows.every((r) => r.amount === '10000.00' && r.interestAmount === '0.00')).toBe(true);
  });

  it('дифференцированный 600 000 ₽ под 14% на 24 месяца', () => {
    const rows = generateSchedule({
      amount: '600000.00',
      annualRatePercent: '14',
      termMonths: 24,
      startDate: '2026-01-15',
      paymentType: 'differentiated',
    });
    expect(rows[0]).toEqual({
      dueDate: '2026-02-15',
      amount: '32000.00',
      principalAmount: '25000.00',
      interestAmount: '7000.00',
      status: 'scheduled',
    });
    expect(rows.at(-1)).toEqual({
      dueDate: '2028-01-15',
      amount: '25291.67',
      principalAmount: '25000.00',
      interestAmount: '291.67',
      status: 'scheduled',
    });
  });
});
