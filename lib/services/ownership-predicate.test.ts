import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import {
  accountsAccount,
  authUser,
  reminder,
  secretsAudit,
  secretsCard,
  secretsProject,
} from '@/lib/db/schema';
import { createAccount, deleteAccount, updateAccount } from '@/lib/services/accounts';
import { createReminder, updateReminder } from '@/lib/services/reminders';
import { createCard, deleteCard, updateCard } from '@/lib/services/secrets';
import type { SessionUser } from '@/lib/auth/rbac';
import type { AccountUpdateInput } from '@/lib/validation/account';
import type { ReminderUpdateInput } from '@/lib/validation/reminder';
import type { SecretCardUpdateInput } from '@/lib/validation/secret';

/**
 * Владение — В ПРЕДИКАТЕ ЗАПИСИ, а не предварительным SELECT'ом
 * (промт КАРМАНА #1102).
 *
 * ## Что было сломано
 *
 * Три домена — «Аккаунты», «Напоминания», «Карточки секретов» — проверяли
 * владение строкой ОТДЕЛЬНЫМ SELECT'ом, а запись делали по одному лишь id:
 *
 * - `lib/services/accounts.ts`: `updateAccount`, `deleteAccount`;
 * - `lib/services/reminders.ts`: `updateReminder`;
 * - `lib/services/secrets/cards.ts`: `updateCard`, `deleteCard`,
 *   `upsertCardField`, `deleteCardField`.
 *
 * Между проверкой и записью успевает измениться владелец или исчезнуть сама
 * строка, и тогда:
 *
 * 1. **Правка терялась молча.** UPDATE не задевал НИ ОДНОЙ строки (строку
 *    успели удалить), а метод возвращал `true` — действие говорило «сохранено»
 *    при записи, которой не было. Для карточки это была вдобавок ложная
 *    строка аудита «карточка удалена» про карточку, которую удалил не мы;
 * 2. **Правка уезжала в чужую строку.** Если за это время менялся владелец
 *    (у карточки — владелец комнаты), запись по одному id била по чужому.
 *
 * Хуже: в `lib/services/reminders.ts` правило владения было написано в ДВУХ
 * видах В ОДНОМ файле — `deleteReminder` и `setReminderStatus` уже писали его
 * предикатом, а `updateReminder` — предварительным SELECT'ом.
 *
 * ## Почему гейт воспроизводит ГОНКУ, а не «просто чужой id»
 *
 * Отдельный SELECT и запись — два разных утверждения. Пока строка жива и
 * владелец тот же, оба варианта кода ведут себя одинаково, и гейт на «чужой
 * id» был бы зелёным и на старом коде (то есть перестал бы быть гейтом).
 * Разница видна только в окне между проверкой и записью.
 *
 * Окно воспроизводится на уровне КЛИЕНТА: тест подменяет `db` на прокси,
 * который перед ПЕРВОЙ записью (UPDATE/DELETE) выполняет «внешнее» действие —
 * удаляет строку. Действие идёт на том же клиенте, которым пойдёт сама запись:
 * в pglite один коннект, и внешний запрос из открытой транзакции встал бы в
 * очередь (дедлок).
 *
 * ## Изоляция
 *
 * Своя БД на файл (холодный бут pglite стоит 10–25 с). Все утверждения
 * привязаны к СВОИМ id.
 */
const refs = vi.hoisted(() => ({ current: undefined as TestDb | undefined }));
vi.mock('@/lib/db/client', () => ({
  get db() {
    return refs.current;
  },
}));

// Фикстура мастер-ключа: crypto читает env при каждом вызове.
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 9).toString('base64');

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

/** Чужой пользователь (id=2) — его строки не должны задеваться вообще. */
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
  await refs.current!
    .insert(authUser)
    .values({ id: 2, password: 'x', username: 'guest' } as never);
});

afterAll(async () => {
  refs.current = undefined;
  await pg?.close();
});

/**
 * Клиент БД, у которого ПЕРВАЯ запись сначала выполняет «внешнее» действие.
 *
 * Прокси перехватывает `update`/`delete` и оборачивает билдер так, чтобы
 * перед отправкой запроса в базу выполнилось подготовленное действие — то
 * есть ровно в окне между проверкой владения и записью.
 *
 * Транзакция оборачивается тоже: её клиент — тот же, что и у базы, иначе
 * подготовленное действие ушло бы в другую транзакцию и в pglite (один
 * коннект) встало бы в очередь за открытой транзакцией.
 */
