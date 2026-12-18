import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { and, eq } from 'drizzle-orm';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import {
  accountsAccount,
  accountsDailyBonus,
  accountsProject,
  accountsUsage,
  accountToken,
  secretsAudit,
  secretsProject,
  secretsToken,
} from '@/lib/db/schema';
import { hashToken } from '@/lib/secrets/token';
import { encryptSecret } from '@/lib/secrets/crypto';
import { accountPasswordAad } from '@/lib/services/accounts';
import { accountTokenAad } from '@/lib/services/account-tokens';
import { issueAccount, recordObservation, releaseAccountForConsumer } from '@/lib/services/minimax';

/**
 * Гейт машинного доступа к пулу MiniMax (заказ владельца 13.11).
 *
 * Проверяется на настоящей схеме (pglite + наши миграции), сквозным путём:
 * токен комнаты → раздача аккаунта → запись активации → журнал.
 *
 * Что здесь закрыто:
 * - **раздача отдаёт 400-очковый аккаунт**, даже когда рядом есть тысячник
 *   (тысячные владелец оставляет себе под программирование);
 * - **пароль доезжает** до проекта расшифрованным (иначе проект не активирует);
 * - **запись идёт тем же путём, что и кнопка владельца**: строка журнала на сегодня,
 *   очки по клетке, проект = комната;
 * - **повтор от другого проекта — 409** (одна правда об аккаунте в сутки);
 * - **повтор от того же проекта — обновление**, а не вторая строка.
 */

const refs = vi.hoisted(() => ({ current: undefined as TestDb | undefined }));
vi.mock('@/lib/db/client', () => ({
  get db() {
    return refs.current;
  },
}));

// Refresh одноразовый, но цепочку продлевает: при протухшем access мы обновляем
// пару сами (мандат владельца 15.11 — «токены не протухли»).
const oauth = vi.hoisted(() => ({ refreshAccessToken: vi.fn(), signinStatus: vi.fn() }));
vi.mock('@/lib/minimax/oauth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/minimax/oauth')>();
  return { ...actual, refreshAccessToken: oauth.refreshAccessToken, signinStatus: oauth.signinStatus };
});

// Вендор: забор бонуса (заказ владельца 20.11 — забор В МОМЕНТ ВЫДАЧИ).
// Ответ на забор — единственный честный признак «есть ли на аккаунте очки».
const claim = vi.hoisted(() => ({ claimDailyBonus: vi.fn() }));
vi.mock('@/lib/minimax/claim', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/minimax/claim')>();
  return { ...actual, claimDailyBonus: claim.claimDailyBonus };
});

// Панель остатка (`credit/details`) — настоящий баланс очков аккаунта.
const balance = vi.hoisted(() => ({ readBalance: vi.fn() }));
vi.mock('@/lib/minimax/balance', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/minimax/balance')>();
  return { ...actual, readBalance: balance.readBalance };
});

let pg: PGlite | undefined;

const OWNER_ID = 1; // admin из scripts/bootstrap.sql
const ROOM_TOKEN = 'skm_test_room_token_0123456789abcdef';
const OTHER_ROOM_TOKEN = 'skm_test_other_room_token_0123456789';
const BRAIN_TOKEN = 'skm_test_brain_room_token_0123456789abc';
const PASSWORD = 'пароль-из-vault';
const NOW = new Date('2026-11-13T12:00:00Z'); // 15:00 по Москве
const TODAY = '2026-11-13';

/** Комната с пишущим токеном. */
async function makeRoom(slug: string, name: string, token: string) {
  const [room] = await refs.current!
    .insert(secretsProject)
    .values({ userId: OWNER_ID, name, slug })
    .returning({ id: secretsProject.id });
  await refs.current!.insert(secretsToken).values({
    projectId: room!.id,
    name: 'rw',
    tokenPrefix: token.slice(0, 12),
    tokenHash: hashToken(token),
    canWrite: true,
  });
  return room!.id;
}

/** Аккаунт пула с зашифрованным паролем. */
async function makeAccount(title: string, email: string, usedOn: string | null, usedAt: Date | null) {
  const [row] = await refs.current!
    .insert(accountsAccount)
    .values({
      userId: OWNER_ID,
      title,
      email,
      passwordCt: '',
      passwordIv: '',
      passwordTag: '',
      usedOn,
      usedAt: usedAt ? usedAt.toISOString() : null,
    })
    .returning({ id: accountsAccount.id });
  const enc = encryptSecret(PASSWORD, accountPasswordAad(row!.id));
  await refs.current!
    .update(accountsAccount)
    .set({ passwordCt: enc.ciphertext, passwordIv: enc.iv, passwordTag: enc.authTag })
    .where(eq(accountsAccount.id, row!.id));
  return row!.id;
}

/** Отметка журнала: так аккаунт получает серию дней и клетку. */
async function makeCheckIn(accountId: number, usedOn: string, activationIndex: number) {
  // source='api' — отметка о выдаче потребителю. Ручная активация владельца
  // ('owner') убирает аккаунт из счётчика до следующего забора (заказ владельца
  // 19.11, ночь) — в обычных кейсах пула её быть не должно.
  await refs.current!.insert(accountsUsage).values({
    userId: OWNER_ID,
    accountId,
    usedOn,
    tokens: 400,
    activationIndex,
    source: 'api',
  });
}

/**
 * Пара токенов аккаунта — как её кладёт владелец через device-flow.
 * Без неё ручка `available` аккаунт не отдаёт: вход в MiniMax делает владелец,
 * у проекта пароля нет.
 */
