import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import { accountsAccount, accountsDailyBonus, accountsUsage, authUser } from '@/lib/db/schema';
import {
  accountPassword,
  activateAccount,
  apiUsageByDay,
  createAccount,
  createProject,
  dailyUsage,
  deleteAccount,
  importAccounts,
  listAccount,
  listAccounts,
  listProjects,
  projectUsage,
} from '@/lib/services/accounts';
import { splitAccounts, moscowToday } from '@/lib/accounts/rotation';
import { readPanelStates, writePanelState } from '@/lib/accounts/panel-state';
import { OWNER_TIMEZONE } from '@/lib/minimax/panel';
import type { SessionUser } from '@/lib/auth/rbac';

/**
 * Мультиаккаунт: инварианты, ради которых раздел и делался.
 *
 * 1. Активация гасит аккаунт на СВОИ 10 часов от момента активации (не до
 *    полуночи по календарю). Гасит только явная кнопка «Активировать» —
 *    копирование почты или пароля аккаунт не трогает (заказ 05.11).
 * 2. Одна активация на окно: повторная активация, пока окно не истекло, —
 *    одна и та же строка журнала (иначе статистика по проектам удваивалась бы).
 * 3. Токены не затираются повторной активацией без нового значения.
 * 4. Пароль в БД — только шифротекст; AAD привязывает его к строке.
 * 5. Чужой аккаунт/проект — не виден и не активируется.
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

const owner: SessionUser = {
  id: 1,
  username: 'admin',
  email: '',
  firstName: '',
  lastName: '',
  isSuperuser: true,
};

const stranger: SessionUser = {
  id: 2,
  username: 'guest',
  email: '',
  firstName: '',
  lastName: '',
  isSuperuser: false,
};

beforeEach(async () => {
  const t = await createTestDb();
  pg = t.pg;
  refs.current = t.db;
  // Владелец (admin, id=1) уже засеян bootstrap'ом; добавляем второго
  // пользователя — «чужого», чтобы проверять изоляцию по user_id.
  await refs.current!
    .insert(authUser)
    .values({ id: 2, password: 'x', username: 'guest' } as never);
});

afterEach(async () => {
  refs.current = undefined;
  await pg?.close();
});

const NOW = new Date('2026-11-03T12:00:00Z');
/** Момент за 30 часов до NOW — аккаунт активирован, но ночной сброс прошёл. */
const LONG_AGO = new Date('2026-11-02T06:00:00Z');

/**
 * Строка леджера: клетка отдана (источник правды по очкам — промт КАРМАНА #458).
 *
 * Очки в леджере — НОМИНАЛ клетки вендора (400 / 1000), а не модельное
 * предсказание, как в журнале активаций. Поэтому своды («Расход по проектам»,
 * «Суммы по дням») теперь читают леджер, и тесты сеют именно его.
 */
async function handCell(params: {
  accountId: number;
  /** Кому отдали (id проекта-комнаты) или null — владельцу. */
  projectId: number | null;
  /** Номинал клетки. */
  points: number;
  /** Клетка вендора. */
  cell?: number;
  /** Когда отдали (по этому моменту считаются и сутки выдачи). */
  at?: Date;
}) {
  const at = params.at ?? NOW;
  await refs.current!.insert(accountsDailyBonus).values({
    userId: owner.id,
    accountId: params.accountId,
    usedOn: moscowToday(at),
    dayNo: params.cell ?? 3,
    points: params.points,
    remaining: params.points,
    status: 3,
    claimResult: 1,
    claimId: `claim-${params.accountId}-${at.getTime()}`,
    expireAt: null,
    claimedAt: at.toISOString(),
    checkedAt: at.toISOString(),
    handedAt: at.toISOString(),
    handedPoints: params.points,
    handedToProjectId: params.projectId,
  });
}

describe('мультиаккаунт: создание и пароль', () => {
  it('пароль в БД — только шифротекст, и он расшифровывается обратно', async () => {
    const id = await createAccount(owner, { title: 'Матрица', email: 'a@example.test', password: 'пароль-1' });
    const [row] = await refs.current!
      .select()
      .from(accountsAccount)
      .where(eq(accountsAccount.id, id));
    expect(row!.passwordCt).not.toContain('пароль-1');
    expect(row!.email).toBe('a@example.test');
    expect(await accountPassword(owner, id)).toBe('пароль-1');
  });

  it('чужой пользователь не читает пароль', async () => {
    const id = await createAccount(owner, { title: '', email: 'b@example.test', password: 'пароль-2' });
    expect(await accountPassword(stranger, id)).toBeNull();
  });

  it('аккаунт без пароля: пустая строка, а не падение расшифровки', async () => {
    // Так бывает после приёма карточки без пароля (учётные данные только пара
    // токенов — см. «Пароль — НЕ гейт приёма» в `lib/services/minimax-intake.ts`).
    // На пустом шифротексте `decryptSecret` падает, и панель получала бы 500
    // вместо внятного «пароль не задан».
    const [created] = await refs.current!
      .insert(accountsAccount)
      .values({
        userId: owner.id,
        title: '',
        email: 'без-пароля@example.test',
        passwordCt: '',
        passwordIv: '',
        passwordTag: '',
      })
      .returning({ id: accountsAccount.id });
    expect(await accountPassword(owner, created!.id)).toBe('');
  });

  it('удаление аккаунта убирает его из списка', async () => {
    const id = await createAccount(owner, { title: '', email: 'c@example.test', password: 'p' });
    expect(await deleteAccount(owner, id)).toBe(true);
    expect(await deleteAccount(owner, id)).toBe(false);
    expect((await listAccounts(owner)).length).toBe(0);
  });
});

