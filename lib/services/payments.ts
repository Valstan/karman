import 'server-only';
import { and, asc, desc, eq, exists, sql, type SQL } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { creditsBank, creditsCredit, creditsPayment } from '@/lib/db/schema';
import { ownership, type SessionUser } from '@/lib/auth/rbac';
import { creditDisplayName, creditExists, myCredit } from '@/lib/services/credits';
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
 * Правило владения платежом — ОДНО место (промт КАРМАНА #964).
 *
 * Владение платежом наследуется от кредита: платёж мой тогда и только тогда,
 * когда мой кредит, которому он принадлежит.
 *
 * Исключения для суперпользователя здесь нет намеренно — оно снято вместе с
 * исключением в `ownership()` (решение владельца 2026-09-03), иначе платежи
 * остались бы единственной доменной сущностью, которую владелец видит у чужого
 * человека.
 *
 * Правило было написано в проекте в ДВУХ видах — предварительным SELECT'ом
 * (`ownsCredit`, своя копия) и предикатом `exists(...)` в UPDATE и DELETE
 * платежа. Виды разъезжались молча: правка одной копии не трогала другую, а
 * читающий человек видел два написания одного правила и не мог решить, какое
 * правильное. Теперь оно одно — здесь, а владение кредитом — в
 * `myCredit()` (`lib/services/credits.ts`).
 *
 * Проверка владения платежом живёт В ПРЕДИКАТЕ запроса, а не предварительным
 * SELECT: иначе между проверкой и записью успевает измениться owner_id кредита.
 * Соседние сервисы (`credits.ts`, `documents.ts`) так и сделаны.
 *
 * `createPayment` проверяет не платёж, а КРЕДИТ (`creditExists` в модуле кредитов) —
 * до вставки. Это единственное предварительное SELECT в модуле, и окно тут
 * недостижимо: `credits_credit.user_id` не пишется ни одним путём записи, то есть
 * владелец кредита не меняется.
 */
function myPayment(user: SessionUser, paymentId: number): SQL {
  return and(
    eq(creditsPayment.id, paymentId),
    exists(
      db
        .select({ one: sql`1` })
        .from(creditsCredit)
        .where(myCredit(user, creditsPayment.creditId)),
    ),
  )!;
}

/**
 * Есть ли такой платёж и он мой — тем же правилом, что и обычная правка.
 *
 * Отдельный ответ нужен правке на ПУСТОМ патче: там нечего менять, и «нечего
 * менять» — не то же самое, что «платежа нет» (правда была бы о поле, а не о
 * платеже).
 */
async function paymentExists(user: SessionUser, paymentId: number): Promise<boolean> {
  const rows = await db
    .select({ id: creditsPayment.id })
    .from(creditsPayment)
    .where(myPayment(user, paymentId))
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
  // Кредит должен быть мой — тем же правилом владения, что и у правки кредита
  // (`creditExists` в модуле кредитов).
  if (!(await creditExists(user, input.creditId))) {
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
    // Менять нечего — но это НЕ значит «платежа нет». Платёж есть, и он мой:
    // пустой патч приходит, когда править нечего (форма шлёт все поля, но вызов
    // может прийти и напрямую). Раньше здесь возвращался false, и действие
    // говорило «Платёж не найден» — правда была о поле, а не о платеже.
    // Проверка владения — та же, что и у обычной правки.
    return await paymentExists(user, input.id);
  }

  // Владение — В ПРЕДИКАТЕ, а не предварительным SELECT: иначе между проверкой и
  // записью успевает измениться owner_id кредита.
  const result = await db
    .update(creditsPayment)
    .set(patch)
    .where(myPayment(user, input.id))
    .returning({ id: creditsPayment.id });
  return result.length > 0;
}

export async function deletePayment(user: SessionUser, id: number): Promise<boolean> {
  const result = await db
    .delete(creditsPayment)
    .where(myPayment(user, id))
    .returning({ id: creditsPayment.id });
  return result.length > 0;
}