async function makeTokenPair(accountId: number, access = 'ACCESS-1', refresh = 'REFRESH-1') {
  const enc = encryptSecret(
    JSON.stringify({ access, refresh }),
    accountTokenAad(accountId),
  );
  await refs.current!.insert(accountToken).values({
    userId: OWNER_ID,
    accountId,
    ciphertext: enc.ciphertext,
    iv: enc.iv,
    authTag: enc.authTag,
    // Вендорский `expires_in` — 12 часов (43 200 с), как в проде. Фикстура в час
    // была неправдоподобной и, после правила «короткий access не отдаём»
    // (остаток < 2 ч — брак), ломала тесты на живую выдачу.
    expiresAt: new Date(NOW.getTime() + 43_200_000).toISOString(),
  });
}

/**
 * Ответ вендора на забор бонуса.
 *
 * С 15.12.2026 забора клетки в выдаче нет, поэтому ответ вендора в выдаче больше не
 * участвует — фикстура осталась для проверок «вендер лежит, а выдача идёт».
 */
function claimAnswer(
  over: { claim_result?: number; day_no?: number; points?: number; claim_id?: string } = {},
) {
  const dayNo = over.day_no ?? 2;
  const points = over.points ?? 400;
  return {
    ok: true as const,
    data: {
      claim_result: over.claim_result ?? 1,
      claim_id: over.claim_id ?? 'claim-1',
      day_no: dayNo,
      points,
      expire_at_ms: NOW.getTime() + 30 * 24 * 3_600_000,
      panel: { days: [{ day_no: dayNo, status: 3, points, is_today: true }] },
    },
  };
}


// Свежая схема на каждый кейс: пул общий, и один кейс не должен видеть аккаунты
// другого (иначе «тысячник отдаётся, когда четырёхсотых нет» ловит чужой аккаунт).
// Комната Сарафана с пишущим токеном — на каждый кейс своя.
beforeEach(async () => {
  process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 7).toString('base64');
  const t = await createTestDb();
  pg = t.pg;
  refs.current = t.db;
  await makeRoom('setka', 'SARAFAN', ROOM_TOKEN);
  oauth.refreshAccessToken.mockReset();
  oauth.refreshAccessToken.mockResolvedValue({
    ok: true,
    data: { accessToken: 'ACCESS-2', refreshToken: 'REFRESH-2', expiresInSeconds: 3600 },
  });
  oauth.signinStatus.mockReset();
  oauth.signinStatus.mockResolvedValue({
    ok: true,
    data: {
      days: [{ day_no: 2, status: 2, points: 400, is_today: true }],
      today: { day_no: 2, status: 2, points: 400, is_today: true },
      canClaim: true,
      points: 400,
    },
  });
  // Забор вендора в выдаче больше не участвует (15.12.2026), но мок остаётся:
  // проверка «вендор лежит, а выдача идёт» должна видеть, что к вендору не ходили.
  claim.claimDailyBonus.mockReset();
  claim.claimDailyBonus.mockResolvedValue(claimAnswer());
  // Панель остатка: по умолчанию очки есть (остаток 400).
  balance.readBalance.mockReset();
  balance.readBalance.mockResolvedValue({
    ok: true,
    balance: {
      state: 'has',
      remaining: 400,
      grants: 1,
      expires_at_ms: NOW.getTime() + 30 * 24 * 3_600_000,
      total_granted: 400,
      total_consumed: 0,
    },
  });
});

afterEach(async () => {
  refs.current = undefined;
  await pg?.close();
  pg = undefined;
});