describe('мультиаккаунт: активация и тушение до ночного сброса', () => {
  it('активация гасит аккаунт: он уходит вниз списка', async () => {
    const a = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });
    const b = await createAccount(owner, { title: 'B', email: 'b@example.test', password: 'p' });
    await activateAccount(owner, { id: a, projectId: null, tokens: 100 }, NOW);

    const list = await listAccounts(owner, NOW);
    expect(list.map((row) => row.id)).toEqual([b, a]);
    expect(list[1]!.spent).toBe(true);
    expect(list[0]!.spent).toBe(false);
  });

  it('окно своё у каждого: активированный 30 часов назад снова свободен', async () => {
    const a = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });
    await activateAccount(owner, { id: a, projectId: null, tokens: 0 }, LONG_AGO);
    const list = await listAccounts(owner, NOW);
    expect(list[0]!.spent).toBe(false);
  });

  it('активированный 3 часа назад ещё израсходован (вчерашняя дата не значит «свободен»)', async () => {
    const a = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });
    // Окно простоя 10 часов (заказ 08.11): три часа назад — ещё занято.
    await activateAccount(
      owner,
      { id: a, projectId: null, tokens: 0 },
      new Date(NOW.getTime() - 3 * 60 * 60 * 1000),
    );
    const list = await listAccounts(owner, NOW);
    expect(list[0]!.spent).toBe(true);
  });

  it('две активации в одном окне — одна строка журнала, а не две', async () => {
    const a = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });
    await activateAccount(owner, { id: a, projectId: null, tokens: 500 }, NOW);
    await activateAccount(owner, { id: a, projectId: null, tokens: undefined }, NOW);

    const rows = await refs.current!.select().from(accountsUsage);
    expect(rows.length).toBe(1);
    // Очки не затираются повторной активацией без нового значения.
    expect(rows[0]!.tokens).toBe(500);
  });

  it('чек-ин в сутки один: вторая активация того же московского дня не плодит строку журнала', async () => {
    const a = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });
    // 05:50 по Москве.
    const morning = new Date('2026-11-03T02:50:00Z');
    await activateAccount(owner, { id: a, projectId: null, tokens: 400 }, morning);
    // 23:55 по Москве — тот же московский день, но ночной сброс ещё НЕ наступил:
    // это продолжение той же сессии (бонус-то сутки один, очков она не даёт).
    const evening = new Date('2026-11-03T20:55:00Z');
    await activateAccount(owner, { id: a, projectId: null, tokens: undefined }, evening);

    // Одна строка журнала на московские сутки: чек-ин в день один, и вторая
    // активация дня обновляет строку, а не заводит вторую.
    const rows = await refs.current!.select().from(accountsUsage);
    expect(rows.length).toBe(1);
    expect(rows[0]!.usedOn).toBe('2026-11-03');
    // Очки дня не затерлись: их не передавали — «не меняю».
    expect(rows[0]!.tokens).toBe(400);

    // Окно не сдвинулось: сессия та же (чек-ин в сутки один).
    const [row] = await refs.current!
      .select()
      .from(accountsAccount)
      .where(eq(accountsAccount.id, a));
    expect(row!.usedOn).toBe('2026-11-03');
    // ⚠️ **Момент последней выдачи — «сейчас»** (это и есть смысл поля
    // `used_at`; по нему идёт порядок карусели — «кто дольше всех не выдавали,
    // тот первый»). Заморозка момента останавливала круг выдачи: Карман отдавал
    // один и тот же аккаунт (живой случай 18.12.2026: 25 одинаковых подряд).
    expect(new Date(row!.usedAt!).getTime()).toBe(evening.getTime());
  });

  it('активация аккаунта, чью сессию сняли (сторож вернул в оборот), — НОВОЕ событие, а не перезапись прежней строки', async () => {
    // Миграция 0036: журнал — события. Раньше строка дня была одна (UNIQUE), и
    // активация такого аккаунта ПЕРЕЗАПИСЫВАЛА чужую выдачу того же дня — запись
    // терялась вместе с её очками и проектом.
    const a = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });
    // Строка журнала за 3 ноября есть, а сессии нет: `used_at` пуст (сторож когда-то
    // вернул аккаунт в оборот, сняв отметку).
    await refs.current!.insert(accountsUsage).values({
      userId: owner.id,
      accountId: a,
      usedOn: '2026-11-03',
      tokens: 400,
      activationIndex: 2,
      source: 'api',
    });

    await activateAccount(owner, { id: a, projectId: null, tokens: 400 }, NOW);

    // Прежняя строка не тронута, новая выдача — отдельной строкой.
    const rows = await refs.current!.select().from(accountsUsage);
    expect(rows.length).toBe(2);
    const sources = rows.map((row) => row.source).sort();
    expect(sources).toEqual(['api', 'owner']);
  });

  it('после сброса окна (05:00 МСК) — новая сессия: своя строка журнала на новые сутки', async () => {
    const a = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });
    // 05:50 по Москве 3 ноября.
    const morning = new Date('2026-11-03T02:50:00Z');
    await activateAccount(owner, { id: a, projectId: null, tokens: 400 }, morning);
    // 04:10 по Москве 4 ноября: окно суток ещё прежнее (сброс в 05:00 МСК), значит
    // сессия продолжается и строка журнала та же.
    const beforeReset = new Date('2026-11-04T01:10:00Z');
    await activateAccount(owner, { id: a, projectId: null, tokens: undefined }, beforeReset);

    const sameWindow = await refs.current!.select().from(accountsUsage);
    expect(sameWindow.length).toBe(1);
    expect(sameWindow[0]!.usedOn).toBe('2026-11-03');

    // 05:10 по Москве 4 ноября: началось новое окно суток.
    const afterReset = new Date('2026-11-04T02:10:00Z');
    await activateAccount(owner, { id: a, projectId: null, tokens: undefined }, afterReset);

    // Новые операционные сутки — новая строка журнала.
    const rows = await refs.current!.select().from(accountsUsage);
    expect(rows.length).toBe(2);
    expect(rows.map((row) => row.usedOn)).toEqual(['2026-11-03', '2026-11-04']);

    // Момент активации — новый: окно началось заново.
    const [row] = await refs.current!
      .select()
      .from(accountsAccount)
      .where(eq(accountsAccount.id, a));
    expect(new Date(row!.usedAt!).getTime()).toBe(afterReset.getTime());
  });

  it('активация с проеклем записывает проект в строку и в журнал', async () => {
    const projectId = await createProject(owner, { name: 'Сабантуй' });
    const a = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });
    await activateAccount(owner, { id: a, projectId, tokens: 42 }, NOW);

    const [row] = await refs.current!
      .select()
      .from(accountsAccount)
      .where(eq(accountsAccount.id, a));
    expect(row!.usedProjectId).toBe(projectId);
    expect(row!.lastTokens).toBe(42);
    expect(row!.usedOn).toBe('2026-11-03');
  });

  it('продолжение сессии не сдвигает окно и не плодит строки журнала; момент последней выдачи двигается', async () => {
    const a = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });
    await activateAccount(owner, { id: a, projectId: null, tokens: 10 }, NOW);
    const [first] = await refs.current!
      .select()
      .from(accountsAccount)
      .where(eq(accountsAccount.id, a));
    // Postgres отдаёт timestamptz строкой, поэтому сверяем момент, а не текст.
    expect(new Date(first!.usedAt!).getTime()).toBe(NOW.getTime());

    // Копирование пароля через час — та же сессия.
    const later = new Date(NOW.getTime() + 60 * 60 * 1000);
    await activateAccount(
      owner,
      { id: a, projectId: null, tokens: undefined },
      later,
    );
    const [second] = await refs.current!
      .select()
      .from(accountsAccount)
      .where(eq(accountsAccount.id, a));
    // Окно — то же: сессия продолжается (окно не сдвигается).
    expect(second!.usedOn).toBe(first!.usedOn);
    // ⚠️ **Момент последней выдачи — «сейчас».** Это и есть смысл поля
    // (`used_at`): по нему строится порядок карусели («кто дольше всех не
    // выдавали — тот первый»). Заморозка момента при открытой сессии
    // останавливала круг: Карман отдавал один и тот же аккаунт (живой случай
    // 18.12.2026: 25 одинаковых аккаунтов подряд).
    expect(new Date(second!.usedAt!).getTime()).toBe(later.getTime());
    // И в журнале по-прежнему одна строка.
    const rows = await refs.current!.select().from(accountsUsage);
    expect(rows.length).toBe(1);
  });

  it('после истечения окна новая активация открывает новую сессию и новую строку журнала', async () => {
    const a = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });
    await activateAccount(owner, { id: a, projectId: null, tokens: 10 }, LONG_AGO);
    // Окно 10 ч от LONG_AGO истекло к NOW — это НОВАЯ сессия.
    await activateAccount(owner, { id: a, projectId: null, tokens: 20 }, NOW);

    const rows = await refs.current!.select().from(accountsUsage);
    expect(rows.length).toBe(2);
    const [row] = await refs.current!
      .select()
      .from(accountsAccount)
      .where(eq(accountsAccount.id, a));
    expect(new Date(row!.usedAt!).getTime()).toBe(NOW.getTime());
    expect(row!.lastTokens).toBe(20);
  });

  it('чужой проект не принимается: активация не проходит', async () => {
    const a = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });
    const foreignProject = await createProject(stranger, { name: 'Чужой' });
    expect(await activateAccount(owner, { id: a, projectId: foreignProject, tokens: 1 }, NOW)).toBe(
      false,
    );
  });

  it('чужой аккаунт не активируется', async () => {
    const a = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });
    expect(await activateAccount(stranger, { id: a, projectId: null, tokens: 1 }, NOW)).toBe(false);
  });
});

