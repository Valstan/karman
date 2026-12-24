import 'server-only';
import { sql, type SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { db } from '@/lib/db/client';

/**
 * Одно место для двух одинаковых вопросов к строке, которые домены задавали
 * своими копиями:
 *
 * - «есть ли строка по этому предикату» — `rowExists`;
 * - «удалена ли строка по этому предикату» — `deleteRow`.
 *
 * Предикат владения приходит СНАРУЖИ (`myAccount`, `myCredit`, `myReminder`):
 * модуль не решает, что такое «моя строка», он лишь одинаково спрашивает базу.
 * Возврат — факт, а не число строк: удаление возвращает `true` только если
 * DELETE действительно задел строку (а не «строка была, но её уже удалили»).
 */

/** Есть ли строка, удовлетворяющая предикату. */
export async function rowExists(table: PgTable, where: SQL): Promise<boolean> {
  const rows = await db
    .select({ one: sql`1` })
    .from(table)
    .where(where)
    .limit(1);
  return rows.length > 0;
}

/** Удалена ли строка, удовлетворяющая предикату. */
export async function deleteRow(table: PgTable, where: SQL): Promise<boolean> {
  const rows = await db
    .delete(table)
    .where(where)
    .returning({ one: sql`1` });
  return rows.length > 0;
}