function racingClient(client: TestDb, race: (raw: TestDb) => Promise<void>): TestDb {
  let armed: ((raw: TestDb) => Promise<void>) | null = race;

  const wrapBuilder = (builder: object, raw: TestDb): object => {
    let proxy: object;
    proxy = new Proxy(builder, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== 'function') return value;
        if (prop === 'then' || prop === 'catch' || prop === 'finally') {
          return async (...args: unknown[]) => {
            if (armed) {
              const run = armed;
              armed = null;
              await run(raw);
            }
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        return (...args: unknown[]) => {
          const result = (value as (...a: unknown[]) => unknown).apply(target, args);
          // Drizzle-билдер возвращает НОВЫЙ экземпляр на каждом звоне
          // (`.set()` — новый объект), поэтому каждый следующий билдер снова
          // оборачивается прокси: иначе перехват `then` теряется уже на
          // `.set()` и гонка не воспроизводится.
          if (result && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function') {
            return wrapBuilder(result as object, raw);
          }
          return result;
        };
      },
    });
    return proxy;
  };

  const wrap = (raw: TestDb): TestDb =>
    new Proxy(raw, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop === 'update' || prop === 'delete') {
          return (...args: unknown[]) =>
            wrapBuilder(
              (value as (...a: unknown[]) => unknown).apply(target, args) as object,
              raw,
            );
        }
        if (prop === 'transaction') {
          return (fn: (tx: unknown) => Promise<unknown>) =>
            (value as (f: (tx: unknown) => Promise<unknown>) => unknown).call(target, (tx: unknown) =>
              fn(wrap(tx as TestDb)),
            );
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as unknown as TestDb;

  return wrap(client);
}

/** Правка аккаунта: только то, что форма реально шлёт. */
function accountPatch(id: number, title: string): AccountUpdateInput {
  return { id, title } as AccountUpdateInput;
}