describe('мультиаккаунт: верхний слот и порядок активированных', () => {
  it('верхний слот — следующий свободный; после активации его место занимает следующий', async () => {
    const a = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });
    const b = await createAccount(owner, { title: 'B', email: 'b@example.test', password: 'p' });

    const before = splitAccounts(await listAccounts(owner, NOW), NOW);
    expect(before.next?.id).toBe(a);

    await activateAccount(owner, { id: a, projectId: null, tokens: 0 }, NOW);

    const after = splitAccounts(await listAccounts(owner, NOW), NOW);
    // Слот освободился — встал следующий свободный, а активированный ушёл вниз.
    expect(after.next?.id).toBe(b);
    expect(after.activated.map((row) => row.id)).toEqual([a]);
  });

  it('активированные в списке — свежий сверху', async () => {
    const a = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });
    const b = await createAccount(owner, { title: 'B', email: 'b@example.test', password: 'p' });
    await activateAccount(owner, { id: a, projectId: null, tokens: 0 }, NOW);
    await activateAccount(
      owner,
      { id: b, projectId: null, tokens: 0 },
      new Date(NOW.getTime() + 60 * 60 * 1000),
    );

    const split = splitAccounts(
      await listAccounts(owner, new Date(NOW.getTime() + 60 * 60 * 1000)),
      new Date(NOW.getTime() + 60 * 60 * 1000),
    );
    // B активирован позже — он выше.
    expect(split.activated.map((row) => row.id)).toEqual([b, a]);
  });

  it('один аккаунт по id читается владельцем, чужому — нет (для всплывающего окна)', async () => {
    const a = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });
    const found = await listAccount(owner, a, NOW);
    expect(found?.id).toBe(a);
    expect(found?.email).toBe('a@example.test');
    expect(await listAccount(stranger, a, NOW)).toBeNull();
    expect(await listAccount(owner, 999999, NOW)).toBeNull();
  });
});