describe('пул MiniMax: раздача аккаунта проекту', () => {
  it('одна карусель: разделения на 400 и 1000 больше нет', async () => {
    // Заказ владельца 20.11: «сделай одну карусель без разделения… выдавай всем
    // проектам и прод и программированию просто то что есть». Раньше тысячные
    // уходили только программированию, а продсерверу шла отдельная карусель.
    const thousand = await makeAccount('Тысячник', 'thousand@example.test', null, null);
    const four = await makeAccount('Обычный', 'four@example.test', null, null);
    // Клетка 4 → 1000 очков: три отметки подряд (10, 11, 12 → сегодня 4-я).
    await makeCheckIn(thousand, '2026-11-10', 1);
    await makeCheckIn(thousand, '2026-11-11', 2);
    await makeCheckIn(thousand, '2026-11-12', 3);
    await makeCheckIn(four, '2026-11-12', 2);
    await makeTokenPair(thousand, 'ACCESS-T');
    await makeTokenPair(four, 'ACCESS-F');

    const result = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Никто не делит пул по классам: первый в очереди — и есть.
    expect(result.offer.account?.id).toBe(thousand);
    expect(result.offer.account?.email).toBe('thousand@example.test');
    // Клетку и очки мы больше НЕ забираем (15.12.2026) — значит, и не обещаем.
    expect(result.offer.account?.points_next).toBeNull();
    expect(result.offer.account?.activation_index).toBeNull();
    expect(result.offer.tier).toBe('unverified');
    // Пароля в ответе нет: Сарафан работает по почте, секрет наружу не выносим.
    expect('password' in (result.offer.account ?? {})).toBe(false);
  });

  it('комната-потребителя не влияет на выдачу: тот же пул у продсервера и у панели', async () => {
    await makeRoom('gonba', 'GONBA', OTHER_ROOM_TOKEN);
    const thousand = await makeAccount('Тысячник2', 'thousand2@example.test', null, null);
    await makeCheckIn(thousand, '2026-11-10', 1);
    await makeCheckIn(thousand, '2026-11-11', 2);
    await makeCheckIn(thousand, '2026-11-12', 3);
    await makeTokenPair(thousand);

    const result = await issueAccount(OTHER_ROOM_TOKEN, '127.0.0.1', {}, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Раньше тысячная карусель была только для программирования. Теперь — одна
    // очередь на всех.
    expect(result.offer.account?.id).toBe(thousand);
  });

  /**
   * Очки и класс в ответе — НЕ обещаны: клетку мы больше не забираем
   * (решение владельца 15.12.2026, 14:54).
   *
   * Модель клетки с вендором разошлась (живая сверка 16.11 — 48 аккаунтов из
   * 109), а забор в момент выдачи вставал из-за лимита вендора по сети. Значит
   * честный ответ — «не знаю»: сколько очков на аккаунте, потребитель узнаёт у
   * себя, в своей сети, и присылает нам наблюдением.
   */
  it('очки и класс в ответе не обещаны: клетку мы не забираем', async () => {
    const accountId = await makeAccount('Модель врёт', 'lie@example.test', null, null);
    await makeCheckIn(accountId, '2026-11-10', 1);
    await makeCheckIn(accountId, '2026-11-11', 2);
    await makeCheckIn(accountId, '2026-11-12', 3);
    await makeTokenPair(accountId);

    const result = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.offer.account?.id).toBe(accountId);
    expect(result.offer.account?.points_next).toBeNull();
    expect(result.offer.tier).toBe('unverified');
    expect(result.offer.account?.unverified).toBe(true);
    expect(result.offer.account?.hint_source).toBe('model');
  });

  /**
   * ⚠️ ГЛАВНОЕ ПРАВИЛО НОВОЙ ВЫДАЧИ (15.12.2026, 14:54): путь выдачи НЕ ходит к
   * вендору за клеткой.
   *
   * Раньше выдача упиралась в `signin/claim`: вендор режет такие заборы лимитом
   * по сети (`HTTP 429`, код 1400011431) и отдаёт 5xx (код 1406010471) — и
   * потребитель получал `vendor_unavailable`, хотя пул был полон. Теперь забора
   * нет: работоспособность проверяет потребитель, у себя в своей сети.
   */
  it('путь выдачи не ходит к вендору за клеткой', async () => {
    const accountId = await makeAccount('Аккаунт', 'novendor@example.test', null, null);
    await makeTokenPair(accountId);
    // Вендор лежит — выдача от этого не зависит.
    claim.claimDailyBonus.mockRejectedValue(new Error('вендор недоступен'));
    balance.readBalance.mockRejectedValue(new Error('панель недоступна'));

    const result = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.offer.account?.id).toBe(accountId);
    expect(claim.claimDailyBonus).not.toHaveBeenCalled();
    expect(balance.readBalance).not.toHaveBeenCalled();
  });

  /**
   * Мозг (комната brain) берёт из ТОЙ ЖЕ карусели, что и все остальные.
   *
   * Мандат владельца 14.11 («панели программирования предлагать в приоритете 1000
   * токоны») отменён заказом 20.11: одна карусель без разделения.
   */
  it('Мозг берёт из общей карусели: приоритета по классу нет', async () => {
    await makeRoom('brain', 'brain', BRAIN_TOKEN);
    const thousand = await makeAccount('Тысячник', 'thousand@example.test', null, null);
    const four = await makeAccount('Четырёхсот', 'four@example.test', null, null);
    await makeTokenPair(thousand, 'ACCESS-T');
    await makeTokenPair(four, 'ACCESS-F');

    const result = await issueAccount(BRAIN_TOKEN, '127.0.0.1', {}, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.offer.account?.id).toBe(thousand);
  });

  /**
   * ПРАВИЛО ОКНА ВЫДАЧИ (решение владельца 15.12.2026, 14:54).
   *
   * Каждый запрос = одна выдача: КАРМАН отдаёт следующий аккаунт, который в
   * текущем окне (05:00 → 05:00 МСК) ещё не отдавался, и СРАЗУ помечает его
   * использованным. На следующем окне аккаунт снова доступен.
   */
  describe('окно выдачи: 05:00 → 05:00 МСК', () => {
    /** Метка окна аккаунта в базе. */
    async function windowOf(accountId: number): Promise<string | null> {
      const [row] = await refs.current!
        .select({ usedOn: accountsAccount.usedOn })
        .from(accountsAccount)
        .where(eq(accountsAccount.id, accountId))
        .limit(1);
      return row?.usedOn ?? null;
    }

    it('первый вызов отдаёт аккаунт и сразу помечает его использованным в окне', async () => {
      const accountId = await makeAccount('Первый', 'first@example.test', null, null);
      await makeTokenPair(accountId);

      const result = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.offer.account?.id).toBe(accountId);
      // Метка окна — «использован в окне 2026-11-13» (NOW = 15:00 МСК).
      expect(await windowOf(accountId)).toBe(TODAY);
    });

    it('второй вызов в том же окне отдаёт ДРУГОЙ аккаунт', async () => {
      const first = await makeAccount('Первый', 'first2@example.test', null, null);
      const second = await makeAccount('Второй', 'second2@example.test', null, null);
      await makeTokenPair(first, 'ACCESS-1');
      await makeTokenPair(second, 'ACCESS-2');

      const one = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
      const two = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
      expect(one.ok && two.ok).toBe(true);
      if (!one.ok || !two.ok) return;
      expect(one.offer.account?.id).toBe(first);
      expect(two.offer.account?.id).toBe(second);
      // Первый помечен, второй — тоже (своё окно, своя метка).
      expect(await windowOf(first)).toBe(TODAY);
      expect(await windowOf(second)).toBe(TODAY);
    });

    it('круг двигается внутри окна: ранее отданный аккаунт уезжает в конец', async () => {
      // ⚠️ Регрессия (живой случай 18.12.2026): оба аккаунта уже отдавались в
      // этом окне, и метка «когда последний раз отдавали» у них была
      // заморожена (сессия открыта) ⇒ круг карусели стоял: Карман 25 раз
      // подряд отдавал один и тот же аккаунт, а владелец ждал круг по всем 210
      // (заказ 18.12.2026: «карман просто по кругу отдает аккаунты»).
      const earlier = new Date(NOW.getTime() - 2 * 60 * 60 * 1000);
      const later = new Date(NOW.getTime() - 60 * 60 * 1000);
      const stale = await makeAccount('Старый', 'circle-stale@example.test', TODAY, earlier);
      const fresh = await makeAccount('Поменьше', 'circle-fresh@example.test', TODAY, later);
      await makeTokenPair(stale, 'ACCESS-STALE');
      await makeTokenPair(fresh, 'ACCESS-FRESH');

      const one = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
      const two = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
      expect(one.ok && two.ok).toBe(true);
      if (!one.ok || !two.ok) return;
      // Первый по кругу — тот, кого отдавали дольше всех.
      expect(one.offer.account?.id).toBe(stale);
      // Второй запрос — СЛЕДУЮЩИЙ по кругу, а не тот же самый: метка
      // «когда последний раз отдавали» сдвинулась ⇒ круг пошёл дальше.
      expect(two.offer.account?.id).toBe(fresh);
    });

    it('тот же аккаунт в одном окне отдаётся снова — круга не останавливает окно', async () => {
      const only = await makeAccount('Единственный', 'only@example.test', null, null);
      await makeTokenPair(only);

      const one = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
      const two = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
      expect(one.ok && two.ok).toBe(true);
      if (!one.ok || !two.ok) return;
      expect(one.offer.account?.id).toBe(only);
      // С 17.12.2026 выдача идёт по кругу, без проверок: единственный аккаунт
      // отдаётся снова (заказ владельца: «карман просто по кругу отдает аккаунты
      // без проверки»).
      expect(two.offer.account?.id).toBe(only);
      expect(two.offer.reason).toBeNull();
    });

    it('access отданного аккаунта отдаётся снова — свежая пара не нужна', async () => {
      const only = await makeAccount('Единственный', 'again@example.test', null, null);
      await makeTokenPair(only);

      const first = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.offer.account?.id).toBe(only);

      // Второй запрос — тот же аккаунт и тот же access: проверяет потребитель
      // (17.12.2026 — без проверок на стороне Кармана).
      const second = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(second.offer.account?.id).toBe(only);
      expect(second.offer.access_token).toBe('ACCESS-1');
    });
  });

  it('read-only токен не получает аккаунт', async () => {
    const [room] = await refs.current!
      .insert(secretsProject)
      .values({ userId: OWNER_ID, name: 'RO', slug: 'ro-room' })
      .returning({ id: secretsProject.id });
    const roToken = 'skm_test_readonly_token_0123456789abcd';
    await refs.current!.insert(secretsToken).values({
      projectId: room!.id,
      name: 'ro',
      tokenPrefix: roToken.slice(0, 12),
      tokenHash: hashToken(roToken),
      canWrite: false,
    });
    const result = await issueAccount(roToken, '127.0.0.1', {}, NOW);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.status).toBe(403);
  });

  /**
   * Статистика — по проекту, ДЛЯ КОГО потребитель взял аккаунт (заказ владельца
   * 18.11: «от комнаты brain приходит информация, какому проекту запрашивается
   * аккаунт? Если присылает — и аккаунт тому проекту в статистику клади»).
   *
   * Заголовок `X-MiniMax-Project` присылает brain (17.11: 79 выдач в «MatricaRMZ»),
   * а в журнале всё лежало под комнатой-владельцем («brain») — по проектам не было
   * видно, куда ушло. Теперь журнальный проект — запрошенный.
   */
  it('аккаунт уходит в статистику запрошенного проекта, а не комнаты', async () => {
    const accountId = await makeAccount('Под проект', 'proj@example.test', null, null);
    await makeCheckIn(accountId, '2026-11-12', 2);
    await makeTokenPair(accountId);

    const result = await issueAccount(ROOM_TOKEN, '127.0.0.1', { project: 'MatricaRMZ' }, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const rows = await refs.current!
      .select({ projectId: accountsUsage.projectId })
      .from(accountsUsage)
      .where(and(eq(accountsUsage.accountId, accountId), eq(accountsUsage.usedOn, TODAY)));
    expect(rows.length).toBe(1);
    const [project] = await refs.current!
      .select({ name: accountsProject.name })
      .from(accountsProject)
      .where(eq(accountsProject.id, rows[0]!.projectId!));
    expect(project?.name).toBe('MatricaRMZ');
  });

  it('без заголовка журнал остаётся за комнатой-владельцем', async () => {
    const accountId = await makeAccount('Без проекта', 'noproj@example.test', null, null);
    await makeCheckIn(accountId, '2026-11-12', 2);
    await makeTokenPair(accountId);

    const result = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const rows = await refs.current!
      .select({ projectId: accountsUsage.projectId })
      .from(accountsUsage)
      .where(and(eq(accountsUsage.accountId, accountId), eq(accountsUsage.usedOn, TODAY)));
    expect(rows.length).toBe(1);
    const [project] = await refs.current!
      .select({ name: accountsProject.name })
      .from(accountsProject)
      .where(eq(accountsProject.id, rows[0]!.projectId!));
    expect(project?.name).toBe('SARAFAN');
  });

  it('exclude — проект может пропустить неподошедший аккаунт', async () => {
    const first = await makeAccount('Первый', 'first@example.test', null, null);
    const second = await makeAccount('Второй', 'second@example.test', null, null);
    await makeCheckIn(first, '2026-11-12', 2);
    await makeCheckIn(second, '2026-11-12', 2);
    await makeTokenPair(first);
    await makeTokenPair(second);

    const result = await issueAccount(ROOM_TOKEN, '127.0.0.1', { excludeIds: [first] }, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.offer.account?.id).toBe(second);
  });

  it('emails — проект получает только аккаунты из своего списка почт', async () => {
    const mine = await makeAccount('Мой', 'mine@example.test', null, null);
    const alien = await makeAccount('Чужой', 'alien@example.test', null, null);
    await makeCheckIn(mine, '2026-11-12', 2);
    await makeCheckIn(alien, '2026-11-12', 2);
    await makeTokenPair(mine);
    await makeTokenPair(alien);

    const result = await issueAccount(ROOM_TOKEN, '127.0.0.1', { emails: ['mine@example.test'] }, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.offer.account?.id).toBe(mine);
  });

  it('access едет вместе с аккаунтом — без refresh, и отдаётся снова', async () => {
    const accountId = await makeAccount('С токеном', 'withtoken@example.test', null, null);
    await makeCheckIn(accountId, '2026-11-12', 2);
    await makeTokenPair(accountId);

    const first = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.offer.access_token).toBe('ACCESS-1');
    expect(first.offer.expires_at_ms).toBeGreaterThan(NOW.getTime());
    // Мандат владельца 14.11: пара целиком не отдаётся — только один токен.
    expect(first.offer).not.toHaveProperty('refresh_token');
    expect((first.offer as { refresh_token?: string }).refresh_token).toBeUndefined();

    // Access отдаётся и второй раз (17.12.2026: проверок на стороне Кармана нет,
    // проверяет потребитель).
    const second = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.offer.access_token).toBe('ACCESS-1');
  });

  it('выдача САМА пишет активацию — проект ничего отправлять не должен', async () => {
    // Мандат владельца 14.11: «Сарафан не должен сам записывать активацию нам в
    // карман… ты сам его гасишь, и сам их ротируешь, и в статистику добавляешь».
    const accountId = await makeAccount('Выдаваемый', 'issued@example.test', null, null);
    await makeCheckIn(accountId, '2026-11-12', 2);
    await makeTokenPair(accountId);

    const result = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Журнал: строка дня записана, проект = комната, метка — расход по запросу.
    const [row] = await refs.current!
      .select()
      .from(accountsUsage)
      .where(and(eq(accountsUsage.accountId, accountId), eq(accountsUsage.usedOn, TODAY)));
    expect(row).toBeDefined();
    expect(row!.source).toBe('api');
    expect(row!.tokens).toBe(400);
    const [project] = await refs.current!
      .select()
      .from(accountsProject)
      .where(eq(accountsProject.id, row!.projectId!));
    expect(project!.name).toBe('SARAFAN');

    // Аккаунт погас (used_on = сегодня) и в счётчике свободных его больше нет.
    const [account] = await refs.current!
      .select()
      .from(accountsAccount)
      .where(eq(accountsAccount.id, accountId));
    expect(account!.usedOn).toBe(TODAY);
    expect(result.offer.free).toBe(0);
  });

  it('аккаунт, отмеченный сегодня ВЛАДЕЛЬЦЕМ, отдаётся — его запись не переписывается', async () => {
    // С 17.12.2026 выдача идёт по кругу, без проверок: отметка владельца больше
    // не отсекает аккаунт (заказ владельца). Запись владельца при этом не
    // переписывается: его 400 очков остаются его.
    const accountId = await makeAccount(
      'Отмеченный владельцем',
      'own@example.test',
      TODAY,
      NOW,
    );
    await makeTokenPair(accountId);
    const [ownerProject] = await refs.current!
      .insert(accountsProject)
      .values({ userId: OWNER_ID, name: 'Матрица РМЗ' })
      .returning({ id: accountsProject.id });
    await refs.current!.insert(accountsUsage).values({
      userId: OWNER_ID,
      accountId,
      projectId: ownerProject!.id,
      usedOn: TODAY,
      tokens: 1000,
      activationIndex: 4,
      source: 'owner',
      // Активация была сегодня (в текущих сутках) — аккаунт убран из счётчика до
      // следующего забора (заказ владельца 19.11, ночь).
      createdAt: NOW.toISOString(),
    });

    const result = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Отдан — по кругу, без проверок.
    expect(result.offer.account?.id).toBe(accountId);

    // Запись владельца не переписана: проект, очки и метка те же.
    const [row] = await refs.current!
      .select()
      .from(accountsUsage)
      .where(and(eq(accountsUsage.accountId, accountId), eq(accountsUsage.usedOn, TODAY)));
    expect(row!.projectId).toBe(ownerProject!.id);
    expect(row!.tokens).toBe(1000);
    expect(row!.source).toBe('owner');
  });

  it('один пул, одна очередь: вторая комната берёт следующий аккаунт', async () => {
    // Заказ владельца 20.11: класс больше не выбирается по потребителю (ни
    // «Сарафану 400 первыми», ни «программированию 1000»). Один пул, одна очередь.
    // А класса в ответе нет: клетку мы больше не забираем (15.12.2026).
    const thousand = await makeAccount('Тысячник', 'thousand@example.test', null, null);
    await makeCheckIn(thousand, '2026-11-10', 1);
    await makeCheckIn(thousand, '2026-11-11', 2);
    await makeCheckIn(thousand, '2026-11-12', 3);
    await makeTokenPair(thousand, 'ACCESS-T');
    const four = await makeAccount('Четырёхсотый', 'four@example.test', null, null);
    await makeCheckIn(four, '2026-11-12', 1);
    await makeTokenPair(four, 'ACCESS-F');

    // Комната Сарафана (setka) — первый по кругу.
    const sarafan = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
    expect(sarafan.ok).toBe(true);
    if (!sarafan.ok) return;
    expect(sarafan.offer.account?.id).toBe(thousand);
    expect(sarafan.offer.tier).toBe('unverified');

    // Панель программирования (brain) — тот же пул, следующий по кругу.
    await makeRoom('brain', 'brain', OTHER_ROOM_TOKEN);
    const forPanel = await issueAccount(OTHER_ROOM_TOKEN, '127.0.0.1', {}, NOW);
    expect(forPanel.ok).toBe(true);
    if (!forPanel.ok) return;
    expect(forPanel.offer.account?.id).toBe(four);
  });

  it('пара наружу не отдаётся НИКОГДА: цепочка токенов наша', async () => {
    const accountId = await makeAccount('С парой', 'pair@example.test', null, null);
    await makeCheckIn(accountId, '2026-11-12', 2);
    await makeTokenPair(accountId);

    const result = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.offer.access_token).toBe('ACCESS-1');
    // Refresh в ответе нет: мандат владельца — «отдавай ему только по одному токену».
    expect('refresh_token' in result.offer).toBe(false);
  });

  it('без добытой пары токенов аккаунт всё равно отдаётся — без access', async () => {
    // С 17.12.2026 выдача по кругу, без проверок: аккаунт без пары отдаётся,
    // просто без access (потребитель узнаёт у себя и попросит следующий).
    const accountId = await makeAccount('Без токена', 'notoken@example.test', null, null);
    const result = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.offer.account?.id).toBe(accountId);
    expect(result.offer.access_token).toBeUndefined();
    expect(result.offer.reason).toBeNull();
  });

  it('истёкший access в раздачу идёт — как есть, refresh не тратится', async () => {
    // С 17.12.2026 выдача без проверок: истёкший access отдаём (потребитель сам
    // увидит 401 и попросит следующий). Refresh не обменяли — цепочка наша.
    const accountId = await makeAccount('С истёкшим access', 'deadpair@example.test', null, null);
    await makeCheckIn(accountId, '2026-11-12', 2);
    await makeTokenPair(accountId, 'ACCESS-OLD', 'REFRESH-1');
    const expiredAt = new Date(NOW.getTime() - 3_600_000).toISOString();
    await refs.current!
      .update(accountToken)
      .set({ expiresAt: expiredAt });

    const result = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.offer.account?.id).toBe(accountId);
    expect(result.offer.access_token).toBe('ACCESS-OLD');
    // Срок — честный: потребитель видит, что токен мёртв.
    expect(result.offer.expires_at_ms).toBe(new Date(expiredAt).getTime());
    // К вендору не ходили: refresh не обменяли (никто не «оживил» цепочку).
    expect(oauth.refreshAccessToken).not.toHaveBeenCalled();
  });

  it('в ответе — срок жизни токена: потребитель видит, до какого момента он жив', async () => {
    const accountId = await makeAccount('Живой access', 'livepair@example.test', null, null);
    await makeTokenPair(accountId, 'ACCESS-1');
    const result = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.offer.account?.token_expires_at).toBe(
      new Date(NOW.getTime() + 43_200_000).toISOString(),
    );
    expect(result.offer.expires_at_ms).toBe(NOW.getTime() + 43_200_000);
  });

  it('оборванная цепочка — аккаунт отдаётся (access как есть), refresh не тратится', async () => {
    const accountId = await makeAccount('С оборванной цепочкой', 'broken@example.test', null, null);
    await makeCheckIn(accountId, '2026-11-12', 2);
    await makeTokenPair(accountId, 'ACCESS-OLD', 'REFRESH-1');
    await refs.current!
      .update(accountToken)
      .set({ expiresAt: new Date(NOW.getTime() - 3_600_000).toISOString() });
    oauth.refreshAccessToken.mockResolvedValue({ ok: false, error: 'invalid_grant' });

    const result = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Отдаём (круг, без проверок) — с тем access, что есть.
    expect(result.offer.account?.id).toBe(accountId);
    expect(result.offer.access_token).toBe('ACCESS-OLD');
    // Refresh не тратится (15.12.2026): оборванная цепочка — это «нужен вход по
    // паролю», а не «оживим цепочку».
    expect(oauth.refreshAccessToken).not.toHaveBeenCalled();
  });

  /**
   * Честная причина отказа — «всё отсечено фильтрами» (17.12.2026).
   *
   * Раньше отказ выглядел как `vendor_unavailable` (вендор не ответил на забор
   * клетки) или `no_handable_accounts` («аккаунтов нет»), хотя пул был полон.
   * Теперь вендор в пути выдачи не участвует, проверок нет, и причина одна:
   * отсечено всё (фильтры `exclude`/`emails`).
   */
  it('причина отказа — «всё отсечено фильтрами», а не «вендор недоступен»', async () => {
    const accountId = await makeAccount('Целый аккаунт', 'alive@example.test', null, null);
    await makeTokenPair(accountId, 'ACCESS-ALIVE');
    // Вендор лежит — на выдачу он не влияет (забора клетки в выдаче нет).
    claim.claimDailyBonus.mockResolvedValue({
      ok: false,
      error: 'vendor_unavailable',
      message: 'HTTP 500',
      status: 500,
      vendorCode: 1406011050,
    });

    const first = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.offer.account?.id).toBe(accountId);
    expect(claim.claimDailyBonus).not.toHaveBeenCalled();

    // Второй вызов в том же окне — тот же аккаунт: кругу окно не помеха.
    const second = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.offer.account?.id).toBe(accountId);

    // Фильтр потребителя отсёк всё — честная причина.
    const filtered = await issueAccount(ROOM_TOKEN, '127.0.0.1', { excludeIds: [accountId] }, NOW);
    expect(filtered.ok).toBe(true);
    if (!filtered.ok) return;
    expect(filtered.offer.account).toBeNull();
    expect(filtered.offer.reason).toBe('no_handable_accounts');
    expect(filtered.offer.why).toContain('отсечены фильтрами');
    // Причины «вендор недоступен» в ответе нет — и в аудите тоже.
    const audit = await refs.current!
      .select({ action: secretsAudit.action, detail: secretsAudit.detail })
      .from(secretsAudit);
    expect(audit.some((row) => row.action === 'minimax_vendor_unavailable')).toBe(false);
    const noAccounts = audit.find((row) => row.action === 'minimax_no_accounts');
    expect(noAccounts).toBeDefined();
    expect(noAccounts!.detail).toContain('no_handable_accounts');
  });

  /**
   * Клетку забрал потребитель (claim_result = 2) — та проверка ушла в прошлое:
   * забора клетки в выдаче больше нет (15.12.2026).
   */

  it('клетку забрал потребитель: на выдачу это не влияет', async () => {
    // Проверки клетки в выдаче больше нет (15.12.2026): клетку вендора мы не
    // забираем, и чужая клетка аккаунт из пула не выбивает.
    const accountId = await makeAccount('Чужая клетка', 'theirs@example.test', null, null);
    await makeTokenPair(accountId, 'ACCESS-THEIRS');
    claim.claimDailyBonus.mockResolvedValue({
      ok: true,
      data: {
        claim_result: 2,
        claim_id: 'claim-theirs',
        day_no: 2,
        points: 400,
        expire_at_ms: NOW.getTime() + 30 * 24 * 3_600_000,
        panel: { days: [{ day_no: 2, status: 3, points: 400, is_today: true }] },
      },
    });

    const result = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.offer.account?.id).toBe(accountId);
    expect(claim.claimDailyBonus).not.toHaveBeenCalled();
  });

  /**
   * Остаток с панели и освобождение сорванных сессий — из выдачи ушли (15.12.2026):
   * предварительной проверки больше нет, и фоном мы вендор больше не обходим.
   */

  /**
   * Освобождение сорванных сессий из выдачи ушло (15.12.2026): выданный в окне
   * аккаунт доступен на следующем окне, а фоном мы вендор больше не обходим.
   */

  /**
   * Контракт для лайт-клиента: «освободи аккаунт» по требованию потребителя.
   *
   * Клиент знает, что его сессия сорвалась (или профиль не работает), — и говорит
   * об этом КАРМАНУ. Судья — панель: очки целы ⇒ аккаунт в оборот; очки кончились ⇒
   * из оборота до следующего гранта; панель не ответила ⇒ «не знаем» (и НЕ «занят»).
   */
  it('потребитель просит освободить аккаунт: очки целы ⇒ аккаунт в оборот', async () => {
    const busy = await makeAccount(
      'Сорванная сессия',
      'busy@example.test',
      '2026-11-13',
      new Date(NOW.getTime() - 30 * 60_000),
    );
    await makeTokenPair(busy, 'ACCESS-BUSY');
    const [project] = await refs.current!
      .insert(accountsProject)
      .values({ userId: OWNER_ID, name: 'SARAFAN' })
      .returning({ id: accountsProject.id });
    await refs.current!.insert(accountsDailyBonus).values({
      userId: OWNER_ID,
      accountId: busy,
      usedOn: '2026-11-13',
      dayNo: 2,
      points: 400,
      remaining: 400,
      status: 3,
      claimResult: 1,
      claimId: 'claim-1',
      expireAt: new Date(NOW.getTime() + 30 * 86_400_000).toISOString(),
      claimedAt: new Date(NOW.getTime() - 30 * 60_000).toISOString(),
      checkedAt: new Date(NOW.getTime() - 30 * 60_000).toISOString(),
      handedAt: new Date(NOW.getTime() - 30 * 60_000).toISOString(),
      handedToProjectId: project!.id,
      handedPoints: 400,
    });
    balance.readBalance.mockResolvedValue({
      ok: true,
      balance: {
        state: 'has',
        remaining: 400,
        grants: 3,
        expires_at_ms: NOW.getTime() + 30 * 86_400_000,
        total_granted: 1200,
        total_consumed: 800,
      },
    });

    const result = await releaseAccountForConsumer(
      ROOM_TOKEN,
      '127.0.0.1',
      { accountId: busy },
      NOW,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.release.state, `причина: ${result.release.reason}`).toBe('released');
    expect(result.release.released).toBe(true);
    expect(result.release.remaining).toBe(400);
    // Аккаунт вернулся в оборот — клиент может взять следующий (и не крутить этот же).
    expect(result.release.take_next).toBe(false);
  });

  it('потребитель просит освободить аккаунт: очки кончились ⇒ «spent», бери следующий', async () => {
    const busy = await makeAccount(
      'Исчерпанный',
      'empty@example.test',
      '2026-11-13',
      new Date(NOW.getTime() - 30 * 60_000),
    );
    await makeTokenPair(busy, 'ACCESS-EMPTY');
    const [project] = await refs.current!
      .insert(accountsProject)
      .values({ userId: OWNER_ID, name: 'SARAFAN' })
      .returning({ id: accountsProject.id });
    await refs.current!.insert(accountsDailyBonus).values({
      userId: OWNER_ID,
      accountId: busy,
      usedOn: '2026-11-13',
      dayNo: 2,
      points: 400,
      remaining: 400,
      status: 3,
      claimResult: 1,
      claimId: 'claim-1',
      expireAt: new Date(NOW.getTime() + 30 * 86_400_000).toISOString(),
      claimedAt: new Date(NOW.getTime() - 30 * 60_000).toISOString(),
      checkedAt: new Date(NOW.getTime() - 30 * 60_000).toISOString(),
      handedAt: new Date(NOW.getTime() - 30 * 60_000).toISOString(),
      handedToProjectId: project!.id,
      handedPoints: 400,
    });
    balance.readBalance.mockResolvedValue({
      ok: true,
      balance: {
        state: 'empty',
        remaining: 0,
        grants: 3,
        expires_at_ms: NOW.getTime() + 30 * 86_400_000,
        total_granted: 1200,
        total_consumed: 1200,
      },
    });

    const result = await releaseAccountForConsumer(
      ROOM_TOKEN,
      '127.0.0.1',
      { accountId: busy },
      NOW,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.release.state, `причина: ${result.release.reason}`).toBe('spent');
    expect(result.release.released).toBe(false);
    expect(result.release.take_next).toBe(true);
  });

  it('панель не ответила — «не знаем», а НЕ «аккаунт занят»', async () => {
    const busy = await makeAccount(
      'Непонятный',
      'unknown@example.test',
      '2026-11-13',
      new Date(NOW.getTime() - 30 * 60_000),
    );
    await makeTokenPair(busy, 'ACCESS-UNKNOWN');
    balance.readBalance.mockResolvedValue({
      ok: false,
      error: 'network_error',
      message: 'сеть не дошла до вендора',
    });

    const result = await releaseAccountForConsumer(
      ROOM_TOKEN,
      '127.0.0.1',
      { accountId: busy },
      NOW,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.release.state).toBe('unknown');
    expect(result.release.released).toBe(false);
    // Клиент не должен считать аккаунт занятым из-за недоступности панели.
    expect(result.release.take_next).toBe(true);
  });
});