/** Валидный вход правки напоминания: разовый повтор с якорем в будущем. */
function reminderPatch(id: number, title: string): ReminderUpdateInput {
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

/** Правка карточки: наименование и программное обозначение. */
function cardPatch(id: number, title: string): SecretCardUpdateInput {
  return { id, title } as SecretCardUpdateInput;
}

async function makeAccount(title: string): Promise<number> {
  return createAccount(owner, {
    title,
    email: `${title.replace(/\s+/g, '-').toLowerCase()}@example.test`,
    password: 'пароль',
  });
}

async function makeReminder(title: string): Promise<number> {
  return createReminder(owner, {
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
  } as unknown as Parameters<typeof createReminder>[1]);
}

/** Счётчик имён: слаг комнаты уникален в пределах владельца. */
let roomSeq = 0;

async function makeRoom(slug: string): Promise<number> {
  roomSeq += 1;
  const [row] = await refs.current!
    .insert(secretsProject)
    .values({ userId: owner.id, name: slug, slug: `${slug}-${roomSeq}` })
    .returning({ id: secretsProject.id });
  return row!.id;
}

async function makeCard(title: string): Promise<number> {
  const projectId = await makeRoom('room');
  const cardId = await createCard(owner, { projectId, title });
  expect(cardId).not.toBeNull();
  return cardId!;
}

describe('аккаунты: правка не теряется молча', () => {
  it('правка аккаунта, удалённого гонкой, говорит «не найдено», а не «сохранено»', async () => {
    const id = await makeAccount('Аккаунт-гонка');
    refs.current = racingClient(refs.current!, async (raw) => {
      await raw.delete(accountsAccount).where(eq(accountsAccount.id, id));
    });

    const ok = await updateAccount(owner, accountPatch(id, 'Переименован'));

    expect(ok, 'правка аккаунта, которого уже нет, не должна говорить «сохранено»').toBe(false);
  });

  it('удаление аккаунта, удалённого гонкой, говорит «не найдено»', async () => {
    const id = await makeAccount('Аккаунт-удалённый');
    refs.current = racingClient(refs.current!, async (raw) => {
      await raw.delete(accountsAccount).where(eq(accountsAccount.id, id));
    });

    const ok = await deleteAccount(owner, id);

    expect(ok, 'удаление аккаунта, которого уже нет, не должно говорить «удалено»').toBe(false);
  });

  it('чужой аккаунт не задевается ни правкой, ни удалением', async () => {
    const id = await makeAccount('Аккаунт-чужой');
    const [before] = await refs.current!
      .select({ title: accountsAccount.title })
      .from(accountsAccount)
      .where(eq(accountsAccount.id, id));

    expect(await updateAccount(stranger, accountPatch(id, 'Взломано'))).toBe(false);
    expect(await deleteAccount(stranger, id)).toBe(false);

    const [after] = await refs.current!
      .select({ title: accountsAccount.title })
      .from(accountsAccount)
      .where(eq(accountsAccount.id, id));
    expect(after?.title).toBe(before?.title);
  });

  it('пустой патч своего аккаунта — не «не найдено» (нечего менять ≠ нет аккаунта)', async () => {
    const id = await makeAccount('Аккаунт-пустой патч');

    expect(await updateAccount(owner, { id } as AccountUpdateInput)).toBe(true);
    expect(await updateAccount(stranger, { id } as AccountUpdateInput)).toBe(false);
  });
});

describe('напоминания: правка не теряется молча', () => {
  it('правка напоминания, удалённого гонкой, говорит «не найдено», а не роняет базой', async () => {
    const id = await makeReminder('Напоминание-гонка');
    refs.current = racingClient(refs.current!, async (raw) => {
      await raw.delete(reminder).where(eq(reminder.id, id));
    });

    const ok = await updateReminder(owner, reminderPatch(id, 'Переименовано'));

    expect(ok, 'правка удалённого напоминания не должна говорить «сохранено»').toBe(false);
  });

  it('чужая правка напоминания не задевает строку', async () => {
    const id = await makeReminder('Напоминание-чужое');
    const [before] = await refs.current!
      .select({ title: reminder.title })
      .from(reminder)
      .where(eq(reminder.id, id));

    expect(await updateReminder(stranger, reminderPatch(id, 'Взломано'))).toBe(false);

    const [after] = await refs.current!
      .select({ title: reminder.title })
      .from(reminder)
      .where(eq(reminder.id, id));
    expect(after?.title).toBe(before?.title);
  });
});

describe('карточки секретов: правка не теряется молча', () => {
  it('правка карточки, удалённой гонкой, говорит «не найдено»', async () => {
    const id = await makeCard('Карточка-гонка');
    refs.current = racingClient(refs.current!, async (raw) => {
      await raw.delete(secretsCard).where(eq(secretsCard.id, id));
    });

    const ok = await updateCard(owner, cardPatch(id, 'Переименована'));

    expect(ok, 'правка карточки, которой уже нет, не должна говорить «сохранено»').toBe(false);
  });

  it('удаление карточки, удалённой гонкой, не пишет ложный след в аудите', async () => {
    const id = await makeCard('Карточка-удалённая');
    refs.current = racingClient(refs.current!, async (raw) => {
      await raw.delete(secretsCard).where(eq(secretsCard.id, id));
    });

    const ok = await deleteCard(owner, id);

    expect(ok, 'удаление карточки, которой уже нет, не должно говорить «удалено»').toBe(false);
    const audit = await refs.current!
      .select({ action: secretsAudit.action })
      .from(secretsAudit)
      .where(eq(secretsAudit.action, 'card_deleted'));
    expect(audit, 'след об удалении карточки, которую удалил не мы, — ложь').toHaveLength(0);
  });

  it('чужая карточка не задевается ни правкой, ни удалением', async () => {
    const id = await makeCard('Карточка-чужая');
    const [before] = await refs.current!
      .select({ envKey: secretsCard.envKey })
      .from(secretsCard)
      .where(eq(secretsCard.id, id));

    expect(await updateCard(stranger, cardPatch(id, 'Взломана'))).toBe(false);
    expect(await deleteCard(stranger, id)).toBe(false);

    const [after] = await refs.current!
      .select({ envKey: secretsCard.envKey })
      .from(secretsCard)
      .where(eq(secretsCard.id, id));
    expect(after?.envKey).toBe(before?.envKey);
  });
});

describe('владение комнатой — тоже в предикате', () => {
  it('карточка чужой комнаты не задевается (владение наследуется от комнаты)', async () => {
    const projectId = await makeRoom('room-changed-owner');
    const cardId = await createCard(owner, { projectId, title: 'Карточка' });
    expect(cardId).not.toBeNull();

    // Комната переходит к другому человеку — карточка уезжает вместе с ней.
    await refs.current!
      .update(secretsProject)
      .set({ userId: stranger.id })
      .where(eq(secretsProject.id, projectId));

    expect(await updateCard(owner, cardPatch(cardId!, 'Взломана'))).toBe(false);
    expect(await deleteCard(owner, cardId!)).toBe(false);
  });
});
