import 'server-only';
import { and, asc, desc, eq } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import {
  accountsAccount,
  accountsProject,
  accountsUsage,
  authUser,
  secretsProject,
} from '@/lib/db/schema';
import type { SessionUser } from '@/lib/auth/rbac';
import { ciEq } from '@/lib/db/case-insensitive';
import { resolveApiToken } from '@/lib/services/secrets/token';
import { logAudit } from '@/lib/services/secrets/internal';
import { activateAccount, listAccounts } from '@/lib/services/accounts';
import {
  ensureLiveAccessToken,
  markAccessHandedOver,
  renewAccountToken,
  tokenBackedAccountIds,
  type AccessHandover,
} from '@/lib/services/account-tokens';
import { moscowToday } from '@/lib/accounts/rotation';
import {
  claimForIssue,
  markBonusHanded,
  markBonusRemaining,
  type ClaimForIssueResult,
} from '@/lib/services/minimax-daily-bonus';
import { readBalance } from '@/lib/minimax/balance';
import { releaseCandidates, releaseUnspentAccount, releaseUnspentCandidates } from '@/lib/services/minimax-release';
import { markCellSpent } from '@/lib/services/accounting';
import { timezoneForRoom } from '@/lib/services/minimax-daily';
import { pointsForIndex, weeklyQuota } from '@/lib/accounts/weekly';
import {
  buildOffer,
  pickPoolAccount,
  resolveActivation,
  tierOfPoints,
  type ClaimFact,
  type PoolFilters,
  type PoolOffer,
} from '@/lib/accounts/pool';

/**
 * Машинный доступ к пулу MiniMax (заказ владельца 13.11).
 *
 * ## Что это
 *
 * Сарафан (и любой другой проект с токеном комнаты) приходит по HTTP за аккаунтом:
 *
 * - `GET /api/minimax/accounts/available` → **один** аккаунт — первый в общей
 *   карусели, — с почтой, клеткой и очками (пароля в ответе нет);
 * - `POST /api/minimax/activations` → запись факта: аккаунт активирован, вот столько
 *   очков, вот какая клетка была на панели;
 * - `POST /api/minimax/renew` → **продление цепочки**: тот же аккаунт, свежий access
 *   (D-219, мандат владельца 17.11).
 *
 * ## Очки — по забору, в момент выдачи (заказ владельца 20.11)
 *
 * Одна карусель без разделения на 400/1000; очки при выборе не проверяются. Перед
 * выдачей мы зовём вендора (`signin/claim`) и решаем по ответу: клетку забрали мы и её
 * не отдавали раньше → отдаём; клетку забрали до нас → очки потрачены, аккаунт уходит
 * в конец очереди, берём следующий. Поэтому потребителю обещается факт (клетка и
 * номинал из ответа вендора), а не прогноз по модели.
 *
 * Учёт при этом НЕ переписывается: подбор — `lib/accounts/rotation.ts`, клетка и очки —
 * `lib/accounts/weekly.ts`, запись — тот же `activateAccount`, что и кнопка владельца.
 * Разница одна: пишущий теперь не только человек, но и проект.
 *
 * ## Правило одной правды (правило владельца, мандат brain 13.11)
 *
 * «Аккаунт, активированный в одном проекте, не должен предлагаться в те же сутки
 * другому». Значит запись активации привязана к проекту: повтор от ТОГО ЖЕ проекта —
 * обновление строки, повтор от ДРУГОГО — **409**. Гонка двух проектов за один аккаунт
 * не может дать две правды: вторая получает отказ и берёт другой аккаунт.
 *
 * ## Кто может звать
 *
 * Токен комнаты **с правом записи** (`can_write`): выдача аккаунта отдаёт учётные данные
 * и пишет в журнал — это операция класса записи. Read-only токен → 403. Каждая выдача и
 * каждая запись попадают в аудит комнаты (`secrets_audit`), без пароля.
 *
 * ## Пул и его владелец
 *
 * Пул принадлежит владельцу комнаты (`secrets_project.user_id`): комната — его, значит
 * и аккаунты — его. Проект получает аккаунт из пула своего владельца, а не чужого.
 */

export type PoolCallError = {
  status: 400 | 401 | 403 | 404 | 409 | 500;
  error: string;
};

/** Кто зовёт: комната, её владелец и «проект» для журнала активаций. */
export type PoolCaller = {
  roomId: number;
  roomSlug: string;
  roomName: string;
  /** Владелец комнаты — владелец пула аккаунтов. */
  owner: SessionUser;
  /** Проект в журнале активаций (`accounts_project`), кому уходят очки. */
  projectId: number;
  projectName: string;
  tokenId: number;
  actor: string;
};

/** Сессия владельца по его id: поля нужны только для `ownership` (это `user.id`). */
function ownerSession(owner: {
  id: number;
  username: string;
  email: string;
  firstName: string;
  lastName: string;
  isSuperuser: boolean;
}): SessionUser {
  return {
    id: owner.id,
    username: owner.username,
    email: owner.email,
    firstName: owner.firstName,
    lastName: owner.lastName,
    isSuperuser: owner.isSuperuser,
  };
}

/**
 * Проект журнала для комнаты.
 *
 * Имена проектов у владельца свои («Сабантуй», «Матрица РМЗ»), а имя комнаты —
 * каноническое имя проекта из реестра Мозга («SARAFAN», «GONBA»). Сопоставляем по
 * имени без учёта регистра; если такого проекта ещё нет — заводим: иначе очки Сарафана
 * лягут «в никуда» и владелец не увидит, куда ушла активация.
 *
 * ## Что было сломано (промт КАРМАНА #1197)
 *
 * «Найти → завести» было двумя запросами без блокировки, а уникального
 * ограничения на `accounts_project (user_id, name)` в базе нет (в схеме — только
 * внешний ключ на владельца). Два параллельных запроса (потребитель обычно шлёт
 * «дай аккаунт» и «запиши активацию» разом) оба видели «проекта нет» и заводили
 * ПО ДВА проекта с одинаковым именем:
 *
 * - очки потребителя делились между двумя строками — в статистике владельца
 *   каждый проект показывал половину;
 * - выбор проекта при чтении шёл через `limit(1)` без порядка, то есть при двух
 *   одноимённых строках он был ПРОИЗВОЛЬНЫМ: очки могли уехать в любую из них;
 * - а «проект почему-то не завелся» превращался в фиктивный `id: 0` — очки
 *   писались в проект, которого нет, и владелец их не видел нигде.
 *
 * Теперь: строка владельца блокируется на время поиска и заведения
 * (`FOR UPDATE`), существующий проект выбирается ДЕТЕРМИНИРОВАННО (по id), а
 * «завести не удалось» — ошибка, а не выдуманный id.
 */