describe('пул MiniMax: наблюдение потребителя', () => {
  it('факт очков ложится в журнал, расхождение с предсказанием возвращается', async () => {
    // Заказ владельца 14.11: потребитель присылает, сколько очков было на токене, —
    // чтобы мы подтвердили предсказание или подкорректировали свои числа.
    const accountId = await makeAccount('Наблюдаемый', 'obs@example.test', null, null);
    await makeCheckIn(accountId, '2026-11-12', 2); // серия 1 → клетка 2 → 400 очков
    await makeTokenPair(accountId);
    const issued = await issueAccount(ROOM_TOKEN, '127.0.0.1', {}, NOW);
    expect(issued.ok).toBe(true);

    const result = await recordObservation(
      ROOM_TOKEN,
      '127.0.0.1',
      { accountId, points: 1000 },
      NOW,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Факт — истина; предсказание и расхождение видны.
    expect(result.record.points).toBe(1000);
    expect(result.record.points_expected).toBe(400);
    expect(result.record.points_mismatch).toBe(true);
    expect(result.record.source).toBe('client_points');

    // В журнале теперь факт. Проект и метка — наши, наблюдение их не переписало.
    const [row] = await refs.current!
      .select()
      .from(accountsUsage)
      .where(and(eq(accountsUsage.accountId, accountId), eq(accountsUsage.usedOn, TODAY)));
    expect(row!.tokens).toBe(1000);
    expect(row!.source).toBe('api');
    const [project] = await refs.current!
      .select()
      .from(accountsProject)
      .where(eq(accountsProject.id, row!.projectId!));
    expect(project!.name).toBe('SARAFAN');
  });

  it('по аккаунту, который мы сегодня не выдавали, — 404', async () => {
    const accountId = await makeAccount('Невыданный', 'unissued@example.test', null, null);
    const result = await recordObservation(
      ROOM_TOKEN,
      '127.0.0.1',
      { accountId, points: 400 },
      NOW,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.status).toBe(404);
  });

  it('без account_id и email — 400', async () => {
    const result = await recordObservation(ROOM_TOKEN, '127.0.0.1', {}, NOW);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.status).toBe(400);
  });
});
