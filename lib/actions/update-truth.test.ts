import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import { authUser, creditsCredit } from '@/lib/db/schema';
import type { SessionUser } from '@/lib/auth/rbac';

/**
 * Гейт правды в действиях правки (промт КАРМАНА #964).
 *
 * ## Что было сломано
 *
 * Три домена — «Кредиты», «Платежи», «Банки» — отвечали на ПУСТОЙ патче
 * («менять нечего») словом «не найдено»:
 *
 * - `lib/services/credits.ts` возвращал `false` → действие говорило
 *   «Кредит не найден»;
 * - `lib/services/payments.ts` возвращал `false` → «Платёж не найден»;
 * - `lib/services/banks.ts` возвращал `false` → «Банк не найден».
 *
 * Кредит (платёж, банк) при этом ЕСТЬ, и он мой. То есть человек, который
 * отправил правку без изменений, получал ложь: правда была о поле, а не об
 * объекте. Домен «Документы» с этим же разобрался раньше (промт КАРМАНА #931) —
 * здесь то же самое было ещё в трёх доменах.
 *
 * ## Почему гейт на действиях, а не только на сервисах
 *
 * Ложь видел человек — в тексте ошибки. Поэтому гейт проверяет ИМЕННО текст
 * действия и идёт до базы настоящими сервисами: если сервис подменён моком,
 * гейт останется зелёным и на старом коде, то есть перестанет быть гейтом.
 *
 * ## Изоляция
 *
 * Своя БД на файл (холодный бут pglite стоит 10–25 с). Все утверждения
 * привязаны к СВОИМ id, а не к «первому в списке»: база приходит с сидом
 * (admin, три банка, два кредита с графиками).
 */
const refs = vi.hoisted(() => ({
  current: undefined as TestDb | undefined,
  user: undefined as SessionUser | undefined,
}));

vi.mock('@/lib/db/client', () => ({
  get db() {
    return refs.current;
  },
}));

vi.mock('@/lib/actions/_internal', () => ({
  currentUserOrNull: () => refs.user,
  revalidateAll: () => {},
}));

let pg: PGlite | undefined;

/** Владелец (admin из сида bootstrap.sql, id=1). */
const owner: SessionUser = {
  id: 1,
  username: 'admin',
  email: '',
  firstName: '',
  lastName: '',
  isSuperuser: true,
};

let stranger: SessionUser;

beforeAll(async () => {
  const t = await createTestDb();
  pg = t.pg;
  refs.current = t.db;

  // Второй пользователь — чужой. id не задаём: SERIAL сам выдаст следующий
  // (после сида admin стоит на 1, значит новый получит 2).
  const [created] = await refs.current!
    .insert(authUser)
    .values({ password: 'x', username: 'guest' })
    .returning({ id: authUser.id });
  stranger = {
    id: created!.id,
    username: 'guest',
    email: '',
    firstName: '',
    lastName: '',
    isSuperuser: false,
  };
});

afterAll(async () => {
  refs.current = undefined;
  await pg?.close();
});

/** Текст ошибки действия (успеха — пустая строка). */
async function errorOf(call: Promise<{ ok: boolean; error?: string }>): Promise<string> {
  const result = await call;
  return result.ok ? '' : (result.error ?? '');
}

