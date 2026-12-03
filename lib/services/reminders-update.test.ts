import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import { authUser, reminder, reminderSchedule } from '@/lib/db/schema';
import { createReminder, updateReminder } from '@/lib/services/reminders';
import { reminderUpdateSchema } from '@/lib/validation/reminder';
import type { SessionUser } from '@/lib/auth/rbac';
import type { ReminderUpdateInput } from '@/lib/validation/reminder';

/**
 * Правка не затирает то, что не передали (промт КАРМАНА #1140).
 *
 * ## Что было сломано
 *
 * Схема правки напоминания была собрана из полей схемы СОЗДАНИЯ — вместе с её
 * умолчаниями. В Zod v4 `.partial()` умолчаний НЕ снимает, поэтому
 * отсутствующий ключ приходил ГОТОВЫМ значением:
 *
 * - `body` → `''`;
 * - `priority` → `'normal'`;
 * - `repeat` → `'none'`, `weekdays` → `[]`, `dates` → `[]`.
 *
 * А `updateReminder` писал эти поля БЕЗУСЛОВНО. Значит правка, пришедшая без
 * этих полей, затирала их молча: человек переименовывал напоминание — а тело
 * пропадало, приоритет становился «обычным», а ЕЖЕНЕДЕЛЬНОЕ напоминание
 * превращалось в РАЗОВОЕ (и переставало повторяться вообще).
 *
 * Раньше это выглядело невинно: форма шлёт все поля, и из интерфейса правка
 * работала. Но Server Action зовут POST'ом по собственному идентификатору из
 * любого браузера с валидной cookie — то есть вызов может прийти и напрямую,
 * и тогда напоминание тихо теряло половину.
 *
 * ## Что держит гейт
 *
 * 1. **«Не передали» = «не стёрли».** Правка без тела/приоритета/расписания
 *    их не трогает — ни поля напоминания, ни спеки.
 * 2. **Расписание — целиком, но не вслепую.** Смена момента сохраняет режим
 *    повтора и дни недели: не переданное берётся из текущей спеки.
 * 3. **Полная правка заменяет всё** — как и прежде (форма шлёт все поля).
 * 4. **Владение и «не найдено»** — как и прежде (промт КАРМАНА #1102).
 *
 * ## Почему патч собирается ЧЕРЕЗ СХЕМУ
 *
 * Так правка приходит на самом деле: действие разбирает тело запроса той же
 * `reminderUpdateSchema`. Собранный руками патч проверял бы не то, что
 * проверяет продукт, — а гейт, который зелёный на старом коде, гейтом не
 * считается (постулат №1 `AGENTS.md`).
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

/** Чужой пользователь (id=2) — его напоминание правка не должна задевать. */
const stranger: SessionUser = {
  id: 2,
  username: 'guest',
  email: '',
  firstName: '',
  lastName: '',
  isSuperuser: false,
};

beforeAll(async () => {
  const t = await createTestDb();
  pg = t.pg;
  refs.current = t.db;
  await refs.current!.insert(authUser).values({ id: 2, password: 'x', username: 'guest' } as never);
});

afterAll(async () => {
  refs.current = undefined;
  await pg?.close();
});

/** Правка ровно так, как её приносит действие: через схему. */
function patch(values: unknown): ReminderUpdateInput {
  const parsed = reminderUpdateSchema.safeParse(values);
  if (!parsed.success) {
    throw new Error(`правка не принята: ${JSON.stringify(parsed.error.issues)}`);
  }
  return parsed.data;
}

/** Еженедельное напоминание с телом и высоким приоритетом. */
async function makeWeeklyReminder(user: SessionUser = owner): Promise<number> {
  return createReminder(user, {
    title: 'Полив растений',
    body: 'каждый вторник и четверг',
    at: '2030-01-02T10:00',
    priority: 'high',
    silent: false,
    repeat: 'weekly',
    interval: 1,
    weekdays: [2, 4],
    dates: [],
    endType: 'never',
    businessDaysOnly: false,
    quietEnabled: false,
  } as unknown as Parameters<typeof createReminder>[1]);
}

async function readReminder(id: number) {
  const [row] = await refs.current!
    .select({
      title: reminder.title,
      bodyTemplate: reminder.bodyTemplate,
      priority: reminder.priority,
      silent: reminder.silent,
      status: reminder.status,
    })
    .from(reminder)
    .where(eq(reminder.id, id));
  return row;
}