async function ensureJournalProject(ownerId: number, name: string): Promise<{ id: number; name: string }> {
  return db.transaction(async (tx) => {
    // Замок на строке владельца: два параллельных запроса одного владельца
    // выстраиваются в очередь, и второй увидит проект, заведённый первым.
    // Замок именно на владельца, а не на «проект по имени»: строки проекта
    // ещё нет, и замочить её нечем — а пустая строка не блокирует ничего.
    await tx
      .select({ id: authUser.id })
      .from(authUser)
      .where(eq(authUser.id, ownerId))
      .for('update');
    const [existing] = await tx
      .select({ id: accountsProject.id, name: accountsProject.name })
      .from(accountsProject)
      .where(and(eq(accountsProject.userId, ownerId), ciEq(accountsProject.name, name)))
      // Порядок обязателен: при одноимённых строках (их могли завести и руками,
      // и гонкой) выбор без порядка ПРОИЗВОЛЕН — и очки уезжали то в один
      // проект, то в другой.
      .orderBy(asc(accountsProject.id))
      .limit(1);
    if (existing) return existing;
    const [created] = await tx
      .insert(accountsProject)
      .values({ userId: ownerId, name })
      .returning({ id: accountsProject.id, name: accountsProject.name });
    if (!created) {
      // Фиктивный `id: 0` раньше уводил очки в несуществующий проект молча.
      throw new Error(`Журнальный проект «${name}» не заведён`);
    }
    return created;
  });
}

/**
 * Кто зовёт машинный контур пула: токен комнаты → владелец пула.
 *
 * Правило ОДНО место: и выдача (`resolveCaller`), и приём аккаунтов
 * (`lib/services/minimax-intake.ts`) спрашивают владельца ЗДЕСЬ. Две копии
 * правила «чей пул» разъедутся молча: приём упёрся бы в чужой пул, а выдача —
 * отдала бы чужой аккаунт.
 */
export async function resolvePoolOwner(
  rawToken: string,
  ip: string | null,
): Promise<
  | {
      ok: true;
      owner: SessionUser;
      roomId: number;
      roomSlug: string;
      roomName: string;
      tokenId: number;
      actor: string;
    }
  | { ok: false; error: PoolCallError }
> {
  const resolved = await resolveApiToken(rawToken);
  if (!resolved.ok) {
    await logAudit(resolved.projectId, resolved.tokenId, 'minimax_denied', resolved.reason, ip);
    return { ok: false, error: { status: 401, error: 'Недействительный токен' } };
  }
  const tok = resolved.token;
  if (!tok.canWrite) {
    await logAudit(tok.projectId, tok.id, 'minimax_denied', 'токен только для чтения', ip, resolved.actor);
    return { ok: false, error: { status: 403, error: 'Нужен токен комнаты с правом записи' } };
  }

  const [room] = await db
    .select({
      id: secretsProject.id,
      slug: secretsProject.slug,
      name: secretsProject.name,
      userId: secretsProject.userId,
    })
    .from(secretsProject)
    .where(eq(secretsProject.id, tok.projectId))
    .limit(1);
  if (!room) return { ok: false, error: { status: 401, error: 'Недействительный токен' } };

  const [ownerRow] = await db
    .select({
      id: authUser.id,
      username: authUser.username,
      email: authUser.email,
      firstName: authUser.firstName,
      lastName: authUser.lastName,
      isSuperuser: authUser.isSuperuser,
    })
    .from(authUser)
    .where(eq(authUser.id, room.userId))
    .limit(1);
  if (!ownerRow) return { ok: false, error: { status: 401, error: 'У комнаты нет владельца' } };

  return {
    ok: true,
    owner: ownerSession(ownerRow),
    roomId: room.id,
    roomSlug: room.slug,
    roomName: room.name,
    tokenId: tok.id,
    actor: resolved.actor,
  };
}

/** Разбор токена комнаты: кто зовёт, чей пул, кому в журнал. */
async function resolveCaller(
  rawToken: string,
  ip: string | null,
): Promise<{ ok: true; caller: PoolCaller } | { ok: false; error: PoolCallError }> {
  const resolved = await resolvePoolOwner(rawToken, ip);
  if (!resolved.ok) return resolved;

  const project = await ensureJournalProject(resolved.owner.id, resolved.roomName);

  return {
    ok: true,
    caller: {
      roomId: resolved.roomId,
      roomSlug: resolved.roomSlug,
      roomName: resolved.roomName,
      owner: resolved.owner,
      projectId: project.id,
      projectName: project.name,
      tokenId: resolved.tokenId,
      actor: resolved.actor,
    },
  };
}

/**
 * Наблюдение потребителя: сколько очков было на выданном токене.
 *
 * Заказ владельца (14.11, 01:10 МСК): «принимай от панели программирования и от сарафана
 * ответки о том сколько они очков на токене только что полученном активировали чекнули,
 * ну чтобы ты подтверждал свою статистику предсказание по очкам или подкорректировал ее
 * если у тебя неправильно предсказано было по токену».
 *
 * Что это НЕ: потребитель не пишет в наш учёт. Активацию, окно и статистику ведём мы —
 * он присылает только **факт**, который видел на панели MiniMax: сколько очков было на
 * токене (и, если знает, номер клетки). Факт ложится в журнал как истина, расхождение с
 * нашим предсказанием возвращается ему флагом (это второй источник по вопросу о клетке
 * после пропущенного дня).
 *
 * Цепочка токенов при этом неприкосновенна: refresh не принимается и не отдаётся.
 */
