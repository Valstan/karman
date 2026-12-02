import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { eq, sql } from 'drizzle-orm';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import { authUser, reminder, reminderSchedule, telegramLink } from '@/lib/db/schema';
import {
  reconcileDomainReminders,
  reminderSyncEnabled,
} from '@/lib/services/reminder-sync';
import { RULE_DIGEST } from '@/lib/reminders/domain-templates';

/**
 * Гейт следа за синхронизацией доменных напоминаний (мандат brain 19.11, портретный
 * разбор D-238).
 *
 * «Синхронизация доменных напоминаний раз в 25 секунд пишет и удаляет строки в прод-БД,
 * и следа нет: роут отдаёт JSON и в консоль не пишет, воркер логирует только ошибку».
 * Просят след на КАЖДЫЙ проход, выключатель рядом с задачей и тест, который падает,
 * если задача снова станет молчаливой. Этот тест — тот самый страж.
 */
const refs = vi.hoisted(() => ({ current: undefined as TestDb | undefined }));
vi.mock('@/lib/db/client', () => ({
  get db() {
    return refs.current;
  },
}));

let pg: PGlite | undefined;
let logs: string[] = [];
let logSpy: ReturnType<typeof vi.spyOn> | undefined;

const OWNER_ID = 1; // admin из scripts/bootstrap.sql

beforeEach(async () => {
  const t = await createTestDb();
  pg = t.pg;
  refs.current = t.db;
  logs = [];
  logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map((arg) => String(arg)).join(' '));
  });
});

afterEach(async () => {
  logSpy?.mockRestore();
  delete process.env.REMINDER_SYNC_ENABLED;
  await pg?.close();
});

/** Пользователь с активным чатом (получает дайджест). Админ уже есть в тестовой БД. */
async function linkedUser() {
  await refs.current!
    .insert(telegramLink)
    .values({ userId: OWNER_ID, chatId: 42, isActive: true });
}

/** Пользователь без чата (его дайджест должен быть удалён). */
async function unlinkedUser(userId: number) {
  await refs.current!
    .insert(authUser)
    .values({
      id: userId,
      username: `u${userId}`,
      password: 'x',
      email: `u${userId}@example.test`,
    })
    .onConflictDoNothing();
  await refs.current!
    .insert(reminder)
    .values({
      userId,
      title: 'Сводка KARMAN',
      bodyTemplate: '',
      sourceType: 'digest',
      ruleId: RULE_DIGEST,
      priority: 'normal',
      silent: false,
      status: 'active',
    });
}

/**
 * Дайджест БЕЗ строки расписания — «сирота».
 *
 * Так он и появляется: создание дайджеста шло двумя вставками (напоминание, потом
 * расписание) БЕЗ общей транзакции, и обрыв между ними оставлял напоминание без
 * расписания навсегда: в due-scan оно не попадает (сканируется расписание), то
 * есть ежедневная сводка молча переставала приходить.
 */
async function orphanDigest(userId: number) {
  await refs.current!
    .insert(reminder)
    .values({
      userId,
      title: 'Сводка KARMAN',
      bodyTemplate: '',
      sourceType: 'digest',
      ruleId: RULE_DIGEST,
      priority: 'normal',
      silent: false,
      status: 'active',
    });
}

