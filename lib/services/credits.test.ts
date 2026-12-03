import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import { authUser, creditsCredit, creditsPayment } from '@/lib/db/schema';
import {
  createCredit,
  deleteCredit,
  getCreditDetail,
  listCredits,
  regenerateSchedule,
  updateCredit,
} from '@/lib/services/credits';
import { createPayment, deletePayment, listPayments, updatePayment } from '@/lib/services/payments';
import type { SessionUser } from '@/lib/auth/rbac';
import type { CreditCreateInput } from '@/lib/validation/credit';
import type { PaymentCreateInput, PaymentUpdateInput } from '@/lib/validation/payment';

/**
 * Живой домен кредитов и платежей на поднятой базе (промт КАРМАНА #427).
 *
 * Почему этого теста не было: домен кредитов нельзя было покрыть ВООБЩЕ. Любой
 * insert в `credits_payment` падал ещё на поднятии схемы — «column "created_at"
 * of relation "credits_payment" does not exist»: колонка есть в коде
 * (`lib/db/schema.ts`) и на боевой БД (её создал Django), но её не было в
 * локальной копии схемы (`scripts/bootstrap.sql`). Тест домена на такой базе
 * краснеет не на проверяемом коде, а на поднятии схемы — и его просто не
 * заводили.
 *
 * Что тут проверяется (по одному кейсу на правило, а не на строчку кода):
 * 1. Кредит с графиком: платежей ровно столько, сколько срок, и сумма тела
 *    сходится с суммой кредита (последний платёж добирает округление).
 * 2. Имя кредита: своё имя, а при пустом — имя банка. Правило было написано в
 *    четырёх местах; здесь оно проверяется как одно.
 * 3. Платёж: создаётся, виден в списке, принадлежит кредиту.
 * 4. Владение платежом: чужой платёж не обновляется и не удаляется — даже
 *    суперпользователем (решение владельца 2026-09-03: чужие данные видны
 *    только по согласию).
 * 5. Перегенерация графика: оплаченные и просроченные платежи не трогаются,
 *    пересоздаются только будущие.
 *
 * Изоляция: своя БД на файл, не на тест (холодный бут pglite стоит 10–25 с).
 * Все утверждения привязаны к СВОИМ id, а не к «первому в списке»: база
 * приходит с сидом (admin, три банка, два кредита с графиками).
 */
