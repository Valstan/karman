import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import { reminder, reminderSchedule } from '@/lib/db/schema';
import { createReminder, updateReminder } from '@/lib/services/reminders';
import type { SessionUser } from '@/lib/auth/rbac';
import type { ReminderUpdateInput } from '@/lib/validation/reminder';

/**
 * Домен напоминаний на поднятой базе: напоминание и его расписание — одна
 * целостная единица (промт КАРМАНА #469).
 *
 * Что тут проверяется:
 *
 * 1. Напоминание без строки расписания («сирота») — реальное состояние: создание
 *    дайджеста шло двумя вставками без общей транзакции, и обрыв между ними
 *    оставлял напоминание без расписания. Такое напоминание не попадает в
 *    due-scan (сканируется расписание) и молча перестаёт срабатывать.
 * 2. Правка такого напоминания не должна теряться молча: пользователь изменил
 *    напоминание, а метод вернул «да» — и расписания как не было, так и нет.
 * 3. Контроль: у обычного напоминания правка меняет спеку и следующее срабатывание.
 *
 * Изоляция: своя БД на файл (холодный бут pglite стоит 10–25 с), все утверждения
 * привязаны к СВОИМ id, а не к «первому в списке».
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

beforeAll(async () => {
  const t = await createTestDb();
  pg = t.pg;
  refs.current = t.db;
});

afterAll(async () => {
  await pg?.close();
});

/** Валидный вход правки: разовый повтор с якорем в будущем. */
function updateInput(id: number, title: string): ReminderUpdateInput {
  return {
    id,
    title,
    body: 'тело',
    at: '2030-01-02T10:00',
    priority: 'normal',
    silent: false,
    repeat: 'daily',
    interval: 1,
    weekdays: [],
    dates: [],
    endType: 'never',
    businessDaysOnly: false,
    quietEnabled: false,
  } as unknown as ReminderUpdateInput;
}

/** Напоминание без строки расписания — «сирота». */
async function orphanReminder(userId: number): Promise<number> {
  const [row] = await refs.current!
    .insert(reminder)
    .values({
      userId,
      title: 'Сирота',
      bodyTemplate: '',
      sourceType: 'freeform',
      priority: 'normal',
      silent: false,
      status: 'active',
    })
    .returning({ id: reminder.id });
  return row!.id;
}

async function schedulesOf(reminderId: number) {
  return refs.current!
    .select()
    .from(reminderSchedule)
    .where(eq(reminderSchedule.reminderId, reminderId));
}

describe('напоминания: правка не теряется молча', () => {
  it('у обычного напоминания правка меняет спеку и следующее срабатывание', async () => {
    const id = await createReminder(owner, {
      title: 'Обычное',
      body: 'тело',
      at: '2030-01-02T10:00',
      priority: 'normal',
      silent: false,
      repeat: 'daily',
      interval: 1,
      weekdays: [],
      dates: [],
      endType: 'never',
      businessDaysOnly: false,
      quietEnabled: false,
    } as unknown as Parameters<typeof createReminder>[1]);

    const before = await schedulesOf(id);
    expect(before).toHaveLength(1);

    const ok = await updateReminder(owner, updateInput(id, 'Переименовано'));
    expect(ok).toBe(true);

    const after = await schedulesOf(id);
    expect(after).toHaveLength(1);
    expect(after[0]!.spec).toMatchObject({ kind: 'recurring', freq: 'daily' });
    expect(after[0]!.nextFireAt).not.toBeNull();
    const [row] = await refs.current!
      .select({ title: reminder.title })
      .from(reminder)
      .where(eq(reminder.id, id));
    expect(row!.title).toBe('Переименовано');
  });

  it('правка напоминания-сироты создаёт ему расписание (правка не теряется молча)', async () => {
    const id = await orphanReminder(owner.id);
    expect(await schedulesOf(id)).toHaveLength(0);

    const ok = await updateReminder(owner, updateInput(id, 'Переименовано'));
    expect(ok).toBe(true);

    const after = await schedulesOf(id);
    expect(after).toHaveLength(1);
    expect(after[0]!.nextFireAt).not.toBeNull();
    expect(after[0]!.spec).toMatchObject({ kind: 'recurring', freq: 'daily' });
  });
});
