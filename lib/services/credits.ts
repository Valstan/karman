import 'server-only';
import { and, asc, desc, eq, sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { db } from '@/lib/db/client';
import { creditsBank, creditsCredit, creditsPayment } from '@/lib/db/schema';
import { ownership, type SessionUser } from '@/lib/auth/rbac';
import { generateSchedule } from './schedule';
import type { CreditCreateInput, CreditUpdateInput } from '@/lib/validation/credit';
import type { CreditStatus, PaymentStatus, PaymentType } from '@/lib/db/schema';

export type CreditListItem = {
  id: number;
  name: string;
  rawName: string;
  description: string | null;
  amount: string;
  interestRate: string;
  monthlyPayment: string | null;
  paymentType: PaymentType;
  startDate: string;
  status: CreditStatus;
  termMonths: number;
  bankId: number;
  bankName: string;
  bankWebsite: string | null;
};

export type CreditPayment = {
  id: number;
  creditId: number;
  amount: string;
  principalAmount: string | null;
  interestAmount: string | null;
  dueDate: string;
  paidDate: string | null;
  status: PaymentStatus;
};

export type CreditAggregates = {
  paidAmount: string;
  remainingAmount: string;
  paymentsTotal: number;
  paymentsPaid: number;
  paymentsScheduled: number;
  paymentsOverdue: number;
};

export type CreditDetail = CreditListItem & {
  aggregates: CreditAggregates;
  payments: CreditPayment[];
};

const creditColumns = {
  id: creditsCredit.id,
  rawName: creditsCredit.name,
  description: creditsCredit.description,
  amount: creditsCredit.amount,
  interestRate: creditsCredit.interestRate,
  monthlyPayment: creditsCredit.monthlyPayment,
  paymentType: creditsCredit.paymentType,
  startDate: creditsCredit.startDate,
  status: creditsCredit.status,
  termMonths: creditsCredit.termMonths,
  bankId: creditsBank.id,
  bankName: creditsBank.name,
  bankWebsite: creditsBank.website,
};

/**
 * Правило отображения имени кредита: своё имя, а при пустом — имя банка.
 *
 * Правило было написано в ЧЕТЫРЁХ местах (здесь, в `dashboard.ts` — дважды и в
 * `payments.ts`), и это четыре копии одного решения: правка одной молча
 * расходилась с тремя другими. Теперь оно одно — здесь.
 *
 * Возвращается ИМЕННО `rawName`, а не обрезанное: имя хранится как ввёл
 * человек, обрезка — дело отображения, а не правила.
 */
export function creditDisplayName(rawName: string | null | undefined, bankName: string): string {
  return rawName?.trim() ? rawName : bankName;
}

/**
 * Правило владения кредитом — ОДНО место (промт КАРМАНА #964).
 *
 * «Кредит мой» — это `credits_credit.user_id = мой id`. Правило было написано в
 * проекте в ДВУХ видах: предварительным SELECT'ом в `lib/services/payments.ts`
 * (`ownsCredit`) и предикатом в UPDATE/DELETE платежа. Два вида — две копии
 * одного решения: правка одной не трогала вторую, и читающий человек видел два
 * написания одного правила, не зная, какое правильное.
 *
 * `creditId` — либо конкретный кредит (число), либо колонка «кредит платежа»:
 * платёж наследует владение от своего кредита, и выражается это ТОЙ ЖЕ
 * проверкой, а не своей копией.
 */
export function myCredit(user: SessionUser, creditId: number | PgColumn): SQL {
  // `and` отдаёт `undefined`, только если НИ ОДНО условие не задано, — а здесь
  // оба заданы всегда.
  return and(eq(creditsCredit.id, creditId), ownership(user, creditsCredit.userId))!;
}

/**
 * Есть ли такой кредит и он мой — тем же правилом, что и обычная правка.
 *
 * Отдельный ответ на вопрос «а существует ли он вообще» нужен правке на ПУСТОМ
 * патче: там нечего менять, и «нечего менять» — не то же самое, что «кредита
 * нет» (правда была бы о поле, а не о кредите).
 */
export async function creditExists(user: SessionUser, id: number): Promise<boolean> {
  const rows = await db
    .select({ id: creditsCredit.id })
    .from(creditsCredit)
    .where(myCredit(user, id))
    .limit(1);
  return rows.length > 0;
}

/**
 * Правила «сколько платежей» и «сколько денег» по кредитам — ОДНО место.
 *
 * ## Что было
 *
 * Правило «остаток к погашению» (`Σ amount` по платежам `scheduled`/`overdue`)
 * было написано в ЧЕТЫРЁХ местах: трижды в `lib/services/dashboard.ts` (сводка
 * платежей, карточка активного кредита, остаток по банкам) и один раз в
 * этом файле (карточка кредита). «Оплачено» (`Σ amount` по `paid`) — в трёх.
 * Счётчики платежей — семь копий, причём в двух разных написаниях:
 * `COUNT(*)` и `COUNT(creditsPayment.id)` — а это НЕ одно и то же в
 * `LEFT JOIN`: `COUNT(*)` считает и строку кредита без платежей.
 *
 * Четыре копии одного правила — это четыре места правды: пока все дают один
 * результат, код «правильный», а правка одной копии не трогает остальные
 * три. Именно это чинили нитки #557 и #903 — там же, где правило стало
 * одно.
 *
 * ## Почему `COUNT(creditsPayment.id)`, а не `COUNT(*)`
 *
 * Формула выбрана та, что верна в ЛЮБОМ соединении: `COUNT(id)` считает
 * платежи, `COUNT(*)` в `LEFT JOIN` считает ещё и кредиты без платежей.
 * В `INNER JOIN`-запросах (сводка платежей) разницы нет — там id платежа
 * никогда не null.
 */
export const paymentsTotalSql = sql<number>`COUNT(${creditsPayment.id})::int`;
export const paymentsPaidSql = sql<number>`COUNT(${creditsPayment.id}) FILTER (WHERE ${creditsPayment.status} = 'paid')::int`;
export const paymentsScheduledSql = sql<number>`COUNT(${creditsPayment.id}) FILTER (WHERE ${creditsPayment.status} = 'scheduled')::int`;
export const paymentsOverdueSql = sql<number>`COUNT(${creditsPayment.id}) FILTER (WHERE ${creditsPayment.status} = 'overdue')::int`;
export const paidAmountSql = sql<string>`COALESCE(SUM(${creditsPayment.amount}) FILTER (WHERE ${creditsPayment.status} = 'paid'), 0)::text`;
export const remainingAmountSql = sql<string>`COALESCE(SUM(${creditsPayment.amount}) FILTER (WHERE ${creditsPayment.status} IN ('scheduled', 'overdue')), 0)::text`;

function withDisplayName(row: Omit<CreditListItem, 'name'>): CreditListItem {
  return { ...row, name: creditDisplayName(row.rawName, row.bankName) };
}

export async function listCredits(user: SessionUser): Promise<CreditListItem[]> {
  const rows = await db
    .select(creditColumns)
    .from(creditsCredit)
    .innerJoin(creditsBank, eq(creditsBank.id, creditsCredit.bankId))
    .where(ownership(user, creditsCredit.userId))
    .orderBy(desc(creditsCredit.startDate), desc(creditsCredit.id));
  return rows.map(withDisplayName);
}

async function findCredit(user: SessionUser, id: number): Promise<CreditListItem | null> {
  const rows = await db
    .select(creditColumns)
    .from(creditsCredit)
    .innerJoin(creditsBank, eq(creditsBank.id, creditsCredit.bankId))
    .where(myCredit(user, id))
    .limit(1);
  return rows[0] ? withDisplayName(rows[0]) : null;
}

export async function getCreditDetail(user: SessionUser, id: number): Promise<CreditDetail | null> {
  const credit = await findCredit(user, id);
  if (!credit) {
    return null;
  }

  const [aggRow] = await db
    .select({
      paidAmount: paidAmountSql,
      remainingAmount: remainingAmountSql,
      paymentsTotal: paymentsTotalSql,
      paymentsPaid: paymentsPaidSql,
      paymentsScheduled: paymentsScheduledSql,
      paymentsOverdue: paymentsOverdueSql,
    })
    .from(creditsPayment)
    .where(eq(creditsPayment.creditId, id));

  const payments = await db
    .select({
      id: creditsPayment.id,
      creditId: creditsPayment.creditId,
      amount: creditsPayment.amount,
      principalAmount: creditsPayment.principalAmount,
      interestAmount: creditsPayment.interestAmount,
      dueDate: creditsPayment.dueDate,
      paidDate: creditsPayment.paidDate,
      status: creditsPayment.status,
    })
    .from(creditsPayment)
    .where(eq(creditsPayment.creditId, id))
    .orderBy(asc(creditsPayment.dueDate), asc(creditsPayment.id));

  return {
    ...credit,
    aggregates: aggRow ?? {
      paidAmount: '0',
      remainingAmount: '0',
      paymentsTotal: 0,
      paymentsPaid: 0,
      paymentsScheduled: 0,
      paymentsOverdue: 0,
    },
    payments,
  };
}

export async function createCredit(user: SessionUser, input: CreditCreateInput): Promise<number> {
  return db.transaction(async (tx) => {
    const [created] = await tx
      .insert(creditsCredit)
      .values({
        name: input.name ?? '',
        description: input.description || null,
        amount: input.amount,
        interestRate: input.interestRate,
        monthlyPayment: input.monthlyPayment ?? null,
        paymentType: input.paymentType,
        startDate: input.startDate,
        status: input.status,
        termMonths: input.termMonths,
        bankId: input.bankId,
        userId: user.id,
      })
      .returning({ id: creditsCredit.id });

    const creditId = created!.id;

    if (input.generateSchedule) {
      const schedule = generateSchedule({
        amount: input.amount,
        annualRatePercent: input.interestRate,
        termMonths: input.termMonths,
        startDate: input.startDate,
        paymentType: input.paymentType,
        monthlyPayment: input.monthlyPayment,
      });
      if (schedule.length > 0) {
        await tx.insert(creditsPayment).values(
          schedule.map((s) => ({
            creditId,
            amount: s.amount,
            // principal/interest в БД NOT NULL; для типа «other» график их не
            // считает (null) → пишем '0.00' (разбивка не определена).
            principalAmount: s.principalAmount ?? '0.00',
            interestAmount: s.interestAmount ?? '0.00',
            dueDate: s.dueDate,
            status: s.status,
          })),
        );
      }
    }

    return creditId;
  });
}

export async function updateCredit(user: SessionUser, input: CreditUpdateInput): Promise<boolean> {
  const { id, ...fields } = input;
  const patch: Record<string, unknown> = {};
  if (fields.name !== undefined) patch.name = fields.name;
  if (fields.description !== undefined) patch.description = fields.description || null;
  if (fields.bankId !== undefined) patch.bankId = fields.bankId;
  if (fields.amount !== undefined) patch.amount = fields.amount;
  if (fields.interestRate !== undefined) patch.interestRate = fields.interestRate;
  if (fields.monthlyPayment !== undefined) patch.monthlyPayment = fields.monthlyPayment;
  if (fields.paymentType !== undefined) patch.paymentType = fields.paymentType;
  if (fields.startDate !== undefined) patch.startDate = fields.startDate;
  if (fields.status !== undefined) patch.status = fields.status;
  if (fields.termMonths !== undefined) patch.termMonths = fields.termMonths;

  if (Object.keys(patch).length === 0) {
    // Менять нечего — но это НЕ значит «кредита нет». Кредит есть, и он мой:
    // пустой патч приходит, когда править нечего (форма шлёт все поля, но вызов
    // может прийти и напрямую). Раньше здесь возвращался false, и действие
    // говорило «Кредит не найден» — правда была о поле, а не о кредите.
    // Проверка владения — та же, что и у обычной правки.
    return await creditExists(user, id);
  }
  patch.updatedAt = sql`NOW()`;

  const result = await db
    .update(creditsCredit)
    .set(patch)
    .where(myCredit(user, id))
    .returning({ id: creditsCredit.id });

  return result.length > 0;
}

export async function deleteCredit(user: SessionUser, id: number): Promise<boolean> {
  // FK credits_payment.credit_id — БЕЗ ON DELETE CASCADE (Django каскадит в коде),
  // поэтому сначала удаляем платежи, затем кредит — в одной транзакции.
  return db.transaction(async (tx) => {
    const [owned] = await tx
      .select({ id: creditsCredit.id })
      .from(creditsCredit)
      .where(and(eq(creditsCredit.id, id), ownership(user, creditsCredit.userId)))
      .limit(1);
    if (!owned) {
      return false;
    }
    await tx.delete(creditsPayment).where(eq(creditsPayment.creditId, id));
    await tx.delete(creditsCredit).where(eq(creditsCredit.id, id));
    return true;
  });
}

/**
 * Перегенерация графика: удаляет только будущие `scheduled` платежи и
 * создаёт новый график. Оплаченные (`paid`) и просроченные строки не трогаются.
 */
export async function regenerateSchedule(user: SessionUser, id: number): Promise<boolean> {
  const credit = await findCredit(user, id);
  if (!credit) {
    return false;
  }

  const schedule = generateSchedule({
    amount: credit.amount,
    annualRatePercent: credit.interestRate,
    termMonths: credit.termMonths,
    startDate: credit.startDate,
    paymentType: credit.paymentType,
    monthlyPayment: credit.monthlyPayment,
  });

  await db.transaction(async (tx) => {
    await tx
      .delete(creditsPayment)
      .where(and(eq(creditsPayment.creditId, id), eq(creditsPayment.status, 'scheduled')));
    if (schedule.length > 0) {
      await tx.insert(creditsPayment).values(
        schedule.map((s) => ({
          creditId: id,
          amount: s.amount,
          principalAmount: s.principalAmount ?? '0.00',
          interestAmount: s.interestAmount ?? '0.00',
          dueDate: s.dueDate,
          status: s.status,
        })),
      );
    }
  });

  return true;
}
