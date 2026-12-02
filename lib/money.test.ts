import { describe, it, expect } from 'vitest';
import { toKopecks, fromKopecks } from './money';

/**
 * Правило разбора денежной суммы — одно на весь проект (промт КАРМАНА #917).
 *
 * ## Что ловит
 *
 * Разбор суммы был написан дважды — отдельной веткой для строки и отдельной
 * для числа — и две реализации давали разный ответ на одну и ту же сумму:
 * `toKopecks('1.999')` = 199 (третья цифра отбрасывалась), `toKopecks(1.999)`
 * = 200 (округлялось). Правила «одна сумма — один ответ» в модуле не было.
 *
 * Плюс на мусоре разбор отдавал `NaN`. `NaN` заражает арифметику: сравнение
 * `NaN <= 0` — ложь, то есть проверки «суммы нет» не срабатывали, а
 * `fromKopecks(NaN)` давал строку `"NaN.NaN"` — она уезжала в таблицу платежей.
 */
describe('money', () => {
  it('toKopecks парсит строки и числа', () => {
    expect(toKopecks('123.45')).toBe(12345);
    expect(toKopecks('1000')).toBe(100000);
    expect(toKopecks('0.5')).toBe(50);
    expect(toKopecks('99,99')).toBe(9999);
    expect(toKopecks(10.99)).toBe(1099);
  });

  it('одна сумма — один ответ: строка и число разбираются одинаково', () => {
    expect(toKopecks('1.999')).toBe(toKopecks(1.999));
    expect(toKopecks('12.344')).toBe(toKopecks(12.344));
    expect(toKopecks('0.145')).toBe(toKopecks(0.145));
  });

  it('третья цифра округляется, как у numeric(12,2) в базе', () => {
    expect(toKopecks('1.999')).toBe(200);
    expect(toKopecks('1.994')).toBe(199);
    expect(toKopecks('12.345')).toBe(1235);
  });

  it('десятичный разделитель — и точка, и запятая; целая часть может быть пустой', () => {
    expect(toKopecks(',5')).toBe(50);
    expect(toKopecks('.5')).toBe(50);
    expect(toKopecks('0,50')).toBe(50);
    expect(toKopecks('1.')).toBe(100);
  });

  it('разбор никогда не отдаёт NaN — мусор это не сумма, а ноль копеек', () => {
    for (const junk of ['abc', '', ' ', ',', '.', '1 000', '1.2.3', '--5', '1e5']) {
      expect(Number.isNaN(toKopecks(junk)), `NaN на мусоре ${JSON.stringify(junk)}`).toBe(false);
    }
  });

  it('минус — знак суммы, а не мусор', () => {
    expect(toKopecks('-5')).toBe(-500);
    expect(toKopecks('-0.50')).toBe(-50);
  });

  it('fromKopecks форматирует с двумя знаками', () => {
    expect(fromKopecks(12345)).toBe('123.45');
    expect(fromKopecks(100000)).toBe('1000.00');
    expect(fromKopecks(5)).toBe('0.05');
  });

  it('fromKopecks не выдаёт «NaN.NaN»', () => {
    expect(fromKopecks(NaN)).toBe('0.00');
    expect(fromKopecks(Infinity)).toBe('0.00');
  });

  it('round-trip сохраняет значение', () => {
    for (const v of ['0.00', '1.01', '300000.00', '7.77']) {
      expect(fromKopecks(toKopecks(v))).toBe(v);
    }
  });
});