const refs = vi.hoisted(() => ({ current: undefined as TestDb | undefined }));
vi.mock('@/lib/db/client', () => ({
  get db() {
    return refs.current;
  },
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
  // (после сида он стоит на 1, значит новый получит 2).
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

/** Заготовка кредита; банк 1 — «Сбербанк» из сида. */
function creditInput(over: Partial<CreditCreateInput> = {}): CreditCreateInput {
  return {
    name: 'Тестовый кредит',
    description: '',
    bankId: 1,
    amount: '300000',
    interestRate: '18.5',
    monthlyPayment: null,
    paymentType: 'annuity',
    startDate: '2026-01-10',
    status: 'active',
    termMonths: 12,
    generateSchedule: true,
    ...over,
  };
}

function paymentInput(over: Partial<PaymentCreateInput> = {}): PaymentCreateInput {
  return {
    creditId: 1,
    amount: '1000',
    principalAmount: null,
    interestAmount: null,
    dueDate: '2026-03-01',
    paidDate: null,
    status: 'scheduled',
    ...over,
  };
}

/**
 * `createPayment` отдаёт `null`, если платёж не создался (нет своего кредита).
 * Здесь null — это провал кейса, а не вариант ответа, поэтому он сразу падает.
 */
async function createPaymentFor(user: SessionUser, input: PaymentCreateInput): Promise<number> {
  const id = await createPayment(user, input);
  expect(id).not.toBeNull();
  return id!;
}

describe('домен кредитов и платежей (промт КАРМАНА #427)', () => {
  it('кредит с графиком: платежей ровно столько, сколько срок, сумма тела сходится', async () => {
    const creditId = await createCredit(owner, creditInput({ termMonths: 12 }));

    const payments = await refs.current!
      .select({
        amount: creditsPayment.amount,
        principalAmount: creditsPayment.principalAmount,
        interestAmount: creditsPayment.interestAmount,
        dueDate: creditsPayment.dueDate,
        status: creditsPayment.status,
      })
      .from(creditsPayment)
      .where(eq(creditsPayment.creditId, creditId));

    expect(payments).toHaveLength(12);

    const principal = payments.reduce((sum, p) => sum + Number(p.principalAmount), 0);
    const total = payments.reduce((sum, p) => sum + Number(p.amount), 0);
    // Сумма тела == сумма кредита (последний платёж добирает округление),
    // а общая сумма больше тела — на проценты.
    expect(principal).toBeCloseTo(300000, 2);
    expect(total).toBeGreaterThan(principal);
    expect(payments.every((p) => p.status === 'scheduled')).toBe(true);
    // Первый платёж — через месяц после выдачи.
    expect(payments[0]!.dueDate).toBe('2026-02-10');
  });

  it('имя кредита: своё имя, а при пустом — имя банка', async () => {
    const named = await createCredit(owner, creditInput({ name: 'Авто' }));
    const unnamed = await createCredit(owner, creditInput({ name: '' }));

    const credits = await listCredits(owner);
    const byId = new Map(credits.map((c) => [c.id, c]));

    expect(byId.get(named)!.name).toBe('Авто');
    expect(byId.get(unnamed)!.name).toBe('Сбербанк');
  });

  it('платёж создаётся и попадает в список с именем кредита', async () => {
    const creditId = await createCredit(owner, creditInput({ name: 'Кредит с платежом' }));
    const paymentId = await createPaymentFor(owner, paymentInput({ creditId }));

    expect(paymentId).toBeGreaterThan(0);

    const payments = await listPayments(owner);
    const mine = payments.find((p) => p.id === paymentId);
    expect(mine).toBeDefined();
    expect(mine!.creditId).toBe(creditId);
    expect(mine!.creditName).toBe('Кредит с платежом');
    // principal/interest в БД NOT NULL — «не передали» пишется как '0.00'.
    expect(mine!.principalAmount).toBe('0.00');
    expect(mine!.interestAmount).toBe('0.00');
  });

  it('чужой платёж не обновляется и не удаляется — даже суперпользователем', async () => {
    const creditId = await createCredit(stranger, creditInput({ name: 'Чужой кредит' }));
    const paymentId = await createPaymentFor(stranger, paymentInput({ creditId }));

    const patch: PaymentUpdateInput = { id: paymentId, amount: '999' };
    // Владение проверяется ПРЕДИКАТОМ, а не предварительным SELECT.
    expect(await updatePayment(owner, patch)).toBe(false);
    expect(await deletePayment(owner, paymentId)).toBe(false);

    const rows = await refs.current!
      .select({ amount: creditsPayment.amount })
      .from(creditsPayment)
      .where(eq(creditsPayment.id, paymentId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.amount).toBe('1000.00');
  });

  it('свой платёж обновляется и удаляется', async () => {
    const creditId = await createCredit(owner, creditInput({ name: 'Мой кредит' }));
    const paymentId = await createPaymentFor(owner, paymentInput({ creditId }));

    expect(await updatePayment(owner, { id: paymentId, amount: '1234.50' })).toBe(true);
    const updated = await refs.current!
      .select({ amount: creditsPayment.amount })
      .from(creditsPayment)
      .where(eq(creditsPayment.id, paymentId));
    expect(updated[0]!.amount).toBe('1234.50');

    expect(await deletePayment(owner, paymentId)).toBe(true);
    const left = await refs.current!
      .select({ id: creditsPayment.id })
      .from(creditsPayment)
      .where(eq(creditsPayment.id, paymentId));
    expect(left).toHaveLength(0);
  });

  it('перегенерация графика трогает только будущие платежи', async () => {
    const creditId = await createCredit(owner, creditInput({ name: 'Перегенерация', termMonths: 6 }));
    const created = await refs.current!
      .select({ id: creditsPayment.id })
      .from(creditsPayment)
      .where(eq(creditsPayment.creditId, creditId));

    // Первый платёж помечаем оплаченным — он переживает перегенерацию.
    await refs.current!
      .update(creditsPayment)
      .set({ status: 'paid', paidDate: '2026-02-10' })
      .where(eq(creditsPayment.id, created[0]!.id));

    expect(await regenerateSchedule(owner, creditId)).toBe(true);

    const after = await refs.current!
      .select({ id: creditsPayment.id, status: creditsPayment.status })
      .from(creditsPayment)
      .where(eq(creditsPayment.creditId, creditId));
    // 1 оплаченный (на месте) + 6 новых будущих.
    expect(after).toHaveLength(7);
    expect(after.filter((p) => p.status === 'paid')).toHaveLength(1);
    expect(after.filter((p) => p.status === 'scheduled')).toHaveLength(6);
  });

  it('удаление кредита уносит его платежи, а чужие кредиты не трогает', async () => {
    const creditId = await createCredit(owner, creditInput({ name: 'На удаление' }));
    const strangerCreditId = await createCredit(stranger, creditInput({ name: 'Не трогать' }));

    expect(await deleteCredit(owner, strangerCreditId)).toBe(false);
    expect(await deleteCredit(owner, creditId)).toBe(true);

    const rows = await refs.current!
      .select({ id: creditsPayment.id })
      .from(creditsPayment)
      .where(eq(creditsPayment.creditId, creditId));
    expect(rows).toHaveLength(0);

    const credits = await refs.current!
      .select({ id: creditsCredit.id })
      .from(creditsCredit)
      .where(eq(creditsCredit.id, strangerCreditId));
    expect(credits).toHaveLength(1);
  });

  it('детали кредита отдают агрегаты по платежам', async () => {
    const creditId = await createCredit(owner, creditInput({ name: 'Агрегаты', termMonths: 4 }));
    const paymentId = await createPaymentFor(
      owner,
      paymentInput({ creditId, amount: '500', status: 'paid', paidDate: '2026-02-10' }),
    );
    expect(paymentId).toBeGreaterThan(0);

    const detail = await getCreditDetail(owner, creditId);
    expect(detail).not.toBeNull();
    expect(detail!.aggregates.paymentsTotal).toBe(5); // 4 из графика + 1 созданный
    expect(detail!.aggregates.paymentsPaid).toBe(1);
    expect(detail!.aggregates.paidAmount).toBe('500.00');
  });
});

/**
 * Правка говорит правду: «нечего менять» и «не найдено» — разные факты
 * (промт КАРМАНА #964).
 *
 * Раньше сервис отдавал `false` на ПУСТОМ патче, а действие по этому `false`
 * говорило «Кредит не найден» / «Платёж не найден». Но пустой патч — это «менять
 * нечего», а не «объекта нет»: кредит есть, и он мой. Правда была о поле, а не
 * о кредите.
 *
 * Домен «Документы» с этим уже разобрался (промт КАРМАНА #931) — здесь то же
 * самое было ещё в трёх доменах: кредиты, платежи, банки.
 */
describe('правка на пустом патче отвечает правдой (промт КАРМАНА #964)', () => {
  it('свой кредит: менять нечего, но он есть — значит правда', async () => {
    const creditId = await createCredit(owner, creditInput({ name: 'Правка кредита', termMonths: 1 }));
    expect(await updateCredit(owner, { id: creditId })).toBe(true);
  });

  it('чужой кредит: правды нет', async () => {
    const creditId = await createCredit(stranger, creditInput({ name: 'Чужой на правку', termMonths: 1 }));
    expect(await updateCredit(owner, { id: creditId })).toBe(false);
  });

  it('несуществующий кредит: правды нет', async () => {
    expect(await updateCredit(owner, { id: 999_999 })).toBe(false);
  });

  it('свой платёж: менять нечего, но он есть — значит правда', async () => {
    const creditId = await createCredit(owner, creditInput({ name: 'Правка платежа', termMonths: 1 }));
    const paymentId = await createPaymentFor(owner, paymentInput({ creditId }));
    expect(await updatePayment(owner, { id: paymentId })).toBe(true);
  });

  it('чужой платёж: правды нет', async () => {
    const creditId = await createCredit(stranger, creditInput({ name: 'Чужой кредит платежа', termMonths: 1 }));
    const paymentId = await createPaymentFor(stranger, paymentInput({ creditId }));
    expect(await updatePayment(owner, { id: paymentId })).toBe(false);
  });

  it('несуществующий платёж: правды нет', async () => {
    expect(await updatePayment(owner, { id: 999_999 })).toBe(false);
  });
});
