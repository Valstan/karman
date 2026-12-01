import 'server-only';
import { and, asc, desc, eq, exists, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { creditsBank, creditsCredit, creditsPayment } from '@/lib/db/schema';
import { ownership, type SessionUser } from '@/lib/auth/rbac';
import { creditDisplayName } from '@/lib/services/credits';
import type { PaymentCreateInput, PaymentUpdateInput } from '@/lib/validation/payment';
import type { PaymentStatus } from '@/lib/db/schema';

export type PaymentListItem = {
  id: number;
  creditId: number;
  creditName: string;
  bankName: string;
  amount: string;
  principalAmount: string | null;
  interestAmount: string | null;
  dueDate: string;
  paidDate: string | null;
  status: PaymentStatus;
};

/**
 * Владение платежом наследуется от кредита.
 *
 * Исключения для суперпользователя здесь нет намеренно — оно снято вместе с
 * исключением в `ownership()` (решение владельца 2026-09-03), иначе платежи
 * остались бы единственной доменной сущностью, которую владелец видит у чужого
 * человека.
 *
 * Проверка живёт В ПРЕДИКАТЕ запроса, а не предварительным SELECT: иначе между
 * проверкой и записью успевает измениться owner_id кредита. Соседние сервисы
 * (`credits.ts`, `documents.ts`) так и сделаны; здесь был единственным
 * исключением — предварительный SELECT с собственной копией правила, из-за
 * чего правило владения платежом жило в ДВУХ местах и разъезжалось.
 */
async function ownsCredit(user: SessionUser, creditId: number): Promise<boolean> {
  const rows = await db
    .select({ userId: creditsCredit.userId })
    .from(creditsCredit)
    .where(and(eq(creditsCredit.id, creditId), ownership(user, creditsCredit.userId)))
    .limit(1);
  return rows.length > 0;
}

export async function listPayments(user: SessionUser): Promise<PaymentListItem[]> {
  const rows = await db
    .select({
      id: creditsPayment.id,
      creditId: creditsPayment.creditId,
      rawCreditName: creditsCredit.name,
      bankName: creditsBank.name,
      amount: creditsPayment.amount,
      principalAmount: creditsPayment.principalAmount,
      interestAmount: creditsPayment.interestAmount,
      dueDate: creditsPayment.dueDate,
      paidDate: creditsPayment.paidDate,
      status: creditsPayment.status,
    })
    .from(creditsPayment)
    .innerJoin(creditsCredit, eq(creditsCredit.id, creditsPayment.creditId))
    .innerJoin(creditsBank, eq(creditsBank.id, creditsCredit.bankId))
    .where(ownership(user, creditsCredit.userId))
    .orderBy(asc(creditsPayment.dueDate), desc(creditsPayment.id));

  return rows.map(({ rawCreditName, ...r }) => ({
    ...r,
    creditName: creditDisplayName(rawCreditName, r.bankName),
  }));
}

export async function createPayment(user: SessionUser, input: PaymentCreateInput): Promise<number | null> {
  if (!(await ownsCredit(user, input.creditId))) {
    return null;
  }
  const [created] = await db
    .insert(creditsPayment)
    .values({
      creditId: input.creditId,
      amount: input.amount,
      // principal/interest в БД NOT NULL — при отсутствии пишем '0.00'.
      principalAmount: input.principalAmount ?? '0.00',
      interestAmount: input.interestAmount ?? '0.00',
      dueDate: input.dueDate,
      paidDate: input.paidDate ?? null,
      status: input.status,
    })
    .returning({ id: creditsPayment.id });
  return created!.id;
}

export async function updatePayment(user: SessionUser, input: PaymentUpdateInput): Promise<boolean> {
  const patch: Record<string, unknown> = {};
  if (input.amount !== undefined) patch.amount = input.amount;
  // principal/interest в БД NOT NULL — явный null из формы превращаем в '0.00'.
  // Ключа нет → поля не трогаем: именно это отличает «не передали» от «стёрли»
  // (аудит #057, H3 — кнопка «отметить оплаченным» шлёт только status и paidDate).
  if (input.principalAmount !== undefined) patch.principalAmount = input.principalAmount ?? '0.00';
  if (input.interestAmount !== undefined) patch.interestAmount = input.interestAmount ?? '0.00';
  if (input.dueDate !== undefined) patch.dueDate = input.dueDate;
  if (input.paidDate !== undefined) patch.paidDate = input.paidDate;
  if (input.status !== undefined) patch.status = input.status;

  if (Object.keys(patch).length === 0) {
    return false;
  }

  // Владение — В ПРЕДИКАТЕ, а не предварительным SELECT: иначе между проверкой и
  // записью успевает измениться owner_id кредита.
  const result = await db
    .update(creditsPayment)
    .set(patch)
    .where(
      and(
        eq(creditsPayment.id, input.id),
        exists(
          db
            .select({ one: sql`1` })
            .from(creditsCredit)
            .where(and(eq(creditsCredit.id, creditsPayment.creditId), ownership(user, creditsCredit.userId))),
        ),
      ),
    )
    .returning({ id: creditsPayment.id });
  return result.length > 0;
}

export async function deletePayment(user: SessionUser, id: number): Promise<boolean> {
  const result = await db
    .delete(creditsPayment)
    .where(
      and(
        eq(creditsPayment.id, id),
        exists(
          db
            .select({ one: sql`1` })
            .from(creditsCredit)
            .where(and(eq(creditsCredit.id, creditsPayment.creditId), ownership(user, creditsCredit.userId))),
        ),
      ),
    )
    .returning({ id: creditsPayment.id });
  return result.length > 0;
}