/**
 * Клетка бонуса — по ОПЕРАЦИОННЫМ суткам (05:00 → 05:00 МСК), а не по календарной
 * дате (заказ владельца 21.11: тысячные — в начало очереди карусели).
 *
 * Между 00:00 и 05:00 МСК календарная дата уже новая, а наши сутки — ещё вчерашние:
 * леджер за вчера (забор в 05:00) — единственное место, где лежит свежая клетка.
 * По календарной дате список в это окно её терял, и приоритет тысячных молча
 * выключался на пять часов — как раз на ночь, когда потребители просят аккаунты.
 */
describe('мультиаккаунт: клетка бонуса — по операционным суткам', () => {
  /** 03:30 МСК 18.11 — наши сутки ещё вчерашние (смена в 05:00). */
  const NIGHT = new Date('2026-11-18T00:30:00Z');
  /** Дата суток, которые сейчас идут: 17.11 → 18.11. */
  const OPERATIONAL_DATE = '2026-11-17';

  it('в ночном окне клетка видна: забор вчерашнего утра — это наша свежая клетка', async () => {
    const id = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });
    await refs.current!.insert(accountsDailyBonus).values({
      userId: owner.id,
      accountId: id,
      usedOn: OPERATIONAL_DATE,
      dayNo: 4,
      points: 1000,
      remaining: 1000,
      status: 3,
      claimResult: 1,
      claimId: 'claim-night',
      claimedAt: '2026-11-17T02:00:00.000Z',
      checkedAt: '2026-11-17T02:00:00.000Z',
    });

    const [row] = await listAccounts(owner, NIGHT);

    expect(row!.bonusOurs).toBe(true);
    expect(row!.bonusPoints).toBe(1000);
    expect(row!.bonusDayNo).toBe(4);
  });

  it('тысячная клетка встаёт в начало очереди и ночью', async () => {
    const four = await createAccount(owner, { title: 'Четыре', email: 'four@example.test', password: 'p' });
    const thousand = await createAccount(owner, { title: 'Тысяча', email: 'thousand@example.test', password: 'p' });
    // Забор вчерашнего утра: у «тысячи» клетка 4 (1000 очков), у «четырёхсотки» — 5.
    await refs.current!.insert(accountsDailyBonus).values([
      {
        userId: owner.id,
        accountId: four,
        usedOn: OPERATIONAL_DATE,
        dayNo: 5,
        points: 400,
        remaining: 400,
        status: 3,
        claimResult: 1,
        claimId: 'claim-four',
        claimedAt: '2026-11-17T02:00:00.000Z',
        checkedAt: '2026-11-17T02:00:00.000Z',
      },
      {
        userId: owner.id,
        accountId: thousand,
        usedOn: OPERATIONAL_DATE,
        dayNo: 4,
        points: 1000,
        remaining: 1000,
        status: 3,
        claimResult: 1,
        claimId: 'claim-thousand',
        claimedAt: '2026-11-17T02:00:00.000Z',
        checkedAt: '2026-11-17T02:00:00.000Z',
      },
    ]);

    const split = splitAccounts(await listAccounts(owner, NIGHT), NIGHT);

    expect(split.next?.id).toBe(thousand);
  });
});