describe('синхронизация доменных напоминаний: след, выключатель, страж', () => {
  it('пишет след на КАЖДЫЙ проход — даже когда ничего не изменилось', async () => {
    await linkedUser();
    // Первый проход создаст дайджест, второй ничего не изменит — след обязан быть оба раза.
    await reconcileDomainReminders();
    logs.length = 0;
    await reconcileDomainReminders();

    const trace = logs.filter((line) => line.includes('синхронизация доменных напоминаний'));
    expect(trace).toHaveLength(1);
    expect(trace[0]).toContain('удалено 0');
    expect(trace[0]).toContain('создано 0');
  });

  it('выключатель REMINDER_SYNC_ENABLED снимает задачу и говорит об этом следом', async () => {
    await linkedUser();
    process.env.REMINDER_SYNC_ENABLED = '0';

    const result = await reconcileDomainReminders();

    expect(result.disabled).toBe(true);
    expect(result.created).toBe(0);
    expect(logs.some((line) => line.includes('выключена'))).toBe(true);
    // В базе дайджеста нет — задача действительно снята.
    const rows = await refs.current!
      .select({ id: reminder.id })
      .from(reminder)
      .where(eq(reminder.sourceType, 'digest'));
    expect(rows).toHaveLength(0);
  });

  it('выключатель по умолчанию включён, а явное «0» выключает', () => {
    expect(reminderSyncEnabled()).toBe(true);
    process.env.REMINDER_SYNC_ENABLED = '0';
    expect(reminderSyncEnabled()).toBe(false);
    process.env.REMINDER_SYNC_ENABLED = 'false';
    expect(reminderSyncEnabled()).toBe(false);
    process.env.REMINDER_SYNC_ENABLED = '1';
    expect(reminderSyncEnabled()).toBe(true);
  });

  it('создаёт дайджест привязанному и удаляет дайджест отвязавшегося', async () => {
    await linkedUser();
    await unlinkedUser(99);

    const result = await reconcileDomainReminders();

    expect(result.created).toBe(1);
    expect(result.deleted).toBe(1);
    const rows = await refs.current!
      .select({ userId: reminder.userId })
      .from(reminder)
      .where(eq(reminder.sourceType, 'digest'));
    expect(rows.map((row) => row.userId)).toEqual([OWNER_ID]);
  });

  it('страж: след пишется всегда — тест падает, если его убрать', async () => {
    await linkedUser();
    await reconcileDomainReminders();
    // Проверка не «логика, а лог»: если строка следа исчезнет — падаем.
    const hasTrace = logs.some((line) => line.includes('синхронизация доменных напоминаний'));
    expect(hasTrace).toBe(true);
    expect(logs.some((line) => line.includes('удалено'))).toBe(true);
  });
});

/**
 * Целостность пары «напоминание ↔ расписание».
 *
 * Напоминание без расписания — сирота: в due-scan оно не попадает (сканируется
 * расписание), поэтому ежедневная сводка молча перестаёт приходить. Синхронизация
 * для этого случая и существует, но починить она не могла: UPDATE по
 * `reminder_id` не задевал отсутствующую строку, а счётчик «починено» и след в логе
 * всё равно рапортовали об успехе — то есть след врал ровно тогда, когда чинить
 * было нечего.
 */
describe('синхронизация: целостность «напоминание ↔ расписание»', () => {
  it('починяет дайджест-сироту: расписание появляется и срабатывание назначено', async () => {
    await linkedUser();
    await orphanDigest(OWNER_ID);

    const result = await reconcileDomainReminders();

    const schedules = await refs.current!.select().from(reminderSchedule);
    expect(schedules).toHaveLength(1);
    expect(schedules[0]!.nextFireAt).not.toBeNull();
    // Срабатывание — в будущем, иначе «починенное» расписание сразу уйдёт в due-scan.
    expect(new Date(schedules[0]!.nextFireAt!).getTime()).toBeGreaterThan(Date.now());
    expect(result.repaired).toBe(1);
  });

  it('починка не трогает рабочее расписание (прогресс и пауза сохраняются)', async () => {
    await linkedUser();
    await reconcileDomainReminders();
    const before = await refs.current!.select().from(reminderSchedule);
    expect(before[0]!.nextFireAt).not.toBeNull();

    const result = await reconcileDomainReminders();

    const after = await refs.current!.select().from(reminderSchedule);
    expect(after[0]!.nextFireAt).toBe(before[0]!.nextFireAt);
    expect(result.repaired).toBe(0);
  });

  it('создание дайджеста атомарно: сбой вставки расписания не оставляет сироту', async () => {
    await linkedUser();
    // Ломаем вставку расписания на уровне БД — эмулируем обрыв между двумя
    // вставками (рестарт воркера, деплой, разрыв соединения).
    await refs.current!.execute(sql.raw(`
      CREATE OR REPLACE FUNCTION fail_schedule_insert() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'сбой вставки расписания';
      END;
      $$ LANGUAGE plpgsql;
    `));
    await refs.current!.execute(sql.raw(`
      CREATE TRIGGER trg_fail_schedule BEFORE INSERT ON reminder_schedule
      FOR EACH ROW EXECUTE FUNCTION fail_schedule_insert();
    `));

    await expect(reconcileDomainReminders()).rejects.toThrow();

    // Половинной записи быть не должно: либо есть и напоминание, и расписание,
    // либо нет ничего.
    const rows = await refs.current!
      .select({ id: reminder.id })
      .from(reminder)
      .where(eq(reminder.sourceType, 'digest'));
    expect(rows).toHaveLength(0);
  });
});