describe('правка кредита говорит правду', () => {
  it('свой кредит на пустом патче — не «не найдено», и его поля целы', async () => {
    const { createCreditAction, updateCreditAction } = await import('@/lib/actions/credits');
    refs.user = owner;

    const created = await createCreditAction({
      name: 'Кредит на пустую правку',
      description: 'описание кредита',
      bankId: 1,
      amount: '100000',
      interestRate: '12',
      monthlyPayment: '5000',
      paymentType: 'differentiated',
      startDate: '2026-01-10',
      status: 'overdue',
      termMonths: 1,
    });
    expect(created.ok).toBe(true);
    const creditId = created.ok ? created.data!.id : 0;

    expect(await errorOf(updateCreditAction({ id: creditId }))).toBe('');

    // Правка без изменений не должна затирать поля кредита: «не передали» — не
    // значит «поле = значение по умолчанию».
    const rows = await refs.current!
      .select({
        name: creditsCredit.name,
        description: creditsCredit.description,
        paymentType: creditsCredit.paymentType,
        status: creditsCredit.status,
      })
      .from(creditsCredit)
      .where(eq(creditsCredit.id, creditId));
    expect(rows[0]!.name).toBe('Кредит на пустую правку');
    expect(rows[0]!.description).toBe('описание кредита');
    expect(rows[0]!.paymentType).toBe('differentiated');
    expect(rows[0]!.status).toBe('overdue');
  });

  it('чужой кредит на пустом патче — «Кредит не найден»', async () => {
    const { createCreditAction, updateCreditAction } = await import('@/lib/actions/credits');
    refs.user = stranger;

    const created = await createCreditAction({
      name: 'Чужой кредит',
      description: '',
      bankId: 1,
      amount: '100000',
      interestRate: '12',
      monthlyPayment: null,
      paymentType: 'annuity',
      startDate: '2026-01-10',
      status: 'active',
      termMonths: 1,
    });
    expect(created.ok).toBe(true);
    const creditId = created.ok ? created.data!.id : 0;

    refs.user = owner;
    expect(await errorOf(updateCreditAction({ id: creditId }))).toBe('Кредит не найден');
  });
});

describe('правка платежа говорит правду', () => {
  it('свой платёж на пустом патче — не «не найдено»', async () => {
    const { createCreditAction } = await import('@/lib/actions/credits');
    const { createPaymentAction, updatePaymentAction } = await import('@/lib/actions/payments');
    refs.user = owner;

    const credit = await createCreditAction({
      name: 'Кредит под платёж',
      description: '',
      bankId: 1,
      amount: '100000',
      interestRate: '12',
      monthlyPayment: null,
      paymentType: 'annuity',
      startDate: '2026-01-10',
      status: 'active',
      termMonths: 1,
    });
    const creditId = credit.ok ? credit.data!.id : 0;

    const payment = await createPaymentAction({
      creditId,
      amount: '1000',
      principalAmount: null,
      interestAmount: null,
      dueDate: '2026-03-01',
      paidDate: null,
      status: 'scheduled',
    });
    expect(payment.ok).toBe(true);
    const paymentId = payment.ok ? payment.data!.id : 0;

    expect(await errorOf(updatePaymentAction({ id: paymentId }))).toBe('');
  });

  it('чужой платёж на пустом патче — «Платёж не найден»', async () => {
    const { createCreditAction } = await import('@/lib/actions/credits');
    const { createPaymentAction, updatePaymentAction } = await import('@/lib/actions/payments');
    refs.user = stranger;

    const credit = await createCreditAction({
      name: 'Чужой кредит под платёж',
      description: '',
      bankId: 1,
      amount: '100000',
      interestRate: '12',
      monthlyPayment: null,
      paymentType: 'annuity',
      startDate: '2026-01-10',
      status: 'active',
      termMonths: 1,
    });
    const creditId = credit.ok ? credit.data!.id : 0;

    const payment = await createPaymentAction({
      creditId,
      amount: '1000',
      principalAmount: null,
      interestAmount: null,
      dueDate: '2026-03-01',
      paidDate: null,
      status: 'scheduled',
    });
    const paymentId = payment.ok ? payment.data!.id : 0;

    refs.user = owner;
    expect(await errorOf(updatePaymentAction({ id: paymentId }))).toBe('Платёж не найден');
  });
});

describe('правка банка говорит правду', () => {
  it('существующий банк на пустом патче — не «не найдено»', async () => {
    const { createBankAction, updateBankAction } = await import('@/lib/actions/banks');
    refs.user = owner;

    const created = await createBankAction({ name: 'Банк на пустую правку' });
    expect(created.ok).toBe(true);
    const bankId = created.ok ? created.data!.id : 0;

    expect(await errorOf(updateBankAction({ id: bankId }))).toBe('');
  });

  it('несуществующий банк на пустом патче — «Банк не найден»', async () => {
    const { updateBankAction } = await import('@/lib/actions/banks');
    refs.user = owner;

    expect(await errorOf(updateBankAction({ id: 999_999 }))).toBe('Банк не найден');
  });
});