/**
 * Одна строка аккаунта — одно правило (промт КАРМАНА #1219).
 *
 * ## Что было сломано
 *
 * Строка аккаунта строится в двух местах: список (`listAccounts`) и один аккаунт
 * по id (`listAccount` — всплывающее окно). Правило «клетка бонуса живёт по
 * операционным суткам (05:00 → 05:00 МСК)» было написано в них ДВАЖДЫ, и копии
 * разошлись: список брал день по операционным суткам, а окно — по КАЛЕНДАРНОЙ
 * дате.
 *
 * Между 00:00 и 05:00 МСК календарная дата уже новая, а наши сутки — ещё
 * вчерашние, и свежая клетка лежит в леджере за вчера. Окно читало пустую
 * строку: `bonusOurs` был null, и `isSpent` уходил в ветку «панель сказала
 * „забрано“» — то есть окно помечало аккаунт СОЖЖЁННЫМ, а панель в тот же
 * момент отдавала его свободным.
 *
 * ## Почему гейт такой
 *
 * Не «клетка видна в ночном окне» (это уже проверяет гейт выше — но только для
 * СПИСКА), а СРАВНЕНИЕ двух строк: строка окна обязана быть ровно той же, что
 * строка панели. Проверка ловит любое будущее расхождение правил между двумя
 * копиями строки — а не только сегодняшний случай с датой.
 */
describe('мультиаккаунт: строка аккаунта по id — та же строка, что и в списке', () => {
  /** 03:30 МСК 18.11 — наши сутки ещё вчерашние (смена в 05:00). */
  const NIGHT = new Date('2026-11-18T00:30:00Z');
  /** Дата суток, которые сейчас идут: 17.11 → 18.11. */
  const OPERATIONAL_DATE = '2026-11-17';
  /** Полдень 18.11 МСК — наши сутки уже сегодняшние. */
  const DAY = new Date('2026-11-18T09:00:00Z');

  /** Забор вчерашнего утра: клетка 4 (1000 очков), забрали мы. */
  async function seedCell(accountId: number): Promise<void> {
    await refs.current!.insert(accountsDailyBonus).values({
      userId: owner.id,
      accountId,
      usedOn: OPERATIONAL_DATE,
      dayNo: 4,
      points: 1000,
      remaining: 1000,
      status: 3,
      claimResult: 1,
      claimId: 'claim-one-row',
      claimedAt: '2026-11-17T02:00:00.000Z',
      checkedAt: '2026-11-17T02:00:00.000Z',
    });
  }

  it('в ночном окне окно видит ту же клетку бонуса, что и панель', async () => {
    const id = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });
    await seedCell(id);

    const one = await listAccount(owner, id, NIGHT);

    // Клетку забрали МЫ → очки свежие и наши.
    expect(one!.bonusOurs).toBe(true);
    expect(one!.bonusPoints).toBe(1000);
    expect(one!.bonusDayNo).toBe(4);
    // И аккаунт НЕ сожжён: сессия не открыта, свежего ответа панели нет.
    expect(one!.spent).toBe(false);
  });

  it('строка окна совпадает со строкой панели — и днём, и ночью', async () => {
    const id = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });
    await seedCell(id);

    for (const moment of [DAY, NIGHT]) {
      const [panel] = await listAccounts(owner, moment);
      const one = await listAccount(owner, id, moment);

      expect(one, `момент ${moment.toISOString()}`).toEqual(panel);
    }
  });

  it('в ночном окне окно не помечает аккаунт сожжённым, когда панель говорит «забрано»', async () => {
    const id = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });
    await seedCell(id);
    // Свежий ответ панели: клетка забрана (статус 3) — так выглядит аккаунт после
    // нашего утреннего обхода.
    await writePanelState(owner.id, id, OWNER_TIMEZONE, {
      cell_no: 4,
      status: 3,
      points: 1000,
      can_claim: false,
      checked_at: NIGHT.toISOString(),
    });

    const [panel] = await listAccounts(owner, NIGHT);
    const one = await listAccount(owner, id, NIGHT);

    // Клетку забрали МЫ → очки свежие и наши → аккаунт в обороте.
    expect(panel!.spent).toBe(false);
    // Окно читало пустую строку леджера, и `isSpent` уходил в ветку «панель сказала
    // „забрано“» — то есть помечало аккаунт СОЖЖЁННЫМ, пока панель отдавала его
    // свободным.
    expect(one!.spent).toBe(false);
    // И очки следующей активации — по клетке из леджера, а не ноль.
    expect(one!.weekPointsNext).toBe(1000);
  });
});

describe('мультиаккаунт: массовый импорт', () => {
  it('импортирует список, название по умолчанию — имя ящика', async () => {
    const result = await importAccounts(owner, [
      { email: 'valstan@valstan.ru', password: 'p1' },
      { email: '1@id45d.myjino.ru', password: 'p2', title: 'Матрица РМЗ' },
    ]);
    expect(result.created).toBe(2);
    expect(result.skipped).toEqual([]);
    expect(result.failed).toEqual([]);

    const list = await listAccounts(owner);
    const titles = list.map((row) => row.title).sort();
    // Название по умолчанию — имя ящика: «valstan@valstan.ru» → «valstan».
    // Порядок после sort(): латиница раньше кириллицы.
    expect(titles).toEqual(['valstan', 'Матрица РМЗ']);
  });

  it('повторный импорт того же списка ничего не ломает (идемпотентно)', async () => {
    const items = [{ email: 'a@example.test', password: 'p' }];
    expect((await importAccounts(owner, items)).created).toBe(1);
    const second = await importAccounts(owner, items);
    expect(second.created).toBe(0);
    expect(second.skipped).toEqual(['a@example.test']);
    expect((await listAccounts(owner)).length).toBe(1);
  });

  it('почта нормализуется в нижний регистр', async () => {
    await importAccounts(owner, [{ email: 'Mixed@Example.TEST', password: 'p' }]);
    const list = await listAccounts(owner);
    expect(list[0]!.email).toBe('mixed@example.test');
  });

  it('чужой список не импортируется', async () => {
    const result = await importAccounts(stranger, [{ email: 'x@example.test', password: 'p' }]);
    expect(result.created).toBe(1);
    expect((await listAccounts(owner)).length).toBe(0);
    expect((await listAccounts(stranger)).length).toBe(1);
  });
});

