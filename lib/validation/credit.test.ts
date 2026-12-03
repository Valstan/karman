import { describe, it, expect } from 'vitest';
import { creditCreateSchema, creditUpdateSchema } from './credit';

// Регрессия Zod v4 (см. payment.test.ts): monthlyPayment — голый optionalMoney;
// опущенный ключ давал "expected nonoptional".

const base = {
  bankId: 1,
  amount: '100000',
  interestRate: '12',
  startDate: '2026-06-16',
  termMonths: 12,
};

describe('creditCreateSchema', () => {
  it('парсит создание без monthlyPayment (ключ опущен → null)', () => {
    const r = creditCreateSchema.safeParse(base);
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.monthlyPayment).toBe(null);
  });

  it('пустая строка → null, значение нормализуется', () => {
    expect(creditCreateSchema.safeParse({ ...base, monthlyPayment: '' }).data?.monthlyPayment).toBe(null);
    const r = creditCreateSchema.safeParse({ ...base, monthlyPayment: '5000,50' });
    expect(r.success && r.data.monthlyPayment).toBe('5000.50');
  });

  it('мусор отвергается', () => {
    expect(creditCreateSchema.safeParse({ ...base, monthlyPayment: 'xx' }).success).toBe(false);
  });
});

/**
 * Правка кредита: «поле не передали» — не значит «поле = умолчание»
 * (промт КАРМАНА #964).
 *
 * Схема правки, построенная через `creditCreateSchema.partial()`, наследовала
 * умолчания схемы создания: в Zod v4 `.partial()` их НЕ снимает. То есть
 * отсутствующий ключ приходил как `name` → '', `description` → '',
 * `paymentType` → 'annuity', `status` → 'active' — и правка кредита без
 * изменений затирала эти поля молча, а действие отчитывалось об успехе.
 */
describe('creditUpdateSchema', () => {
  it('отсутствующие ключи остаются отсутствующими — умолчаний нет', () => {
    const r = creditUpdateSchema.safeParse({ id: 1 });
    expect(r.success).toBe(true);
    if (!r.success) return;

    expect(r.data).not.toHaveProperty('name');
    expect(r.data).not.toHaveProperty('description');
    expect(r.data).not.toHaveProperty('paymentType');
    expect(r.data).not.toHaveProperty('status');
    expect(r.data).not.toHaveProperty('bankId');
    expect(r.data).not.toHaveProperty('termMonths');
  });

  it('переданные значения на месте — как их просил человек', () => {
    const r = creditUpdateSchema.safeParse({
      id: 1,
      name: 'Авто',
      paymentType: 'differentiated',
      status: 'overdue',
    });
    expect(r.success).toBe(true);
    if (!r.success) return;

    expect(r.data.name).toBe('Авто');
    expect(r.data.paymentType).toBe('differentiated');
    expect(r.data.status).toBe('overdue');
  });

  it('мусор по-прежнему отвергается', () => {
    expect(creditUpdateSchema.safeParse({ id: 1, termMonths: 0 }).success).toBe(false);
    expect(creditUpdateSchema.safeParse({ id: 0 }).success).toBe(false);
    expect(creditUpdateSchema.safeParse({ id: 1, paymentType: 'какой-то' }).success).toBe(false);
  });
});
