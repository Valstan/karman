import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import { reminder, reminderDelivery, reminderSchedule, telegramLink } from '@/lib/db/schema';
import { dispatchDueReminders } from '@/lib/services/reminder-dispatch';
import type { AdvisoryLockPool } from '@/lib/db/advisory-lock';
import { createFakeAdvisoryPool, type FakePoolState } from '@/lib/db/test-pool';

/**
 * Гейт слота доставки в диспетчере напоминаний.
 *
 * Слот защищён UNIQUE (reminder_id, fire_slot): строка журнала — это «этот слот
 * уже обработан». Но Telegram умеет ответить 429 (rate limit), и тогда сообщение
 * НЕ доставлено, а слот остался неотправленным.
 *
 * Раньше claim был `ON CONFLICT DO NOTHING`, и такой слот больше НИКОГДА не
 * отправлялся: следующий тик получал пусто, слот пропускался, `advance()` не
 * звался — и расписание навсегда оставалось в due-сканировании. Комментарий в
 * коде обещал «добьём на следующем тике», а код этого не умел.
 *
 * Тест стоит на настоящем Postgres (pglite) — поведение `ON CONFLICT … WHERE`
 * на пересечении с UNIQUE-ограничением и есть тот дефект, который ловится.
 *
 * Вторая часть гейта — блокировка диспетчера (промт КАРМАНА #502): advisory-лок
 * принадлежит СЕССИИ, а раньше замок и размок шли через пул, то есть размок
 * мог уйти на чужую сессию и не сработать. Свойства сессионной блокировки
 * проверяет `lib/db/advisory-lock.test.ts`, а здесь — что диспетчер блокировку
 * РЕАЛЬНО берёт (на закреплённом соединении) и уважает чужую.
 */
const refs = vi.hoisted(() => ({
  current: undefined as TestDb | undefined,
  pool: undefined as AdvisoryLockPool | undefined,
  poolState: undefined as FakePoolState | undefined,
}));
vi.mock('@/lib/db/client', () => ({
  get db() {
    return refs.current;
  },
  get pool() {
    return refs.pool;
  },
}));

const tg = vi.hoisted(() => ({ sendMessage: vi.fn() }));
vi.mock('@/lib/telegram/client', () => ({ sendMessage: tg.sendMessage }));

vi.mock('@/lib/services/reminder-sync', () => ({
  reconcileDomainReminders: vi.fn(async () => ({
    deleted: 0,
    created: 0,
    repaired: 0,
    disabled: true,
  })),
}));

let pg: PGlite | undefined;

const OWNER_ID = 1; // admin из scripts/bootstrap.sql
const FIRE_SLOT = new Date(Date.now() - 60_000).toISOString();

beforeEach(async () => {
  const t = await createTestDb();
  pg = t.pg;
  refs.current = t.db;
  tg.sendMessage.mockReset();
  // Пул соединений с честной семантикой сессионных advisory-логов (lib/db/test-pool.ts).
  const fake = createFakeAdvisoryPool();
  refs.pool = fake.pool;
  refs.poolState = fake.state;
});

afterEach(async () => {
  await pg?.close();
});

/** Напоминание, созревшее к отправке: чат привязан, слот в прошлом. */
async function seedDueReminder(): Promise<{ reminderId: number; scheduleId: number }> {
  await refs.current!
    .insert(telegramLink)
    .values({ userId: OWNER_ID, chatId: 42, isActive: true });
  const [rem] = await refs.current!
    .insert(reminder)
    .values({
      userId: OWNER_ID,
      title: 'Проверка доставки',
      bodyTemplate: 'Текст напоминания',
      sourceType: 'freeform',
      status: 'active',
    })
    .returning({ id: reminder.id });
  const [sched] = await refs.current!
    .insert(reminderSchedule)
    .values({
      reminderId: rem!.id,
      spec: { kind: 'oneoff', at: '2026-01-01T09:00' },
      nextFireAt: FIRE_SLOT,
      fireCount: 0,
    })
    .returning({ id: reminderSchedule.id });
  return { reminderId: rem!.id, scheduleId: sched!.id };
}