describe('мультиаккаунт: проекты и статистика', () => {  it('проекты видны только владельцу', async () => {
    await createProject(owner, { name: 'Казанская' });
    expect((await listProjects(owner)).map((p) => p.name)).toEqual(['Казанская']);
    expect((await listProjects(stranger)).length).toBe(0);
  });

  it('свод по проектам считается по леджеру: очки вендора, а не модель', async () => {
    const p1 = await createProject(owner, { name: 'Матрица РМЗ' });
    const p2 = await createProject(owner, { name: 'Сабантуй' });
    const a = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });
    const b = await createAccount(owner, { title: 'B', email: 'b@example.test', password: 'p' });
    // Первая сессия аккаунта A — за 30 часов до NOW, вторая — сейчас: между ними
    // окно 10 ч успело истекнуть, значит это две РАЗНЫЕ выдачи в статистике.
    await handCell({ accountId: a, projectId: p1, points: 400, at: LONG_AGO });
    await handCell({ accountId: b, projectId: p2, points: 1000 });
    await handCell({ accountId: a, projectId: p1, points: 400 });

    const usage = await projectUsage(owner);
    expect(usage[0]).toEqual({
      group: 'Сабантуй',
      activations: 1,
      tokens: 1000,
    });
    expect(usage[1]).toEqual({
      group: 'Матрица РМЗ',
      activations: 2,
      tokens: 800,
    });
  });
});

/**
 * Расход по запросам проектов — отдельно от расхода владельца (заказ 14.11).
 *
 * Различать по названию проекта нельзя: у владельца «САРАФАН» (кириллица —
 * программирование), у комнаты «SARAFAN» (латиница) — разница в один символ.
 * Поэтому в журнале живёт МЕТКА `source` ('owner' | 'api'), и статистика по дням
 * считает расход проектов по ней.
 */
describe('мультиаккаунт: расход по запросам проектов отдельно от своего', () => {
  it('активация проектом помечена как расход по API, кнопка владельца — как свой', async () => {
    const p1 = await createProject(owner, { name: 'САРАФАН' });
    const p2 = await createProject(owner, { name: 'SARAFAN' });
    const a = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });
    const b = await createAccount(owner, { title: 'B', email: 'b@example.test', password: 'p' });

    await activateAccount(owner, { id: a, projectId: p1 }, NOW);
    await activateAccount(owner, { id: b, projectId: p2, source: 'api' }, NOW);

    const [ownerRow] = await refs.current!
      .select()
      .from(accountsUsage)
      .where(eq(accountsUsage.accountId, a));
    const [apiRow] = await refs.current!
      .select()
      .from(accountsUsage)
      .where(eq(accountsUsage.accountId, b));
    expect(ownerRow!.source).toBe('owner');
    expect(apiRow!.source).toBe('api');

    // По дням: расход проектов — отдельно, с проектом внутри дня. Название
    // приведено к канону: «SARAFAN» (латиница) — это продсервер Сарафана
    // (заказ владельца 21.11).
    //
    // Выдачу комнате видно в ЛЕДЖЕРЕ (промт КАРМАНА #458): там номинал клетки
    // вендора — правда, а не модельное предсказание журнала.
    await handCell({ accountId: b, projectId: p2, points: 400 });
    const apiUsage = await apiUsageByDay(owner);
    expect(apiUsage.length).toBe(1);
    expect(apiUsage[0]!.activations).toBe(1);
    expect(apiUsage[0]!.tokens).toBe(400);
    expect(apiUsage[0]!.projects).toEqual([
      { group: 'Прод САРАФАН', activations: 1, tokens: 400 },
    ]);
  });

  it('метка API не стирается, когда владелец переписал строку дня', async () => {
    const p = await createProject(owner, { name: 'SARAFAN' });
    const a = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });

    await activateAccount(owner, { id: a, projectId: p, source: 'api' }, NOW);
    // Владелец поправил номер клетки в тот же день — расход проекта обязан остаться.
    await activateAccount(owner, { id: a, projectId: p, activationIndex: 3 }, NOW);

    const [row] = await refs.current!
      .select()
      .from(accountsUsage)
      .where(eq(accountsUsage.accountId, a));
    expect(row!.source).toBe('api');
    expect(row!.activationIndex).toBe(3);
  });

  it('чужой не видит расход по запросам проектов', async () => {
    const p = await createProject(owner, { name: 'SARAFAN' });
    const a = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });
    await activateAccount(owner, { id: a, projectId: p, source: 'api' }, NOW);

    expect(await apiUsageByDay(stranger)).toEqual([]);
  });
  it('проект чужой строки не переписывается (гонка «владелец активировал и тут же отдали»)', async () => {
    // Живые данные показали такую гонку: владелец активировал аккаунт для своего
    // программирования, и в ту же минуту его отдали проекту — проект строки уезжал
    // в «КАРМАН», и 400 очков расхода проекта исчезали из его статистики.
    const p1 = await createProject(owner, { name: 'Матрица РМЗ' });
    const p2 = await createProject(owner, { name: 'Сарафан' });
    const a = await createAccount(owner, { title: 'A', email: 'a@example.test', password: 'p' });

    // Строка владельца (source = owner), затем проектный запрос на тот же аккаунт.
    await activateAccount(owner, { id: a, projectId: p1 }, NOW);
    await activateAccount(owner, { id: a, projectId: p2, source: 'api' }, NOW);
    const [row] = await refs.current!
      .select()
      .from(accountsUsage)
      .where(eq(accountsUsage.accountId, a));
    expect(row!.projectId).toBe(p1);
    expect(row!.source).toBe('owner');

    // И наоборот: строка проекта не забирается программированием владельца.
    const b = await createAccount(owner, { title: 'B', email: 'b@example.test', password: 'p' });
    await activateAccount(owner, { id: b, projectId: p2, source: 'api' }, NOW);
    await activateAccount(owner, { id: b, projectId: p1 }, NOW);
    const [apiRow] = await refs.current!
      .select()
      .from(accountsUsage)
      .where(eq(accountsUsage.accountId, b));
    expect(apiRow!.projectId).toBe(p2);
    expect(apiRow!.source).toBe('api');
  });
});

