import { describe, expect, it } from 'vitest';
import { dateString, optionalDateString } from './common';
import { profileUpsertSchema } from './profile';
import { reminderCreateSchema } from './reminder';
import { promptPurgeSchema } from './prompt';
import { creditCreateSchema } from './credit';
import { paymentCreateSchema } from './payment';
import { documentCreateSchema } from './document';

/**
 * Гейт «календарная дата и время из клиента — настоящие» (промт КАРМАНА #0).
 *
 * ## Что ловит
 *
 * Проверка ФОРМЫ (`^\d{4}-\d{2}-\d{2}$`) отвечает на вопрос «похоже на дату?»,
 * а не на вопрос «такая дата есть в календаре?». «2026-02-31» проходит форму и
 * дальше:
 *
 * - **в колонку `date` она не влезает.** Postgres отвечает «date/time field
 *   value out of range: "2026-02-31"» — ошибка прилетает ИЗ БАЗЫ, уже после
 *   сборки запроса. Для Server Action это 500 и текст на английском вместо
 *   внятного «Неверная дата»;
 * - **в движке расписаний она тихо уезжает на другой день.** `Date.UTC(2026, 1,
 *   31)` — это 2026-03-03, то есть напоминание, поставленное на «31 февраля»,
 *   срабатывает 3 марта — молча и неверно.
 *
 * ## Почему гейт на поведении, а не на структуре
 *
 * Проверять «правило объявлено один раз» умеет гейт `lib/security/one-source.test.ts`.
 * Здесь важнее другое: **что именно принимает клиентский ввод** — то есть
 * поведение схем на тех значениях, которые раньше проходили.
 */

/** Даты, которых в календаре нет (форма верная, дата — нет). */
const NONEXISTENT_DATES = [
  '2026-02-31',
  '2026-13-01',
  '2026-04-31',
  '2026-00-10',
  '2025-02-29', // 2025 не високосный
  '0000-01-01', // год 0 Postgres не принимает
];

/** Даты, которые есть и обязаны остаться принятыми. */
const REAL_DATES = [
  '2026-02-28',
  '2024-02-29', // високосный
  '2026-12-31',
  '2026-06-16',
];

/** Время суток, которого нет. */
const NONEXISTENT_TIMES = ['24:00', '25:70', '99:99', '12:60', '00:60'];

describe('дата из клиента: календарная дата, а не только форма', () => {
  it('dateString отвергает даты, которых нет в календаре', () => {
    for (const bad of NONEXISTENT_DATES) {
      const parsed = dateString.safeParse(bad);
      expect(parsed.success, `принята дата, которой нет: ${bad}`).toBe(false);
    }
  });

  it('dateString по-прежнему принимает настоящие даты', () => {
    for (const good of REAL_DATES) {
      expect(dateString.safeParse(good).success, `отвергнута настоящая дата: ${good}`).toBe(true);
    }
  });

  it('optionalDateString отвергает даты, которых нет в календаре', () => {
    for (const bad of NONEXISTENT_DATES) {
      expect(optionalDateString.safeParse(bad).success, `принята дата, которой нет: ${bad}`).toBe(false);
    }
  });

  it('optionalDateString по-прежнему принимает настоящие даты и пусто', () => {
    for (const good of REAL_DATES) {
      expect(optionalDateString.safeParse(good).success, `отвергнута настоящая дата: ${good}`).toBe(true);
    }
    expect(optionalDateString.safeParse('').success).toBe(true);
    expect(optionalDateString.safeParse(null).success).toBe(true);
    expect(optionalDateString.safeParse(undefined).success).toBe(true);
  });

  it('схемы доменов отвергают несуществующую дату', () => {
    expect(
      creditCreateSchema.safeParse({
        bankId: 1,
        amount: '100000',
        interestRate: '12',
        startDate: '2026-02-31',
        termMonths: 12,
      }).success,
      'кредит принял дату, которой нет',
    ).toBe(false);

    expect(
      paymentCreateSchema.safeParse({ creditId: 1, amount: '100', dueDate: '2026-02-31' }).success,
      'платёж принял дату, которой нет',
    ).toBe(false);

    expect(
      documentCreateSchema.safeParse({ title: 'Паспорт', expiryDate: '2026-02-31' }).success,
      'документ принял дату, которой нет',
    ).toBe(false);

    expect(
      profileUpsertSchema.safeParse({ birthDate: '2026-02-31' }).success,
      'карточка приняла дату, которой нет',
    ).toBe(false);

    expect(
      promptPurgeSchema.safeParse({ before: '2026-02-31' }).success,
      'очистка архива приняла дату, которой нет',
    ).toBe(false);
  });

  it('схемы доменов по-прежнему принимают настоящую дату', () => {
    expect(
      creditCreateSchema.safeParse({
        bankId: 1,
        amount: '100000',
        interestRate: '12',
        startDate: '2026-06-16',
        termMonths: 12,
      }).success,
    ).toBe(true);

    expect(
      paymentCreateSchema.safeParse({ creditId: 1, amount: '100', dueDate: '2026-06-16' }).success,
    ).toBe(true);

    expect(documentCreateSchema.safeParse({ title: 'Паспорт', expiryDate: '2030-01-01' }).success).toBe(true);
    expect(profileUpsertSchema.safeParse({ birthDate: '1980-12-31' }).success).toBe(true);
    expect(promptPurgeSchema.safeParse({ before: '2026-03-01' }).success).toBe(true);
    expect(promptPurgeSchema.safeParse({}).success).toBe(true);
  });
});

describe('время из клиента: время суток, а не только форма', () => {
  it('напоминание отвергает несуществующий момент', () => {
    for (const bad of NONEXISTENT_TIMES) {
      expect(
        reminderCreateSchema.safeParse({ title: 'Напоминание', at: `2026-06-16T${bad}` }).success,
        `принят момент, которого нет: ${bad}`,
      ).toBe(false);
    }
  });

  it('напоминание отвергает несуществующую дату в моменте', () => {
    expect(
      reminderCreateSchema.safeParse({ title: 'Напоминание', at: '2026-02-31T10:00' }).success,
      'принят момент с датой, которой нет',
    ).toBe(false);
  });

  it('напоминание отвергает несуществующее время тихих часов', () => {
    for (const bad of NONEXISTENT_TIMES) {
      expect(
        reminderCreateSchema.safeParse({
          title: 'Напоминание',
          at: '2026-06-16T10:00',
          quietEnabled: true,
          quietFrom: bad,
          quietTo: '08:00',
          quietDefer: '08:00',
        }).success,
        `принято время тихих часов, которого нет: ${bad}`,
      ).toBe(false);
    }
  });

  it('напоминание по-прежнему принимает настоящий момент и время', () => {
    expect(
      reminderCreateSchema.safeParse({ title: 'Напоминание', at: '2026-06-16T10:00' }).success,
    ).toBe(true);
    expect(
      reminderCreateSchema.safeParse({
        title: 'Напоминание',
        at: '2026-06-16T10:00',
        quietEnabled: true,
        quietFrom: '22:00',
        quietTo: '08:00',
        quietDefer: '08:00',
      }).success,
    ).toBe(true);
    expect(
      reminderCreateSchema.safeParse({
        title: 'Напоминание',
        repeat: 'dates',
        dates: ['2026-07-01', '2026-08-15'],
        datesTime: '12:00',
      }).success,
    ).toBe(true);
  });
});
