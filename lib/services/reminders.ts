import 'server-only';
import { and, desc, eq, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { db } from '@/lib/db/client';
import { reminder, reminderSchedule } from '@/lib/db/schema';
import { ownership, type SessionUser } from '@/lib/auth/rbac';
import { computeNextFire } from '@/lib/reminders/schedule';
import { buildReminderSpec, mergeScheduleSource } from '@/lib/reminders/spec-build';
import type { ScheduleSpec } from '@/lib/reminders/types';
import type { ReminderCreateInput, ReminderUpdateInput } from '@/lib/validation/reminder';

export type ReminderListItem = {
  id: number;
  title: string;
  body: string;
  priority: 'normal' | 'high';
  silent: boolean;
  status: 'active' | 'paused' | 'done' | 'archived';
  /** Полная спека расписания — UI выводит человекочитаемо и префиллит форму. */
  spec: ScheduleSpec | null;
  nextFireAt: string | null;
  lastFiredAt: string | null;
};

export async function listReminders(user: SessionUser): Promise<ReminderListItem[]> {
  const rows = await db
    .select({
      id: reminder.id,
      title: reminder.title,
      body: reminder.bodyTemplate,
      priority: reminder.priority,
      silent: reminder.silent,
      status: reminder.status,
      spec: reminderSchedule.spec,
      nextFireAt: reminderSchedule.nextFireAt,
      lastFiredAt: reminderSchedule.lastFiredAt,
    })
    .from(reminder)
    .leftJoin(reminderSchedule, eq(reminderSchedule.reminderId, reminder.id))
    .where(ownership(user, reminder.userId))
    .orderBy(desc(reminder.id));

  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    body: r.body,
    priority: r.priority,
    silent: r.silent,
    status: r.status,
    spec: r.spec,
    nextFireAt: r.nextFireAt,
    lastFiredAt: r.lastFiredAt,
  }));
}

export async function createReminder(user: SessionUser, input: ReminderCreateInput): Promise<number> {
  const spec = buildReminderSpec(input);
  const nextFireAt = computeNextFire(spec, new Date().toISOString(), 0);
  return db.transaction(async (tx) => {
    const [created] = await tx
      .insert(reminder)
      .values({
        userId: user.id,
        title: input.title,
        bodyTemplate: input.body ?? '',
        sourceType: 'freeform',
        priority: input.priority,
        silent: input.silent ?? false,
        status: 'active',
      })
      .returning({ id: reminder.id });

    await tx.insert(reminderSchedule).values({ reminderId: created!.id, spec, nextFireAt });
    return created!.id;
  });
}

/**
 * Правило владения напоминанием — ОДНО место (промт КАРМАНА #1102).
 *
 * «Напоминание моё» — это `reminder.user_id = мой id`. Правило было написано в
 * проекте в ДВУХ видах: предварительным SELECT'ом (`ownedReminderId`) и
 * предикатом в UPDATE и DELETE. Два вида — две копии одного решения: правка
 * одной не трогала вторую. Хуже: в ЭТОМ ЖЕ файле `deleteReminder` и
 * `setReminderStatus` уже писали владение предикатом, а `updateReminder` —
 * предварительным SELECT'ом. Читающий человек видел два написания одного
 * правила в одном модуле и не мог решить, какое правильное.
 *
 * Проверка владения живёт В ПРЕДИКАТЕ запроса: иначе между проверкой и
 * записью успевает измениться владелец, и правка уезжает в чужую строку.
 */
export function myReminder(user: SessionUser, reminderId: number | PgColumn): SQL {
  // `and` отдаёт `undefined`, только если НИ ОДНО условие не задано, — а здесь
  // оба заданы всегда.
  return and(eq(reminder.id, reminderId), ownership(user, reminder.userId))!;
}

export async function updateReminder(user: SessionUser, input: ReminderUpdateInput): Promise<boolean> {
  return db.transaction(async (tx) => {
    // Правка — это ПАТЧ: «не передали» ≠ «стёрли». Поле пишется, только если его
    // прислали.
    //
    // Раньше схема правки наследовала умолчания схемы создания (в Zod v4
    // `.partial()` умолчаний НЕ снимает), и сервис писал поля безусловно: правка
    // без тела стирала тело, без приоритета — сбрасывала приоритет, а без режима
    // повтора превращала ЕЖЕНЕДЕЛЬНОЕ напоминание в РАЗОВОЕ (режим, дни недели и
    // даты доезжали пустыми). Человек видел «сохранено» — а половина напоминания
    // исчезала молча.
    const patch: Record<string, unknown> = {};
    if (input.title !== undefined) patch.title = input.title;
    if (input.body !== undefined) patch.bodyTemplate = input.body;
    if (input.priority !== undefined) patch.priority = input.priority;
    if (input.silent !== undefined) patch.silent = input.silent;
    patch.status = 'active'; // повторное сохранение возвращает в активное

    // Владение — В ПРЕДИКАТЕ, а не предварительным SELECT (см. `myReminder`).
    // И число задетых строк смотрится явно: раньше правка возвращала «да»
    // даже тогда, когда UPDATE не задел НИ ОДНОЙ строки (напоминание успели
    // удалить), — а дальше код доходил до вставки расписания для несуществующего
    // напоминания и ронял правку ошибкой базы.
    const updated = await tx
      .update(reminder)
      .set(patch)
      .where(myReminder(user, input.id))
      .returning({ id: reminder.id });
    if (updated.length === 0) {
      // Напоминания нет (удалили) или оно не моё. Расписание не трогаем: правки
      // не было — и вставлять строку расписания не для чего.
      return false;
    }

    // Спека — из ТЕКУЩЕЙ спеки и присланного: не переданное не меняем. Сама
    // текущая спека читается после проверки владения, то есть уже для СВОЕГО
    // напоминания.
    const current = await tx
      .select({ spec: reminderSchedule.spec })
      .from(reminderSchedule)
      .where(eq(reminderSchedule.reminderId, input.id))
      .limit(1);
    const spec = buildReminderSpec(mergeScheduleSource(current[0]?.spec ?? null, input));
    const nextFireAt = computeNextFire(spec, new Date().toISOString(), 0);

    const schedule = await tx
      .update(reminderSchedule)
      .set({ spec, nextFireAt, fireCount: 0, lastFiredAt: null })
      .where(eq(reminderSchedule.reminderId, input.id))
      .returning({ id: reminderSchedule.id });
    // Строки расписания может не быть («сирота»: напоминание создано, расписание
    // потерялось). Раньше UPDATE не задевал ничего, а метод возвращал true — правка
    // владельца терялась молча, и напоминание так и не срабатывало. Теперь
    // недостающее расписание создаётся: правка обязана дойти до дела.
    if (schedule.length === 0) {
      await tx.insert(reminderSchedule).values({ reminderId: input.id, spec, nextFireAt });
    }
    return true;
  });
}

export async function deleteReminder(user: SessionUser, id: number): Promise<boolean> {
  const result = await db
    .delete(reminder)
    .where(myReminder(user, id))
    .returning({ id: reminder.id });
  return result.length > 0;
}

export async function setReminderStatus(
  user: SessionUser,
  id: number,
  status: 'active' | 'paused',
): Promise<boolean> {
  const result = await db
    .update(reminder)
    .set({ status })
    .where(myReminder(user, id))
    .returning({ id: reminder.id });
  return result.length > 0;
}