/**
 * Свод по проектам в ГРУППАХ (заказ владельца 21.11): синонимы одного проекта
 * сливаются, продсервер Сарафана виден отдельно, общие очки («brain» и «без
 * проекта») делятся поровну между проектами программирования и сами не
 * показываются.
 */
describe('мультиаккаунт: свод по проектам в группах', () => {
  it('синонимы сливаются, продсервер отделён, общие очки делятся поровну', async () => {
    const matrix = await createProject(owner, { name: 'Матрица РМЗ' });
    const matrixRoom = await createProject(owner, { name: 'MatricaRMZ' });
    const sarafan = await createProject(owner, { name: 'САРАФАН' });
    const prod = await createProject(owner, { name: 'SARAFAN' });
    const brain = await createProject(owner, { name: 'brain' });

    const mk = async (email: string) =>
      createAccount(owner, { title: '', email, password: 'p' });

    // Выдачи — в леджере (источник правды по очкам, промт КАРМАНА #458).
    await handCell({ accountId: await mk('a@example.test'), projectId: matrix, points: 1000 });
    await handCell({ accountId: await mk('b@example.test'), projectId: matrixRoom, points: 400 });
    await handCell({ accountId: await mk('c@example.test'), projectId: sarafan, points: 400 });
    await handCell({ accountId: await mk('d@example.test'), projectId: prod, points: 400 });
    // Общие: комната Мозга и выдача без проекта — 800 очков на двоих.
    await handCell({ accountId: await mk('e@example.test'), projectId: brain, points: 600 });
    await handCell({ accountId: await mk('f@example.test'), projectId: null, points: 200 });

    const usage = await projectUsage(owner);
    expect(usage).toEqual([
      // «Матрица РМЗ» + «MatricaRMZ» = 1400, плюс половина общих (400).
      { group: 'Матрица РМЗ', activations: 3, tokens: 1800 },
      // «САРАФАН» — программирование: 400 своих + 400 доли общих.
      { group: 'САРАФАН', activations: 2, tokens: 800 },
      // Продсервер: своей доли не получает.
      { group: 'Прод САРАФАН', activations: 1, tokens: 400 },
    ]);
  });

  it('в блоке «Расход по запросам» общих очков нет', async () => {
    const prod = await createProject(owner, { name: 'setka' });
    const brain = await createProject(owner, { name: 'brain' });
    const a = await createAccount(owner, { title: '', email: 'g@example.test', password: 'p' });
    const b = await createAccount(owner, { title: '', email: 'h@example.test', password: 'p' });

    await handCell({ accountId: a, projectId: prod, points: 400 });
    await handCell({ accountId: b, projectId: brain, points: 400 });

    const apiUsage = await apiUsageByDay(owner);
    expect(apiUsage[0]!.projects).toEqual([
      { group: 'Прод САРАФАН', activations: 1, tokens: 400 },
    ]);
  });
});

/**
 * Статистика по дням и рейтинг аккаунтов (заказ владельца 05.11).
 *
 * Считается по журналу активаций: у аккаунта хранится только последняя
 * активация, а владельцу нужно «сколько раз он был активирован» и «сколько
 * токенов на него ушло» — за всю историю.
 */