export async function recordObservation(
  rawToken: string,
  ip: string | null,
  input: {
    accountId?: number | null;
    email?: string | null;
    points?: number | null;
    activationIndex?: number | null;
  },
  now: Date = new Date(),
): Promise<{ ok: true; record: ObservationRecord } | { ok: false; error: PoolCallError }> {
  const callerResult = await resolveCaller(rawToken, ip);
  if (!callerResult.ok) return callerResult;
  const caller = callerResult.caller;
  const today = moscowToday(now);

  if ((input.accountId === undefined || input.accountId === null) && !input.email) {
    return {
      ok: false,
      error: { status: 400, error: 'Нужен account_id или email аккаунта' },
    };
  }

  // Аккаунт по id ИЛИ по почте: проект не обязан знать наши внутренние id.
  //
  // Что было сломано (промт КАРМАНА #1197): «id не нашёлся → берём по почте»
  // означало, что запрос про ОДИН аккаунт мог обслужить ДРУГОЙ: факт вендора
  // (очки и клетка) писался в строку журнала чужого аккаунта, а `lastTokens`
  // чужого аккаунта затирался. Идентификатор, если прислан, — истина: не
  // нашёлся → 404, а не подмена на «похожий по почте».
  const [account] = input.accountId
    ? await db
        .select({ id: accountsAccount.id })
        .from(accountsAccount)
        .where(
          and(
            eq(accountsAccount.id, input.accountId),
            eq(accountsAccount.userId, caller.owner.id),
          ),
        )
        .limit(1)
    : input.email
      ? await db
          .select({ id: accountsAccount.id })
          .from(accountsAccount)
          .where(
            and(
              ciEq(accountsAccount.email, input.email),
              eq(accountsAccount.userId, caller.owner.id),
            ),
          )
          .limit(1)
      : [];
  if (!account) {
    await logAudit(
      caller.roomId,
      caller.tokenId,
      'minimax_denied',
      `аккаунт ${input.accountId ?? input.email ?? '?'} в пуле не найден`,
      ip,
      caller.actor,
    );
    return { ok: false, error: { status: 404, error: 'Аккаунт не найден в пуле' } };
  }
  const accountId = account.id;

  // Строку дня записывали МЫ при выдаче. Если её нет — мы этот аккаунт сегодня проекту
  // не выдавали, и наблюдать тут нечего.
  //
  // Журнал — события (миграция 0036): за день у аккаунта может быть несколько
  // выдач, поэтому берём ПОСЛЕДНЮЮ строку дня — ту, чья это выдача.
  const [row] = await db
    .select({
      id: accountsUsage.id,
      tokens: accountsUsage.tokens,
      activationIndex: accountsUsage.activationIndex,
    })
    .from(accountsUsage)
    .where(
      and(
        eq(accountsUsage.accountId, accountId),
        eq(accountsUsage.usedOn, today),
        eq(accountsUsage.userId, caller.owner.id),
      ),
    )
    .orderBy(desc(accountsUsage.createdAt), desc(accountsUsage.id))
    .limit(1);
  if (!row) {
    return {
      ok: false,
      error: { status: 404, error: 'Активация за сегодня не найдена — мы его не выдавали' },
    };
  }

  // Наше предсказание ДО наблюдения: по нему видно, разошёлся ли факт с моделью.
  const checkIns = await db
    .select({ usedOn: accountsUsage.usedOn, activationIndex: accountsUsage.activationIndex })
    .from(accountsUsage)
    .where(
      and(
        eq(accountsUsage.accountId, accountId),
        eq(accountsUsage.userId, caller.owner.id),
      ),
    );
  const quota = weeklyQuota(
    checkIns.map((r) => ({ date: r.usedOn, index: r.activationIndex })),
    today,
  );
  const expectedIndex = quota.nextIndex ?? null;
  const expectedPoints = expectedIndex !== null ? pointsForIndex(expectedIndex) : null;
  const clientPoints = input.points ?? null;
  const clientIndex = input.activationIndex ?? null;
  // Прислал ли потребитель ФАКТ (очки или номер клетки с панели MiniMax).
  //
  // **Пустое наблюдение не имеет права затирать факт вендора.** Потребитель
  // (матрица РМЗ) шлёт только `account_id`: очков у него нет — в её коде прямо
  // сказано «очки и клетку мы не отправляем: это факт панели MiniMax, которого у
  // нас нет, — Карман посчитает их сам (source: computed)». Раньше мы и писали
  // «посчитает сам» — то есть СВОЮ МОДЕЛЬ, и клетка вендора (например 7 = 1000
  // очков) затиралась модельной (2 = 400 очков).
  //
  // Живой ущерб на проде 01.12: 29.11 леджер показывал 20 400 очков за сутки, а
  // журнал — 1 400 (20 строк из 21 затирались). Это и есть «расход падает».
  const hasClientFact = clientPoints !== null || clientIndex !== null;
  const resolution = resolveActivation(
    { points: clientPoints, activationIndex: clientIndex },
    quota,
    { points: expectedPoints, index: expectedIndex },
  );

  if (hasClientFact) {
    // Факт потребителя — истина: правим свои числа (очки и клетку). Проект,
    // метка и окно — наши.
    await db
      .update(accountsUsage)
      .set({ tokens: resolution.points, activationIndex: resolution.index })
      .where(eq(accountsUsage.id, row.id));
    await db
      .update(accountsAccount)
      .set({ lastTokens: resolution.points })
      .where(eq(accountsAccount.id, accountId));
  }

  const cellMismatch =
    expectedIndex !== null &&
    resolution.index !== null &&
    expectedIndex !== resolution.index;
  const pointsMismatch =
    expectedPoints !== null && expectedPoints !== resolution.points;

  await logAudit(
    caller.roomId,
    caller.tokenId,
    'minimax_observed',
    `наблюдение по аккаунту #${accountId}: очки ${resolution.points}, клетка ${
      resolution.index ?? '-'
    }${cellMismatch || pointsMismatch ? ' — расходится с предсказанием' : ''}${
      hasClientFact ? '' : ' — без очков от потребителя'
    }`,
    ip,
    caller.actor,
  );

  // **ФАКТИЧЕСКИЙ РАСХОД.** Потребитель взял аккаунт и поработал на нём — значит
  // очки его клетки сгорели. До 01.12 (промт КАРМАНА #458) это НИГДЕ не писалось,
  // и «сколько аккаунтов тратится в день» было не ответом, а пересказом выдачи.
  //
  // Что именно сгорело — номинал клетки (400 или 1000): клетка вендора
  // одноразовая, второй порции по ней не будет. Сколько очков потребитель
  // ИМЕННО израсходовал — узнать нельзя: вендор остаток не отдаёт. Это
  // зафиксированный пробел (см. `docs/notes/458-accounting-audit.md`).
  await markCellSpent({ accountId, by: 'consumer', at: now });

  return {
    ok: true,
    record: {
      account_id: accountId,
      used_on: today,
      activation_index: resolution.index,
      points: resolution.points,
      points_expected: expectedPoints,
      cell_expected: expectedIndex,
      cell_mismatch: cellMismatch,
      points_mismatch: pointsMismatch,
      mismatch: cellMismatch || pointsMismatch,
      source: resolution.source,
      project: caller.projectName,
    },
  };
}

