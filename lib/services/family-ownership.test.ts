import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import { authUser, familyPerson, familyRelation } from '@/lib/db/schema';
import {
  addFamilyRelation,
  createFamilyPerson,
  deleteFamilyPerson,
  deleteFamilyRelation,
  getFamilyTree,
  updateFamilyPerson,
} from '@/lib/services/family';
import type { SessionUser } from '@/lib/auth/rbac';
import { familyPersonCreateSchema } from '@/lib/validation/family';

/**
 * Гейт владения строкой в древе семьи (промт КАРМАНА #1478).
 *
 * ## Что ловит
 *
 * Три дефекта ОДНОГО класса — «владение строкой» в `lib/services/family.ts`.
 *
 * ### 1. Частичная запись при провале правки (главный дефект)
 *
 * `updateFamilyPerson` вызывала `clearSelf` — «снять флаг „это я“ со всех
 * людей владельца» — **ДО** записи целевой строки:
 *
 * ```ts
 * if (p.isSelf) await clearSelf(tx, user.id, id);
 * const rows = await tx.update(familyPerson).set({...})
 *   .where(and(eq(familyPerson.id, id), eq(familyPerson.userId, user.id)))
 *   .returning({ id: familyPerson.id });
 * return rows.length > 0;
 * ```
 *
 * Запись целевой строки — единственное место, где проверялось владение, и она
 * могла не заделать НИ ОДНОЙ строки: строка чужая или её успели удалить
 * гонкой. Тогда действие честно отвечало «Человек не найден» — а вот флаг
 * «это я» у владельца к этому моменту уже был снят, и снят МОЛЧА.
 *
 * Почему это не «на вкус», а поломка: флаг «это я» — это точка отсчёта
 * родства (`components/app/family-tree.tsx`: `people.find((p) => p.isSelf)` —
 * от него считаются слова «мама», «сын», «брат»). Снятый флаг уводит точку
 * отсчёта на другого человека (первого по порядку), и все слова родства в
 * древе становятся неверными — без единого сообщения об ошибке.
 *
 * ### 2. Владение написано руками, мимо канона проекта
 *
 * Правило владения строкой в проекте объявлено ОДИН раз — `ownership(user,
 * T.userId)` (`lib/auth/rbac.ts`); решение владельца от 2026-09-03: без
 * исключений, в том числе для суперпользователя. В модуле древа семьи оно
 * было написано руками (`eq(T.userId, user.id)`) — **девять раз**, и с
 * разными отступами и в разном порядке. Пока `ownership()` отвечает то же
 * самое, копии выглядят безобидно; но правило, написанное в девяти местах,
 * разъезжается молча: правка канона (например, решение владельца про
 * исключение для суперпользователя) не тронет ни одну из них.
 *
 * ### 3. Гонка на границе «проверка владения → вставка»
 *
 * `addFamilyRelation` и `createFamilyPerson` проверяли, что люди — мои,
 * ОТДЕЛЬНЫМ SELECT'ом, а вставку связи делали позже. Между проверкой и
 * вставкой человек мог исчезнуть (его удалили гонкой), и тогда вставка
 * связи падала на внешнем ключе — наружу уходило исключение, то есть
 * **500 вместо внятного ответа**. Ровно тот класс, что уже разбирался в
 * проекте (промт КАРМАНА #1102: владение — в ПРЕДИКАТЕ ЗАПИСИ; #1335: отказ
 * индекса НАДО ловить).
 *
 * ## Почему гейт воспроизводит ГОНКУ, а не «просто чужой id»
 *
 * Отдельная проверка и сама запись — два разных утверждения. Пока строка жива
 * и владелец тот же, обе версии кода ведут себя одинаково, и гейт на «чужой
 * id» был бы зелёным на старом коде (то есть перестал бы быть гейтом).
 * Разница видна только в окне между проверкой и записью.
 *
 * Окно воспроизводится на уровне КЛИЕНТА: тест подменяет `db` на прокси,
 * который перед ПЕРВОЙ записью (UPDATE/DELETE/INSERT) выполняет «внешнее»
 * действие — удаляет строку. Действие идёт на том же клиенте, которым пойдёт
 * сама запись: в pglite один коннект, и внешний запрос из открытой транзакции
 * встал бы в очередь (дедлок).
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

/** Чужой человек (id=2) — его строки не должны задеваться вообще. */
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
 * Прокси перехватывает `update`/`delete`/`insert` и оборачивает билдер так,
 * чтобы перед отправкой запроса в базу выполнилось подготовленное действие —
 * то есть ровно в окне между проверкой владения и записью.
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
        if (prop === 'update' || prop === 'delete' || prop === 'insert') {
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

/** Человек древа — строка с именем; флаг «это я» — по желанию. */
async function makePerson(userId: number, firstName: string, isSelf = false): Promise<number> {
  const [row] = await refs.current!
    .insert(familyPerson)
    .values({ userId, firstName, isSelf })
    .returning({ id: familyPerson.id });
  return row!.id;
}

/** Флаг «это я» у человека (после гонки — тоже). */
async function isSelfFlag(id: number): Promise<boolean | undefined> {
  const [row] = await refs.current!
    .select({ isSelf: familyPerson.isSelf })
    .from(familyPerson)
    .where(eq(familyPerson.id, id));
  return row?.isSelf;
}

describe('древо семьи: правка не теряет «это я» молча', () => {
  it('правка чужого человека не снимает флаг «это я» у владельца', async () => {
    const mySelf = await makePerson(owner.id, 'Я', true);
    const foreign = await makePerson(stranger.id, 'Чужой');

    const ok = await updateFamilyPerson(owner, foreign, { firstName: 'Взлом', isSelf: true });

    expect(ok, 'правка чужого человека не должна говорить «сохранено»').toBe(false);
    expect(
      await isSelfFlag(mySelf),
      'у чужого человека нет права снять «это я» у владельца — точка отсчёта родства уехала бы',
    ).toBe(true);
  });

  it('правка человека, удалённого гонкой, не снимает флаг «это я» у владельца', async () => {
    const mySelf = await makePerson(owner.id, 'Я', true);
    const target = await makePerson(owner.id, 'Цель');
    refs.current = racingClient(refs.current!, async (raw) => {
      await raw.delete(familyPerson).where(eq(familyPerson.id, target));
    });

    const ok = await updateFamilyPerson(owner, target, { firstName: 'Переименован', isSelf: true });

    expect(ok, 'правка удалённого человека не должна говорить «сохранено»').toBe(false);
    expect(
      await isSelfFlag(mySelf),
      'человек, которого уже нет, не мог снять «это я» у владельца',
    ).toBe(true);
  });

  it('успешная правка «это я» переносит точку отсчёта (поведение не изменилось)', async () => {
    const first = await makePerson(owner.id, 'Первый', true);
    const second = await makePerson(owner.id, 'Второй');

    const ok = await updateFamilyPerson(owner, second, { firstName: 'Второй', isSelf: true });

    expect(ok).toBe(true);
    expect(await isSelfFlag(second)).toBe(true);
    expect(await isSelfFlag(first)).toBe(false);
  });

  it('чужая правка не задевает строку', async () => {
    const mine = await makePerson(owner.id, 'Мой', true);

    const ok = await updateFamilyPerson(stranger, mine, { firstName: 'Взломано', isSelf: true });

    expect(ok).toBe(false);
    const [after] = await refs.current!
      .select({ firstName: familyPerson.firstName, isSelf: familyPerson.isSelf })
      .from(familyPerson)
      .where(eq(familyPerson.id, mine));
    expect(after?.firstName).toBe('Мой');
    expect(after?.isSelf).toBe(true);
  });
});

describe('древо семьи: чужие строки не задеваются', () => {
  it('удаление чужого человека не удаляет его', async () => {
    const foreign = await makePerson(stranger.id, 'Чужой');

    expect(await deleteFamilyPerson(owner, foreign)).toBe(false);
    const rows = await refs.current!
      .select({ id: familyPerson.id })
      .from(familyPerson)
      .where(eq(familyPerson.id, foreign));
    expect(rows, 'чужой человек не должен исчезнуть из-за моей правки').toHaveLength(1);
  });

  it('удаление чужой связи не удаляет её', async () => {
    const from = await makePerson(stranger.id, 'Чужой');
    const to = await makePerson(stranger.id, 'Чужой-2');
    const [rel] = await refs.current!
      .insert(familyRelation)
      .values({ userId: stranger.id, kind: 'parent', fromId: from, toId: to, note: '' })
      .returning({ id: familyRelation.id });

    expect(await deleteFamilyRelation(owner, rel!.id)).toBe(false);
    const rows = await refs.current!
      .select({ id: familyRelation.id })
      .from(familyRelation)
      .where(eq(familyRelation.id, rel!.id));
    expect(rows).toHaveLength(1);
  });

  it('связь с чужим человеком не создаётся', async () => {
    const mine = await makePerson(owner.id, 'Мой');
    const foreign = await makePerson(stranger.id, 'Чужой');

    expect(await addFamilyRelation(owner, { kind: 'parent', fromId: mine, toId: foreign, note: '' })).toBe(
      'not-found',
    );
  });

  it('древо показывает только моих людей', async () => {
    const mine = await makePerson(owner.id, 'Мой-1');
    const foreign = await makePerson(stranger.id, 'Чужой');

    const tree = await getFamilyTree(owner);
    const ids = tree.people.map((p) => p.id);

    expect(ids, 'мой человек должен быть в моём древе').toContain(mine);
    expect(ids, 'чужой человек не должен попасть в моё древо').not.toContain(foreign);
  });
});

describe('древо семьи: гонка на границе «проверка → вставка» не роняет 500-кой', () => {
  it('связь, чей человек исчез гонкой, даёт «не найден», а не исключение', async () => {
    const from = await makePerson(owner.id, 'Родитель');
    const to = await makePerson(owner.id, 'Ребёнок');
    refs.current = racingClient(refs.current!, async (raw) => {
      await raw.delete(familyPerson).where(eq(familyPerson.id, from));
    });

    const result = await addFamilyRelation(owner, { kind: 'parent', fromId: from, toId: to, note: '' });

    expect(result, 'человек исчез между проверкой и вставкой — это «не найден», а не 500').toBe(
      'not-found',
    );
  });

  it('человек с привязкой, чей якорь исчез гонкой, не заводится', async () => {
    const anchor = await makePerson(owner.id, 'Якорь');
    refs.current = racingClient(refs.current!, async (raw) => {
      await raw.delete(familyPerson).where(eq(familyPerson.id, anchor));
    });

    const id = await createFamilyPerson(
      owner,
      familyPersonCreateSchema.parse({
        person: { firstName: 'Новый' },
        link: { anchorId: anchor, as: 'child' },
      }),
    );

    expect(id, 'якорь исчез между проверкой и вставкой — человек не заводится, а не 500').toBeNull();
  });
});

/**
 * Структурная часть: владение строкой в модуле древа семьи выражено КАНОНОМ
 * `ownership(user, T.userId)`, а не написано руками.
 *
 * ## Почему это структурный гейт
 *
 * Поведением копию не поймать: пока ручное `eq(T.userId, user.id)` и канон
 * `ownership(user, T.userId)` дают один и тот же ответ, код «правильный» —
 * и гейт на поведении был бы зелёным на старом коде. Ловится только
 * сравнением исходников.
 *
 * ## Границы гейта — и почему они такие
 *
 * Область гейта — **модуль древа семьи** (`lib/services/family.ts`), а не весь
 * проект. В других модулях ручное владение — законно и объяснимо:
 *
 * - `lib/services/circle.ts` — вопрос там ДРУГОЙ («открыл ли мне этот человек
 *   доступ»), и это прямо написано в шапке модуля; канон `ownership()` там
 *   неприменим по существу;
 * - `lib/services/prompts.ts`, `lib/services/profile.ts` — там своя подрядка
 *   (библиотека промтов личная, профиль — одна строка на человека).
 *
 * Свести их к канону — отдельная тема (одна тема — один PR); здесь гейт
 * следит за доменом, который починен в этой нитке, и не ругается на
 * законные места.
 */
const ROOT = join(__dirname, '..', '..');
const FAMILY_SERVICE_PATH = join(ROOT, 'lib', 'services', 'family.ts');

/** Ручное владение строкой: `eq(<таблица>.userId, user.id)` — мимо канона. */
const MANUAL_OWNERSHIP = /eq\(\s*[A-Za-z_$][\w$]*\.userId\s*,\s*user\.id\s*\)/g;

/** Все ручные записи владения в исходнике. */
function manualOwnershipHits(source: string): string[] {
  return [...source.matchAll(MANUAL_OWNERSHIP)].map((match) => match[0]);
}

describe('владение в древе семьи написано каноном (промт КАРМАНА #1478)', () => {
  const source = readFileSync(FAMILY_SERVICE_PATH, 'utf8');

  it('гейт читает модуль древа семьи (а не пустоту)', () => {
    expect(source).toContain('export async function updateFamilyPerson');
    expect(source).toContain('export async function addFamilyRelation');
  });

  it('владение строкой не пишется руками', () => {
    expect(
      manualOwnershipHits(source),
      'Владение строкой в древе семьи пишется руками (eq(<таблица>.userId, user.id)). ' +
        'Канон проекта — предикат ownership(user, <таблица>.userId) из lib/auth/rbac.ts: ' +
        'правило, написанное в девяти местах, разъезжается молча.',
    ).toEqual([]);
  });

  it('владение строкой выражено каноном ownership()', () => {
    expect(source).toContain("from '@/lib/auth/rbac'");
    expect(source).toMatch(/ownership\(\s*user\s*,/);
  });

  it('детектор ручного владения видит копию (негативный контроль)', () => {
    const copy = [
      'db.select().from(familyPerson).where(eq(familyPerson.userId, user.id));',
      'db.select().from(familyRelation).where(and(eq(familyRelation.id, id), eq(familyRelation.userId, user.id)));',
    ].join('\n');

    expect(manualOwnershipHits(copy)).toHaveLength(2);
    expect(manualOwnershipHits('ownership(user, familyPerson.userId)')).toHaveLength(0);
  });
});