describe('мультиаккаунт: свод по дням и рейтинг', () => {
  it('в строке аккаунта видно число активаций и сумму токенов за всю историю', async () => {
    const projectId = await createProject(owner, { name: 'Матрица РМЗ' });
    const id = await createAccount(owner, {
      title: 'A',
      email: 'rating@example.test',
      password: 'p',
    });
    // Две разные сессии: окно 10 ч между ними истекло.
    await activateAccount(owner, { id, projectId, tokens: 100 }, LONG_AGO);
    await activateAccount(owner, { id, projectId, tokens: 250 }, NOW);

    const list = await listAccounts(owner, NOW);
    const row = list.find((r) => r.id === id)!;
    expect(row.activations).toBe(2);
    expect(row.totalTokens).toBe(350);
    // За последнюю активацию — свои 250 (поле «токены за активацию»).
    expect(row.lastTokens).toBe(250);
    expect(row.projectName).toBe('Матрица РМЗ');
  });

  it('свод по дням: активации, задействованные проекты и токены', async () => {
    const p1 = await createProject(owner, { name: 'Матрица РМЗ' });
    const p2 = await createProject(owner, { name: 'Сабантуй' });
    const a = await createAccount(owner, { title: 'A', email: 'day-a@example.test', password: 'p' });
    const b = await createAccount(owner, { title: 'B', email: 'day-b@example.test', password: 'p' });
    // Выдачи — в леджере: очки клетки вендора (промт КАРМАНА #458).
    await handCell({ accountId: a, projectId: p1, points: 400, at: LONG_AGO });
    await handCell({ accountId: b, projectId: p2, points: 700 });
    await handCell({ accountId: a, projectId: p1, points: 250 });

    const daily = await dailyUsage(owner);
    // Свежий день сверху.
    expect(daily[0]).toEqual({
      usedOn: '2026-11-03',
      activations: 2,
      projects: 2,
      tokens: 950,
    });
    expect(daily[1]).toEqual({
      usedOn: '2026-11-02',
      activations: 1,
      projects: 1,
      tokens: 400,
    });
  });

});

/**
 * Панель MiniMax как источник правды (заказ владельца 16.11: «сделать аккаунты
 * активными, когда очки появятся»).
 *
 * Панель лежит в БД (`account_panel_state`), её ответ — истина о наличии очков;
 * протухший ответ — «не знаю», и тогда решает старая эвристика.
 */
describe('мультиаккаунт: панель MiniMax возвращает аккаунты в оборот', () => {
  it('панель сказала «очки есть» — аккаунт снова свободен', async () => {
    const a = await createAccount(owner, { title: 'A', email: 'panel@example.test', password: 'p' });
    await activateAccount(owner, { id: a, projectId: null, tokens: 400 }, NOW);

    // Без панели аккаунт сожжён: ночной сброс после активации ещё не наступил.
    const before = await listAccounts(owner, NOW);
    expect(before[0]!.spent).toBe(true);
    expect(before[0]!.panelStatus).toBeNull();

    await writePanelState(owner.id, a, OWNER_TIMEZONE, {
      cell_no: 2,
      status: 2,
      points: 400,
      can_claim: true,
      checked_at: NOW.toISOString(),
    });

    const after = await listAccounts(owner, NOW);
    expect(after[0]!.spent).toBe(false);
    expect(after[0]!.panelStatus).toBe(2);
    expect(after[0]!.weekPointsNext).toBe(400);
  });

  it('протухший ответ панели — «не знаю»: решает эвристика', async () => {
    const a = await createAccount(owner, { title: 'A', email: 'stale@example.test', password: 'p' });
    await activateAccount(owner, { id: a, projectId: null, tokens: 400 }, NOW);
    await writePanelState(owner.id, a, OWNER_TIMEZONE, {
      cell_no: 2,
      status: 2,
      points: 400,
      can_claim: true,
      checked_at: new Date(NOW.getTime() - 2 * 60 * 60_000).toISOString(),
    });

    const list = await listAccounts(owner, NOW);
    expect(list[0]!.spent).toBe(true);
    expect(list[0]!.panelStatus).toBeNull();
  });

  it('активация помечает ответ панели «очки сожжены» (ответ НЕ удаляется)', async () => {
    const a = await createAccount(owner, { title: 'A', email: 'forget@example.test', password: 'p' });
    await writePanelState(owner.id, a, OWNER_TIMEZONE, {
      cell_no: 2,
      status: 2,
      points: 400,
      can_claim: true,
      checked_at: NOW.toISOString(),
    });
    expect((await readPanelStates(owner.id, OWNER_TIMEZONE, [a])).size).toBe(1);

    await activateAccount(owner, { id: a, projectId: null, tokens: 400 }, NOW);

    // Ответ помечен, а не удалён: удалённый ответ вернул бы строку к модели по
    // датам, а модель с панелью разошлась (живьём 16.11 — у 48 аккаунтов из
    // 109 разный класс очков) — и в каталоге появлялись «тысячные», которые
    // на деле давали 400.
    const stored = await readPanelStates(owner.id, OWNER_TIMEZONE, [a]);
    expect(stored.size).toBe(1);
    expect(stored.get(a)?.can_claim).toBe(false);
    expect(stored.get(a)?.status).toBe(3);
    expect(stored.get(a)?.points).toBe(0);
  });

  it('гонка за аккаунт: второй не получает занятый аккаунт (onlyIfFree)', async () => {
    const a = await createAccount(owner, { title: 'A', email: 'race@example.test', password: 'p' });
    await activateAccount(owner, { id: a, projectId: null, tokens: 400 }, NOW);

    // Второй проект в ту же минуту: аккаунт уже занят — захват не проходит.
    const claimed = await activateAccount(
      owner,
      { id: a, projectId: null, tokens: 400 },
      NOW,
      { onlyIfFree: true },
    );
    expect(claimed).toBe(false);

    const rows = await refs.current!.select().from(accountsUsage);
    expect(rows.length).toBe(1);
  });
});