const RATE_LIMITED = {
  ok: false as const,
  kind: 'rate_limited' as const,
  retryAfter: 5,
  description: 'Too Many Requests: retry after 5',
};

const SENT = { ok: true as const, result: { message_id: 7, chat: { id: 42 } } };

describe('диспетчер напоминаний — слот доставки', () => {
  it('слот, оставленный Telegram 429, забирается снова и доводится до отправки', async () => {
    const { reminderId, scheduleId } = await seedDueReminder();

    // Первый тик: Telegram отказал по лимиту — сообщение не доставлено.
    tg.sendMessage.mockResolvedValueOnce(RATE_LIMITED);
    const first = await dispatchDueReminders();
    expect(first.sent).toBe(0);

    const afterFirst = await refs.current!.select().from(reminderDelivery);
    expect(afterFirst.length).toBe(1);
    expect(afterFirst[0]!.status).toBe('pending');
    // Расписание не сдвинуто: слот должен быть добран следующим тиком.
    const [sched] = await refs.current!
      .select({ nextFireAt: reminderSchedule.nextFireAt })
      .from(reminderSchedule)
      .where(eq(reminderSchedule.id, scheduleId));
    expect(sched!.nextFireAt).toBeTruthy();

    // Второй тик: тот же слот забирается заново и уходит.
    tg.sendMessage.mockResolvedValueOnce(SENT);
    const second = await dispatchDueReminders();
    expect(second.sent).toBe(1);

    const afterSecond = await refs.current!.select().from(reminderDelivery);
    expect(afterSecond.length).toBe(1);
    expect(afterSecond[0]!.status).toBe('sent');
    expect(afterSecond[0]!.reminderId).toBe(reminderId);
  });

  it('уже отправленный слот повторно не отправляется', async () => {
    const { reminderId, scheduleId } = await seedDueReminder();
    // Слот уже обработан прошлым тиком.
    await refs.current!
      .insert(reminderDelivery)
      .values({
        reminderId,
        scheduleId,
        fireSlot: FIRE_SLOT,
        status: 'sent',
        sentAt: new Date().toISOString(),
      });

    const res = await dispatchDueReminders();
    expect(res.sent).toBe(0);
    expect(tg.sendMessage).not.toHaveBeenCalled();
  });
});

/**
 * Блокировка диспетчера (промт КАРМАНА #502).
 *
 * Старый путь брал advisory-лок и снимал его через ПУЛ (`db.execute(...)`).
 * Advisory-лок принадлежит СЕССИИ: размок на чужой сессии не снимает ничего.
 * Значит старый путь мог оставить блокировку висеть навсегда, и дальше каждый
 * тик, которому пул выдавал другое соединение, получал «занято» и молча уходил:
 * роут отвечал 200, воркер ничего не печатал, напоминания просто переставали
 * приходить.
 */
describe('диспетчер напоминаний — блокировка', () => {
  it('блокировка берётся на закреплённом соединении пула и снимается тем же', async () => {
    const res = await dispatchDueReminders();

    // Тик отработал (блокировку взяли), а не был пропущен.
    expect(res.locked).toBeUndefined();
    // Ровно одно соединение взято и ровно одно возвращено в пул.
    expect(refs.poolState!.connects()).toBe(1);
    expect(refs.poolState!.releases()).toBe(1);
    // Блокировка не осталась висеть — иначе следующие тики молча уходили бы.
    expect(refs.poolState!.heldKeys()).toEqual([]);
  });

  it('занятая другим сеансом блокировка останавливает раздачу — тик пропускается', async () => {
    await seedDueReminder();
    // Ключ держит другая сессия (как это бывает после «зависшего» размока).
    refs.poolState!.setBusy(true);
    tg.sendMessage.mockResolvedValueOnce(SENT);

    const res = await dispatchDueReminders();

    expect(res.locked).toBe(true);
    expect(res.sent).toBe(0);
    expect(tg.sendMessage).not.toHaveBeenCalled();
    // Работа не начиналась: слот не заведён.
    const rows = await refs.current!.select().from(reminderDelivery);
    expect(rows).toHaveLength(0);
  });
});