/** Что прислал потребитель и что из этого вышло. */
export type ObservationRecord = {
  account_id: number;
  used_on: string;
  activation_index: number | null;
  points: number;
  points_expected: number | null;
  cell_expected: number | null;
  cell_mismatch: boolean;
  points_mismatch: boolean;
  mismatch: boolean;
  source: 'client_index' | 'client_points' | 'computed';
  project: string;
};

/**
 * Забор бонуса с повторами — только на сбой ВЕНДОРА.
 *
 * Живой случай 11.12.2026, 04:53–06:35 МСК: вендор отдавал HTTP 500 на
 * `signin/claim` примерно в 92% запросов (код вендора 1406011050). Прокси и сеть
 * были целы, 12 запросов подряд дали 11×500 и 1×200 — то есть это была поломка
 * вендора, а не наша.
 *
 * Одна попытка на кандидата давала провал выдачи: (0,92)^25 ≈ 12,6%. Три попытки на
 * кандидата — ≈ 0,2%. Поэтому повторяем, но ТОЛЬКО сбой вендора (5xx или сеть):
 * отказ по токену повтором не лечится, и ждать тут нечего.
 */
const CLAIM_ATTEMPTS = 3;
const CLAIM_RETRY_DELAYS_MS = [250, 750];

/**
 * Пауза между кандидатами в выдаче (мс).
 *
 * Решение владельца 15.12.2026: «не перебирать аккаунты подряд, держать паузу между
 * попытками (с backoff)». Вендор режет серию заборов лимитом по сети
 * (`HTTP 429`, код 1400011431), и перебор без паузы сам себя в этот лимит загоняет.
 */
const CLAIM_CANDIDATE_PAUSE_MS = 1500;

/** Пауза (мс) — обёртка, чтобы её можно было подменить в тестах. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Хвост причины: HTTP-статус и код вендора — чтобы в аудите было видно, ЧТО сломалось. */
function vendorDetail(claim: {
  status?: number;
  vendorCode?: number;
}): string {
  if (!claim.status && !claim.vendorCode) return '';
  const parts: string[] = [];
  if (claim.status) parts.push(`HTTP ${claim.status}`);
  if (claim.vendorCode) parts.push(`код ${claim.vendorCode}`);
  return ` (${parts.join(' / ')})`;
}

async function claimForIssueWithRetry(
  params: {
    userId: number;
    accountId: number;
    access: string;
    timezoneId: string;
    date: string;
    now?: Date;
  },
): Promise<ClaimForIssueResult> {
  let last: ClaimForIssueResult = {
    ok: false,
    error: 'http_error',
    message: 'забор не выполнялся',
  };
  for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
    const result = await claimForIssue(params);
    if (result.ok) return result;
    last = result;
    if (result.error !== 'vendor_unavailable') return result;
    const delay = CLAIM_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) break;
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
  return last;
}

/**
 * «Дай аккаунт» — один лучший по нашим правилам, с подсказкой по очкам.
 *
 * **Пароля в ответе нет.** Сарафан (13.11, линия «Телефона»): «мы берём аккаунт по
 * ПОЧТЕ… программного логина по паролю у MiniMax нет (grant_type=password → 400),
 * поэтому пароль из ответа нам не нужен, учётные данные не храним и в лог не берём».
 * Значит отдавать пароль — значит выносить секрет из vault в чужое окружение без
 * причины. Не выносим.
 *
 * **Фильтры запроса** (то, о чём просили: «нужен способ его пропустить»):
 * - `excludeIds` — id аккаунтов, которые проекту не подходят (он их уже пробовал);
 * - `emails` — почты, которые у проекта есть: отдаём только такие аккаунты.
 *
 * Ответ без аккаунта — честная пустота (`reason: no_free_accounts`), а не 404 и не 500:
 * «сегодня аккаунтов нет» и «сервис сломался» — разные вещи, и проект должен различать
 * их (иначе общий предохранитель у соседей выключает контур из-за одного аккаунта).
 */