async function readSpec(id: number) {
  const [row] = await refs.current!
    .select({ spec: reminderSchedule.spec })
    .from(reminderSchedule)
    .where(eq(reminderSchedule.reminderId, id));
  return row?.spec;
}

describe('правка напоминания: «не передали» ≠ «стёрли»', () => {
  it('правка заголовка не стирает тело, приоритет и расписание', async () => {
    const id = await makeWeeklyReminder();

    const ok = await updateReminder(owner, patch({ id, title: 'Полив растений (дома)' }));
    expect(ok).toBe(true);

    const row = await readReminder(id);
    expect(row?.title).toBe('Полив растений (дома)');
    expect(row?.bodyTemplate, 'тело не передали — значит, не стёрли').toBe('каждый вторник и четверг');
    expect(row?.priority, 'приоритет не передали — значит, не сбросили').toBe('high');

    const spec = await readSpec(id);
    expect(spec?.kind, 'режим повтора не передали — еженедельный остаётся еженедельным').toBe(
      'recurring',
    );
    if (spec?.kind === 'recurring') {
      expect(spec.freq).toBe('weekly');
      expect(spec.weekdays, 'дни недели не передали — значит, не стёрли').toEqual([2, 4]);
      expect(spec.time).toBe('10:00');
    }
  });

  it('смена момента сохраняет режим повтора и дни недели', async () => {
    const id = await makeWeeklyReminder();

    const ok = await updateReminder(owner, patch({ id, title: 'Полив растений', at: '2030-01-03T12:00' }));
    expect(ok).toBe(true);

    const spec = await readSpec(id);
    expect(spec?.kind).toBe('recurring');
    if (spec?.kind === 'recurring') {
      expect(spec.freq).toBe('weekly');
      expect(spec.weekdays).toEqual([2, 4]);
      expect(spec.time, 'момент передан — значит, он и записан').toBe('12:00');
      expect(spec.startDate).toBe('2030-01-03');
    }
  });

  it('полная правка заменяет всё — как и прежде', async () => {
    const id = await makeWeeklyReminder();

    const ok = await updateReminder(
      owner,
      patch({
        id,
        title: 'Разовое напоминание',
        body: 'новое тело',
        at: '2030-02-01T08:00',
        priority: 'normal',
        silent: true,
        repeat: 'none',
        interval: 1,
        weekdays: [],
        dates: [],
        endType: 'never',
        businessDaysOnly: false,
        quietEnabled: false,
      }),
    );
    expect(ok).toBe(true);

    const row = await readReminder(id);
    expect(row?.title).toBe('Разовое напоминание');
    expect(row?.bodyTemplate).toBe('новое тело');
    expect(row?.priority).toBe('normal');
    expect(row?.silent).toBe(true);

    const spec = await readSpec(id);
    expect(spec?.kind).toBe('oneoff');
    if (spec?.kind === 'oneoff') {
      expect(spec.at).toBe('2030-02-01T08:00');
    }
  });

  it('правка чужого напоминания не задевает его', async () => {
    const id = await makeWeeklyReminder(stranger);

    // Момент здесь есть — чтобы кейс проверял ВЛАДЕНИЕ, а не разбор патча.
    const ok = await updateReminder(owner, patch({ id, title: 'Захвачено', at: '2030-01-02T10:00' }));
    expect(ok, 'чужое напоминание правкой не меняется').toBe(false);

    const row = await readReminder(id);
    expect(row?.title).toBe('Полив растений');
    expect(row?.bodyTemplate).toBe('каждый вторник и четверг');
  });

  it('правка несуществующего напоминания говорит «не найдено»', async () => {
    const ok = await updateReminder(
      owner,
      patch({ id: 999_999, title: 'Нет такого', at: '2030-01-02T10:00' }),
    );
    expect(ok).toBe(false);
  });

  it('флаги доставки в правке ведут себя как закреплено гейтом form-boolean', async () => {
    // ЗАКРЕПЛЕНО ГЕЙТОМ (`lib/validation/form-boolean.test.ts`): флаги правки
    // наследуют умолчание схемы создания. Менять закреплённое гейтом поведение —
    // решение владельца (как `documentUpdateSchema`), поэтому здесь оно не
    // трогается, а расхождение записано в `docs/PENDING_FOLLOWUPS.md`.
    const id = await makeWeeklyReminder();

    await updateReminder(owner, patch({ id, title: 'Полив растений', at: '2030-01-02T10:00' }));

    const row = await readReminder(id);
    expect(row?.silent).toBe(false);
  });
});