export async function issueAccount(
  rawToken: string,
  ip: string | null,
  filters: PoolFilters = {},
  now: Date = new Date(),
): Promise<{ ok: true; offer: PoolOffer } | { ok: false; error: PoolCallError }> {
  const callerResult = await resolveCaller(rawToken, ip);
  if (!callerResult.ok) return callerResult;
  const caller = callerResult.caller;

  const accounts = await listAccounts(caller.owner, now, { timezoneId: timezoneForRoom(caller.roomSlug) });
  // Проект, ДЛЯ КОГО потребитель берёт аккаунт (заголовок X-MiniMax-Project: «на что
  // ушли очки»). Без него вся статистика лежит под комнатой-владельцем: 17.11 из 169
  // выдач ушли в «MatricaRMZ», а в журнале значились под «brain» — и по проектам не
  // было видно, куда ушло. Держателем аккаунта при этом остаётся комната
  // (`accounts_account.used_project_id`) — по нему проверяется «продлить может только
  // та комната, которой мы этот аккаунт выдали» (один аккаунт — один потребитель).
  const targetProject = filters.project
    ? await ensureJournalProject(caller.owner.id, filters.project)
    : { id: caller.projectId, name: caller.projectName };
  // Отдаём только аккаунты, у которых пара токенов ЕСТЬ: протухший access мы
  // оживим по refresh при выдаче (refresh остаётся у нас), а аккаунт без пары
  // проекту бесполезен — вход в MiniMax делает владелец.
  const tokenBacked = await tokenBackedAccountIds();
  const today = moscowToday(now);
  // Пояс потребителя: его «сегодня» и наше «сегодня» — разные дни в ночном
  // окне между 00:00 и 03:00 МСК, поэтому забор бонуса берём для ЕГО пояса.
  const consumerTimezone = timezoneForRoom(caller.roomSlug);

  // Кандидатов перебираем: аккаунт может оказаться непригодным (цепочка токенов
  // оборвана) или у его клетки окажется НЕ наша клетка (очки уже потрачены) —
  // тогда берём следующего, а не отдаём потребителю пустоту.
  //
  // СКОЛЬКО КАНДИДАТОВ (живая находка 18.11, 21:00 МСК): пять было мало. Пул
  // показывал 101 свободный аккаунт, а потребитель получал «no_free_accounts»:
  // первые пять кандидатов оказывались невыдаваемыми (access уже отдан, цепочка
  // не оживает), и цикл сдавался, не дойдя до живых. Теперь перебираем 25 — и
  // говорим ЧЕСТНО, почему не выдали (счётчики причин — в аудите).
  const excluded = new Set(filters.excludeIds ?? []);
  const pick = () =>
    pickPoolAccount(accounts, now, {
      ...filters,
      excludeIds: [...excluded],
      tokenReadyIds: tokenBacked,
    });
  let picked = pick();
  // ⚠️ ПУЛ ИСЧЕРПАН, а аккаунты не потрачены (живой случай 11.12.2026): вендор
  // лежал (HTTP 500 на `signin/claim`), потребитель брал аккаунт и сразу бросал
  // его — сессия рвалась. КАРМАН помечал аккаунт занятым при ВЫДАЧЕ и не снимал
  // метку: за одну ночь пул из 181 аккаунта ушёл в «занятые» на сутки, и взять
  // было нечего (180 выдач, 180 занятых, `spent_at` — ноль у всех).
  //
  // Здесь мы возвращаем в оборот аккаунт, чьи очки ЦЕлы (судь — панель,
  // `credit/details`): очки не тронули ⇒ сессия сорвалась ⇒ аккаунт свободен.
  // Если панель не ответила — «не знаем», и ничего не трогаем.
  if (!picked.account) {
    const candidates = await releaseCandidates(caller.owner.id, { now, limit: 5 });
    const outcomes = await releaseUnspentCandidates(candidates, { now, limit: 5 });
    const freed = outcomes.filter((item) => item.released);
    if (freed.length > 0) {
      // ⚠️ Строки пула в памяти — снимок на момент входа в выдачу. Освобождение
      // изменило БД, значит и снимок надо привести в соответствие, иначе `pick()`
      // снова отсечёт тот же аккаунт («занятым» по старому снимку).
      const freedIds = new Set(freed.map((item) => item.accountId));
      const stamp = now.toISOString();
      for (const row of accounts) {
        if (freedIds.has(row.id)) row.releasedAt = stamp;
      }
      await logAudit(
        caller.roomId,
        caller.tokenId,
        'minimax_account_released',
        `освобождено аккаунтов: ${freed.length} (${freed
          .map((item) => `#${item.accountId} ${item.why}`)
          .join('; ')})`,
        ip,
        caller.actor,
      );
      picked = pick();
    }
  }
  let handover: AccessHandover | null = null;
  let fact: ClaimFact | null = null;
  const skipped: { id: number; why: string }[] = [];
  // Счётчики причин — в аудит: по ним видно, ЧЕЙ сбой стоит за отказом. Раньше
  // писались только первые пять пропущенных кандидатов, и вклад вендора (903 из 954
  // пропусков — «вендор не ответил на забор») в цифрах не был виден.
  const reasonCounts = new Map<string, number>();
  const countReason = (why: string) => reasonCounts.set(why, (reasonCounts.get(why) ?? 0) + 1);
  // Сбой ВЕНДОРА (5xx) или СЕТИ — не свойство аккаунта: кандидата не исключаем,
  // в «умершие» он не попадает, а выдача получает отдельную причину.
  let vendorFailure: {
    kind: 'vendor' | 'network';
    status?: number;
    vendorCode?: number;
    message?: string;
  } | null = null;
  for (let attempt = 0; attempt < 25 && picked.account; attempt += 1) {
    const candidate = picked.account;
    // 1) Токен: протухший access оживляем по refresh; оборванная цепочка — кандидат
    //    негоден, идём к следующему.
    const token = await ensureLiveAccessToken(candidate.id, now);
    if (!token) {
      skipped.push({ id: candidate.id, why: 'цепочка токенов не оживает' });
      countReason('цепочка токенов не оживает');
      excluded.add(candidate.id);
      picked = pick();
      continue;
    }
    // 2) ЗАБОР БОНУСА В МОМЕНТ ВЫДАЧИ (заказ владельца 20.11).
    //      Проверять очки по модели или по панели бессмысленно: панель остатка не
    //      отдаёт, а модель клетки с вендором разошлась (274 строки леджера из 416
    //      на 20.11). Единственный честный признак — ответ вендора на забор:
    //      - `claim_result = 1` — клетку забрали МЫ, очки свежие и наши, отдаём;
    //      - `claim_result = 2` — клетку забрали раньше. Чья она — смотрим по
    //        леджеру (идентификатор забора один на вендорские сутки): наша и не
    //        отданная — очки наши, отдаём; чужая или уже отданная — очки потрачены,
    //        аккаунт уходит в конец очереди, берём следующий.
    const claim = await claimForIssueWithRetry({
      userId: caller.owner.id,
      accountId: candidate.id,
      access: token.access_token,
      timezoneId: consumerTimezone,
      date: today,
      now,
    });
    if (!claim.ok) {
      // ⚠️ ЛИМИТ ВЕНДОРА ПО СЕТИ (`HTTP 429`, код 1400011431 — «Too many free
      // accounts are active from your current network»). Живой случай 15.12.2026:
      // пул из 179 аккаунтов, 25 кандидатов подряд — 25 ответов 429 и ноль очков.
      // Обход прекращаем: каждый следующий запрос — ещё один 429, а лимит сети не
      // спадает мгновенно. Кандидата НЕ исключаем (он не «мёртвый»), потребитель
      // получает отдельную причину «вендор режет по сети» — это НЕ «аккаунтов нет».
      if (claim.error === 'rate_limited') {
        vendorFailure = {
          kind: 'vendor',
          status: claim.status,
          vendorCode: claim.vendorCode,
          message: claim.message,
        };
        const why = `вендор режет заборы по сети${vendorDetail(claim)}`;
        countReason(why);
        skipped.push({ id: candidate.id, why });
        break;
      }
      // ⚠️ СБОЙ ВЕНДОРА — НЕ свойство аккаунта (живой случай 11.12.2026: вендор
      // отдавал HTTP 500 на `signin/claim` примерно в 92% запросов, код 1406011050).
      // Кандидата НЕ исключаем: он остаётся в пуле и «мёртвым» не считается.
      // И обход прекращаем: пока вендор лежит, остальные попытки тоже упадут, а пул
      // мы только зря выжигаем. Потребитель получает отдельную причину
      // «вендор недоступен» — это НЕ «аккаунтов нет».
      if (claim.error === 'vendor_unavailable' || claim.error === 'network_error') {
        // Сбой ВЕНДОРА (5xx) и сетевой сбой — РАЗНЫЕ классы (решение владельца
        // 11.12.2026): сеть — наша, вендор тут ни при чём. Общего у них одно:
        // кандидата из оборота НЕ выбиваем, обе причины — «не знаем», а не
        // «очки кончились».
        const isNetwork = claim.error === 'network_error';
        vendorFailure = {
          kind: isNetwork ? 'network' : 'vendor',
          status: claim.status,
          vendorCode: claim.vendorCode,
          message: claim.message,
        };
        const why = isNetwork
          ? 'сеть не дошла до вендора'
          : 'вендор не ответил на забор';
        countReason(`${why}${vendorDetail(claim)}`);
        skipped.push({ id: candidate.id, why });
        break;
      }
      // Отказ не вендора (например, access недействителен) — свойство аккаунта:
      // идём к следующему кандидату.
      const why =
        claim.error === 'invalid_token'
          ? `access недействителен${vendorDetail(claim)}`
          : `забор не удался${vendorDetail(claim)}`;
      skipped.push({ id: candidate.id, why });
      countReason(why);
      excluded.add(candidate.id);
      picked = pick();
      continue;
    }
    if (!claim.claim.ours) {
      // Клетку забрал потребитель (claim_result = 2). Очки этой клетки потрачены, но
      // аккаунт НЕ мёртвый: он уходит в конец очереди (bonusOurs = false в порядке
      // карусели) и завтра снова получит грант.
      skipped.push({ id: candidate.id, why: 'клетку забрал потребитель — очки потрачены' });
      countReason('клетку забрал потребитель — очки потрачены');
      excluded.add(candidate.id);
      picked = pick();
      // Пауза между кандидатами: серия заборов подряд — ровно то, что вендор режет
      // лимитом по сети (решение владельца 15.12.2026).
      await sleep(CLAIM_CANDIDATE_PAUSE_MS);
      continue;
    }
    if (claim.claim.handed) {
      skipped.push({ id: candidate.id, why: 'эту клетку уже отдавали — очки могли потратить' });
      countReason('эту клетку уже отдавали — очки могли потратить');
      excluded.add(candidate.id);
      picked = pick();
      continue;
    }
    // 2a) ОСТАТОК ОЧКОВ С ПАНЕЛИ (`credit/details`) — единственный источник правды
    //     о том, сколько очков на аккаунте ещё можно потратить. Номинал клетки
    //     (400/1000) — это сколько даёт клетка, а не остаток (решение владельца
    //     11.12.2026). Панель не ответила ⇒ остаток НЕИЗВЕСТЕН («не знаем»): это
    //     не повод отказывать в выдаче и не повод считать аккаунт мёртвым.
    const balance = await readBalance(token.access_token);
    if (balance.ok) {
      // Остаток — в леджер: по нему «смена аккаунта» и решает, жив ли аккаунт.
      await markBonusRemaining(candidate.id, today, balance.balance.remaining, now);
      if (balance.balance.state === 'empty') {
        // Панель ответила: очек нет. Отдавать такой аккаунт нельзя — потребитель
        // сразу упрётся в «insufficient balance». Он НЕ мёртвый: завтра придёт грант.
        skipped.push({ id: candidate.id, why: 'панель: остаток 0 — очек нет' });
        countReason('панель: остаток 0 — очек нет');
        excluded.add(candidate.id);
        picked = pick();
        continue;
      }
    }
    // 3) Захват аккаунта: если его только что забрал другой проект — тоже идём к
    //    следующему (гонка закрыта на уровне БД, `onlyIfFree`).
    //
    //    Номер клетки в журнал пишем ИЗ ЗАБОРА (клетка вендора — истина): наша
    //    модель по датам с вендором расходилась (живая сверка 16.11 — 42 из 112),
    //    а журнал должен хранить правду.
    const claimed = await activateAccount(
      caller.owner,
      {
        id: candidate.id,
        projectId: targetProject.id,
        source: 'api',
        ...(claim.claim.dayNo > 0 ? { activationIndex: claim.claim.dayNo } : {}),
      },
      now,
      { onlyIfFree: true },
    );
    if (!claimed) {
      skipped.push({ id: candidate.id, why: 'только что забрал другой проект' });
      countReason('только что забрал другой проект');
      excluded.add(candidate.id);
      picked = pick();
      continue;
    }
    handover = token;
    fact = {
      index: claim.claim.dayNo > 0 ? claim.claim.dayNo : null,
      points: claim.claim.points,
      result: claim.claim.claimResult,
      claimId: claim.claim.claimId,
    };
    picked = { ...picked, tier: tierOfPoints(claim.claim.points) };
    break;
  }

  if (!picked.account || !handover) {
    // ПРИЧИНА ЧЕСТНАЯ (живая находка 18.11, 21:00 МСК): раньше отказ всегда
    // выглядел как «свободных аккаунтов нет», даже когда пул был полон, а
    // невыдаваемыми оказывались первые кандидаты. Потребитель видел
    // «no_free_accounts» и думал, что пул пуст. Теперь различаем: пул пуст —
    // `no_free_accounts`; пул полон, но выдавать некому — `no_handable_accounts`.
    //
    // И третья причина — `vendor_unavailable`: вендор не ответил (живой случай
    // 11.12.2026: HTTP 500 на `signin/claim` в 92% запросов). Пул полон, аккаунты
    // целы, сломалась чужая сторона — это НЕ «аккаунтов нет».
    //
    // И четвёртая — `network_unavailable`: сеть не дошла до вендора (решение
    // владельца 11.12.2026: запросы только напрямую, без прокси и VPN ⇒ сетевой
    // сбой — наш, и вендор тут ни при чём). Кандидат остаётся в обороте.
    const reason: PoolOffer['reason'] = vendorFailure
      ? vendorFailure.kind === 'network'
        ? 'network_unavailable'
        : 'vendor_unavailable'
      : skipped.length > 0
        ? 'no_handable_accounts'
        : (picked.reason ?? 'no_free_accounts');
    const whyList = skipped
      .slice(0, 5)
      .map((s) => `#${s.id} ${s.why}`)
      .join(', ');
    // Счётчики причин — по видам: сразу видно, чья это поломка.
    const counts = [...reasonCounts.entries()]
      .map(([why, count]) => `${why} — ${count}`)
      .join(', ');
    const isNetworkFailure = vendorFailure?.kind === 'network';
    const vendorText = vendorFailure
      ? `; ${isNetworkFailure ? 'сеть не дошла до вендора' : 'вендор недоступен'}${
          vendorFailure.status ? ` (HTTP ${vendorFailure.status}` : ' ('
        }${vendorFailure.vendorCode ? ` / код ${vendorFailure.vendorCode}` : ''}${
          vendorFailure.message ? `: ${vendorFailure.message}` : ''
        })`
      : '';
    await logAudit(
      caller.roomId,
      caller.tokenId,
      vendorFailure
        ? isNetworkFailure
          ? 'minimax_network_unavailable'
          : 'minimax_vendor_unavailable'
        : 'minimax_no_accounts',
      `${vendorFailure ? (isNetworkFailure ? 'сеть не дошла — аккаунты не выданы' : 'вендор недоступен — аккаунты не выданы') : 'свободных аккаунтов нет'} (свободно ${picked.free}, скоро освободятся ${picked.soon}${
        filters.excludeIds?.length ? `, исключено ${filters.excludeIds.length}` : ''
      }${counts ? `; причины: ${counts}` : ''}${whyList ? `; пропущено кандидатов: ${whyList}` : ''}${vendorText})`,
      ip,
      caller.actor,
    );
    return {
      ok: true,
      offer: buildOffer(
        { ...picked, account: null, tier: null, reason },
        {
          project: caller.projectName,
          today,
          now,
          why: vendorFailure
            ? `${
                isNetworkFailure
                  ? 'сеть не дошла до вендора'
                  : 'вендор MiniMax не ответил на забор'
              }${
                vendorFailure.status ? ` (HTTP ${vendorFailure.status}` : ''
              }${vendorFailure.vendorCode ? `, код ${vendorFailure.vendorCode}` : ''}${
                vendorFailure.message ? `: ${vendorFailure.message}` : ''
              } — аккаунты в пуле целы, повторим позже`
            : null,
        },
      ),
    };
  }

  const account = picked.account;
  const offer = buildOffer(picked, {
    project: caller.projectName,
    today,
    fact,
    now,
  });
  // Аккаунт только что погас — в счётчике свободных он больше не числится.
  offer.free = Math.max(0, offer.free - 1);

  // Токен агента — отдаём ТОЛЬКО access (мандат владельца 14.11: «отдавай ему
  // только по одному токену»). Refresh остаётся у нас: он одноразовый, и второй
  // раз отдать его проект не должен. Цепочка токенов — наша, её продлением
  // занимаемся мы, а не потребитель.
  await markAccessHandedOver(account.id, now);
  offer.access_token = handover.access_token;
  offer.expires_at_ms = handover.expires_at_ms;

  // Леджер бонусов: кому и сколько очков отдали (заказ владельца 18.11 — «раздавать
  // эти аккаунты по запросам, зная, по сколько очков отдаётся»). Строка — по
  // забору (`claim_id`), а не по дате: вендорские сутки и наши московские — разные
  // календари, и в ночном окне отметка уехала бы не к той клетке.
  await markBonusHanded(
    account.id,
    today,
    targetProject.id,
    offer.account?.points_next ?? null,
    now,
    fact?.claimId ?? null,
  );

  // В аудит — без токена: что за аккаунт, кому, с каким фактом по очкам.
  //
  // Факт, а не прогноз: клетка и номинал — из ответа вендора на забор, который мы
  // сделали в момент выдачи (заказ владельца 20.11).
  await logAudit(
    caller.roomId,
    caller.tokenId,
    'minimax_account_issued',
    `выдан аккаунт #${account.id} «${account.title}»: класс ${picked.tier ?? '-'}, клетка ${
      offer.account?.activation_index ?? '-'
    }, очки ${offer.account?.points_next ?? '-'} (забор при выдаче, claim ${
      fact?.result ?? '-'
    }), access отдан${filters.area ? `, область ${filters.area}` : ''}${
      filters.project ? `, проект ${filters.project}` : ''
    }, жизнь access ${Math.round((handover.expires_at_ms - now.getTime()) / 60000)} мин`,
    ip,
    caller.actor,
  );

  return { ok: true, offer };
}

/**
 * Что сделано с аккаунтом по запросу потребителя — контракт для лайт-клиента.
 *
 * - `released` — сессия была отменена, очки целы ⇒ аккаунт **вернулся в оборот**;
 * - `spent` — очки кончились ⇒ аккаунт из оборота до следующего гранта (забор 05:00 МСК);
 * - `busy` — сессия живая (недавно отдали) ⇒ ничего не изменилось;
 * - `unknown` — панель не ответила ⇒ **«не знаем»**: ничего не изменилось, и это НЕ
 *   «аккаунт занят»;
 * - `not_found` — такого аккаунта в пуле комнаты нет.
 */
export type ConsumerRelease = {
  state: 'released' | 'spent' | 'busy' | 'unknown' | 'not_found';
  /** Аккаунт вернулся в оборот (`state === 'released'`). */
  released: boolean;
  /** Остаток, который увидела панель; null — не знаем. */
  remaining: number | null;
  /** Человеческое объяснение. */
  reason: string;
  /** Потребителю пора брать другой аккаунт. */
  take_next: boolean;
};

/**
 * Освободить аккаунт по требованию потребителя (сорвалась сессия или профиль не
 * работает) — контракт для лайт-клиента.
 *
 * ## Зачем
 *
 * КАРМАН помечает аккаунт занятым при выдаче, и до правки PR #519 метку было
 * некому снять: аккаунт висел сутки. Клиент, у которого сессия сорвалась, знает
 * об этом лучше сервера — и говорит: «этот аккаунт мне больше не нужен».
 *
 * ## Что проверяется
 *
 * Судья — панель (`credit/details`):
 * - остаток ≥ номинала клетки ⇒ очки целы ⇒ выдачу отменяем, аккаунт в оборот;
 * - остаток 0 ⇒ очки потрачены ⇒ аккаунт из оборота до следующего гранта;
 * - остаток неизвестен ⇒ ничего не трогаем («не знаем» ⇒ не «занят»).
 *
 * ⚠️ Пауза (`RELEASE_GRACE_MINUTES`) здесь НЕ применяется: клиент — источник
 * истины о своей сессии (фоновый сторож её не знает, поэтому у него пауза есть).
 * Защита от гонки с живой сессией — проверка остатка по панели.
 */
export async function releaseAccountForConsumer(
  rawToken: string,
  ip: string | null,
  input: { accountId?: number | null; email?: string | null },
  now: Date = new Date(),
): Promise<{ ok: true; release: ConsumerRelease } | { ok: false; error: PoolCallError }> {
  const callerResult = await resolveCaller(rawToken, ip);
  if (!callerResult.ok) return callerResult;
  const caller = callerResult.caller;

  if ((input.accountId === undefined || input.accountId === null) && !input.email) {
    return {
      ok: false,
      error: { status: 400, error: 'Нужен account_id или email аккаунта' },
    };
  }

  const [account] = input.accountId
    ? await db
        .select({ id: accountsAccount.id })
        .from(accountsAccount)
        .where(
          and(
            eq(accountsAccount.id, input.accountId),
            eq(accountsAccount.userId, caller.owner.id),
          ),
        )
        .limit(1)
    : input.email
      ? await db
          .select({ id: accountsAccount.id })
          .from(accountsAccount)
          .where(
            and(
              ciEq(accountsAccount.email, input.email),
              eq(accountsAccount.userId, caller.owner.id),
            ),
          )
          .limit(1)
      : [];
  if (!account) {
    return {
      ok: true,
      release: {
        state: 'not_found',
        released: false,
        remaining: null,
        reason: 'аккаунт в пуле комнаты не найден',
        take_next: true,
      },
    };
  }

  // Паузы нет: клиент знает, что его сессия кончилась. Проверка остатка — да.
  const outcome = await releaseUnspentAccount(account.id, { now, graceMinutes: 0 });
  const state: ConsumerRelease['state'] =
    outcome.kind === 'unspent'
      ? 'released'
      : outcome.kind === 'spent'
        ? 'spent'
        : 'unknown';
  const release: ConsumerRelease = {
    state,
    released: state === 'released',
    remaining: outcome.remaining,
    reason: outcome.why,
    take_next: state !== 'released',
  };

  await logAudit(
    caller.roomId,
    caller.tokenId,
    'minimax_account_released',
    `аккаунт #${account.id} по запросу потребителя: ${state} (${outcome.why}${
      outcome.remaining === null ? '' : `, остаток ${outcome.remaining}`
    })`,
    ip,
    caller.actor,
  );
  return { ok: true, release };
}

/** Что отдаём при продлении цепочки. */
export type RenewResult = {
  account_id: number;
  email: string;
  /** Только access: refresh остаётся у нас (мандат владельца 14.11, D-219). */
  access_token: string;
  expires_at_ms: number;
  /** true — цепочку продлили новой парой; false — access ещё жил, отдали тот же. */
  renewed: boolean;
};

/**
 * «Продли то, что уже наше» (D-219, мандат владельца 17.11).
 *
 * Мозг: «продлевайте цепочку у себя и отдавайте нам свежий вход того же аккаунта —
 * пара нам не уходит, граница D-219 цела». То есть потребитель возвращается за
 * **тем же** аккаунтом, у которого истёк access, а получает **новый** access.
 *
 * Что здесь важно:
 *
 * - **тот же аккаунт и тот же потребитель.** Аккаунт закреплён за комнатой, которой
 *   мы его выдали (`accounts_account.used_project_id`); чужая комната продлить его
 *   не может — иначе «продление» стало бы вторым путём раздать чужой аккаунт
 *   ([G627]: один аккаунт — один потребитель);
 * - **пара наружу не уходит.** Наружу — только access; refresh остаётся у нас, и
 *   продлеваем цепочку мы (`renewAccountToken`);
 * - **активация не трогается.** Клетка и номинал в докладе активации не меняются:
 *   продление — это про токен, а не про учёт;
 * - **аккаунт — по нашему id, не по почте** (уточнение владельца 17.11): почта это
 *   способ авторизации на сайте MiniMax (вход по коду с почты), а не способ опознать
 *   аккаунт; id потребитель знает — мы отдаём его в ответе выдачи.
 */
export async function renewAccountAccess(
  rawToken: string,
  ip: string | null,
  input: {
    accountId?: number | null;
  },
  now: Date = new Date(),
): Promise<{ ok: true; renewal: RenewResult } | { ok: false; error: PoolCallError }> {
  const callerResult = await resolveCaller(rawToken, ip);
  if (!callerResult.ok) return callerResult;
  const caller = callerResult.caller;

  if (input.accountId === undefined || input.accountId === null) {
    return {
      ok: false,
      error: { status: 400, error: 'Нужен account_id аккаунта' },
    };
  }

  // Аккаунт — ТОЛЬКО по нашему внутреннему id: по почте аккаунт не ищем (почта —
  // это способ авторизации на сайте MiniMax, а не способ опознать аккаунт), а id
  // потребителю отдаём мы сами — в ответе `GET /api/minimax/accounts/available`.
  const [account] = await db
    .select({
      id: accountsAccount.id,
      email: accountsAccount.email,
      usedProjectId: accountsAccount.usedProjectId,
    })
    .from(accountsAccount)
    .where(
      and(
        eq(accountsAccount.id, input.accountId),
        eq(accountsAccount.userId, caller.owner.id),
      ),
    )
    .limit(1);
  if (!account) {
    await logAudit(
      caller.roomId,
      caller.tokenId,
      'minimax_denied',
      `аккаунт ${input.accountId} в пуле не найден`,
      ip,
      caller.actor,
    );
    return { ok: false, error: { status: 404, error: 'Аккаунт не найден в пуле' } };
  }

  // Один аккаунт — один потребитель: продлить может только та комната, которой мы
  // этот аккаунт выдали. Если аккаунт выдавали не этой комнате — отказ.
  if (account.usedProjectId !== caller.projectId) {
    await logAudit(
      caller.roomId,
      caller.tokenId,
      'minimax_denied',
      `продление аккаунта #${account.id} отклонено: аккаунт за другой комнатой`,
      ip,
      caller.actor,
    );
    return {
      ok: false,
      error: {
        status: 409,
        error:
          account.usedProjectId === null
            ? 'Этот аккаунт мы вашей комнате не выдавали — продлевать нечего'
            : 'Этот аккаунт выдан другой комнате — продлить его нельзя',
      },
    };
  }

  const handover = await renewAccountToken(account.id, now);
  if (!handover) {
    await logAudit(
      caller.roomId,
      caller.tokenId,
      'minimax_denied',
      `продление аккаунта #${account.id} невозможно: цепочка токенов оборвана`,
      ip,
      caller.actor,
    );
    return {
      ok: false,
      error: {
        status: 409,
        error: 'Цепочка токенов аккаунта оборвана — нужен новый вход владельца',
      },
    };
  }

  await logAudit(
    caller.roomId,
    caller.tokenId,
    'minimax_account_renewed',
    `продлён аккаунт #${account.id} «${account.email}»: ${
      handover.renewed ? 'цепочка продлена новой парой' : 'access ещё жил, отдан тот же'
    }, access до ${new Date(handover.expires_at_ms).toISOString()}${
      handover.renewed
        ? ` (до продления оставалось ${Math.round(handover.previous_left_ms / 60000)} мин)`
        : ''
    }`,
    ip,
    caller.actor,
  );

  return {
    ok: true,
    renewal: {
      account_id: account.id,
      email: account.email,
      access_token: handover.access_token,
      expires_at_ms: handover.expires_at_ms,
      renewed: handover.renewed,
    },
  };
}
