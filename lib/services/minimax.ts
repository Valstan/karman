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
  liveAccessForIssue,
  markAccessHandedOver,
  renewAccountToken,
  tokenBackedAccountIds,
  type AccessHandover,
} from '@/lib/services/account-tokens';
import { issueWindowKey } from '@/lib/accounts/issue-window';
import { releaseUnspentAccount } from '@/lib/services/minimax-release';
import { markCellSpent } from '@/lib/services/accounting';
import { timezoneForRoom } from '@/lib/services/minimax-daily';
import { pointsForIndex, weeklyQuota } from '@/lib/accounts/weekly';
import {
  buildOffer,
  pickPoolAccount,
  resolveActivation,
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
  // «Сегодня» — окно суток 05:00 → 05:00 МСК: строка журнала, к которой
  // относится наблюдение, заведена при выдаче аккаунта.
  const today = issueWindowKey(now);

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

  // Строку окна записываем МЫ при выдаче. Ищем по ключу ОКНА (05:00 → 05:00 МСК) —
  // он и есть «день выдачи» (решение владельца 15.12.2026).
  //
  // Журнал — события (миграция 0036): за окно у аккаунта может быть несколько
  // выдач, поэтому берём ПОСЛЕДНЮЮ строку окна — ту, чья это выдача.
  //
  // ⚠️ ФОЛБЭК: если в текущем окне строки нет (потребитель отчитывается позже,
  // или выдача была в прошлом окне, а сессия живёт), берём ПОСЛЕДНЮЮ строку
  // аккаунта вообще: наблюдение относится к той выдаче, которую мы ему дали.
  const [rowInWindow] = await db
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
  const [rowLatest] = rowInWindow
    ? []
    : await db
        .select({
          id: accountsUsage.id,
          tokens: accountsUsage.tokens,
          activationIndex: accountsUsage.activationIndex,
        })
        .from(accountsUsage)
        .where(
          and(
            eq(accountsUsage.accountId, accountId),
            eq(accountsUsage.userId, caller.owner.id),
          ),
        )
        .orderBy(desc(accountsUsage.createdAt), desc(accountsUsage.id))
        .limit(1);
  const row = rowInWindow ?? rowLatest;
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
 * «Дай аккаунт» — следующий по кругу, БЕЗ предварительной проверки.
 *
 * ## Правило выдачи (решение владельца 15.12.2026, 14:54)
 *
 * 1. **Никакой предварительной проверки и никакого забора клетки.** КАРМАН отдаёт
 *    следующий аккаунт, который в текущем окне суток (05:00 → 05:00 МСК) ещё не
 *    отдавался, и СРАЗУ помечает его использованным в этом окне.
 * 2. **Работоспособность проверяет потребитель — у себя, в своей сети.** Не
 *    работает — просто просит следующий: следующий запрос = следующий аккаунт.
 * 3. **В одном окне один аккаунт не выдаётся дважды** (метка окна в
 *    `accounts_account.used_on`), а на следующем окне он снова доступен.
 *
 * ## Почему так
 *
 * Раньше выдача упиралась в забор суточной клетки у вендора (`signin/claim`):
 * вендор режет такие заборы лимитом по сети (`HTTP 429`, код 1400011431 — «Too
 * many free accounts are active from your current network») и отдаёт 5xx (код
 * 1406010471). Живой случай 15.12.2026: пул из 179 аккаунтов, 25 кандидатов
 * подряд — 25 ответов 429 и ноль очков, а потребитель получал
 * `vendor_unavailable`, хотя пул был полон. Бокс режет по IP, домашняя сеть
 * владельца проходит — значит проверять надо ТАМ, где работает потребитель.
 *
 * ## Честная пустота
 *
 * Если в текущем окне все аккаунты уже отдавались — причина
 * `accounts_exhausted` («на сегодня аккаунты кончились»), а не 404, не 500 и не
 * «вендор недоступен». Потребитель должен различать «сегодня аккаунтов нет» и
 * «сервис сломался».
 *
 * **Пароля в ответе нет:** Сарафан работает по почте, программного логина по
 * паролю у MiniMax нет (13.11) — выносить секрет из vault без нужды нельзя.
 *
 * **Фильтры запроса** (просили на линии 13.11 — «нужен способ его пропустить»):
 * `exclude` — id аккаунтов, которые проекту не подходят; `emails` — почты,
 * которые у проекта есть (отдаём только такие аккаунты).
 *
 * **Пожелания потребителя:** заголовок `X-MiniMax-Area: <область>` попадает в
 * аудит (кто и под что брал). Больше ничего.
 *
 * Авторизация: `Authorization: Bearer skm_…` — токен комнаты **с правом записи**
 * (выдача учётных данных и запись в журнал — операции класса записи; read-only →
 * 403). Каждая выдача попадает в аудит комнаты. Ответ не кэшируется.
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
  // Окно суток выдачи — 05:00 → 05:00 МСК. Метка «использован в окне» пишется
  // в `accounts_account.used_on` сразу при выдаче.
  const windowKey = issueWindowKey(now);

  const excluded = new Set(filters.excludeIds ?? []);
  const pick = () =>
    pickPoolAccount(accounts, now, {
      ...filters,
      excludeIds: [...excluded],
      tokenReadyIds: tokenBacked,
    });
  let picked = pick();
  let handover: AccessHandover | null = null;
  const skipped: { id: number; why: string; tokenBlocked?: boolean }[] = [];
  // Кандидатов перебираем: у аккаунта может оказаться оборванная цепочка токенов —
  // тогда отдавать нечего, идём к следующему.
  //
  // ⚠️ ВЕНДОР ЗА КЛЕТКОЙ МЫ НЕ ЗОВЁМ: предварительной проверки больше нет
  // (решение владельца 15.12.2026, 14:54) — работоспособность аккаунта
  // проверяет потребитель, у себя в своей сети.
  //
  // СКОЛЬКО КАНДИДАТОВ (живая находка 18.11, 21:00 МСК): пять было мало. Пул
  // показывал 101 свободный аккаунт, а потребитель получал «no_free_accounts»:
  // первые пять кандидатов оказывались невыдаваемыми (access уже отдан, цепочка
  // не оживает), и цикл сдавался, не дойдя до живых. Теперь перебираем 25 — и
  // говорим ЧЕСТНО, почему не выдали (счётчики причин — в аудите).
  for (let attempt = 0; attempt < 25 && picked.account && !handover; attempt += 1) {
    const candidate = picked.account;
    // 1) Токен — ЛОКАЛЬНО, без refresh (решение владельца 15.12.2026: «никаких
    //    продлений и никаких refresh»). Истёкший access отдавать нельзя: потребитель
    //    получил бы 401 и сжёг бы вход. Свежая пара приходит только вместе с
    //    выдачей — локальная сторона входит по паролю и кладёт пару в пул через
    //    приём (`POST /api/minimax/accounts/intake`).
    const access = await liveAccessForIssue(candidate.id, now);
    if (!access.ok) {
      skipped.push({ id: candidate.id, why: access.message, tokenBlocked: true });
      excluded.add(candidate.id);
      picked = pick();
      continue;
    }
    // 2) Захват аккаунта: СРАЗУ помечаем его использованным в текущем окне и
    //    пишем строку журнала. Запись идёт тем же путём, что и кнопка владельца
    //    (`activateAccount`), а гвард «только свободные» живёт в БД: в одном окне
    //    один аккаунт не выдаётся дважды, гонка двух потребителей за один аккаунт
    //    решена на уровне строки.
    //
    //    Клетку вендора при этом мы НЕ забираем: забора в выдаче нет (решение
    //    владельца 15.12.2026, 14:54) — работоспособность проверяет потребитель,
    //    у себя в своей сети.
    const issued = await activateAccount(
      caller.owner,
      { id: candidate.id, projectId: targetProject.id, source: 'api' },
      now,
      { onlyIfFree: true },
    );
    if (!issued) {
      skipped.push({ id: candidate.id, why: 'только что отдали другому' });
      excluded.add(candidate.id);
      picked = pick();
      continue;
    }
    handover = access.handover;
    break;
  }

  if (!picked.account || !handover) {
    // ПРИЧИНА ЧЕСТНАЯ (решение владельца 15.12.2026, 14:54): вендор в пути выдачи
    // НЕ участвует — забора клетки больше нет, отказаться «из-за вендора» тут
    // нечем. Поэтому причин «вендор недоступен» и «сеть не дошла» больше нет,
    // а пустота означает одно из трёх:
    //
    // - `accounts_exhausted` — в текущем окне суток (05:00 → 05:00 МСК) все
    //   аккаунты уже отдавались: «на сегодня аккаунты кончились»;
    // - `no_tokens_ready` — аккаунты в пуле есть, но ни у кого нет добытой пары
    //   токенов: отдавать нечего;
    // - `no_handable_accounts` — аккаунты есть, но ни один не годится: неделя
    //   исчерпана или всё отсечено фильтрами запроса.
    const reason: PoolOffer['reason'] =
      skipped.length > 0 && skipped.every((item) => item.tokenBlocked)
        ? 'no_tokens_ready'
        : (picked.reason ?? 'accounts_exhausted');
    const whyList = skipped
      .slice(0, 5)
      .map((s) => `#${s.id} ${s.why}`)
      .join(', ');
    await logAudit(
      caller.roomId,
      caller.tokenId,
      'minimax_no_accounts',
      `аккаунты не выданы (${reason}) (в окне отдано ${picked.issued}, свободно ${picked.free}${
        filters.excludeIds?.length ? `, исключено ${filters.excludeIds.length}` : ''
      }${whyList ? `; пропущено кандидатов: ${whyList}` : ''})`,
      ip,
      caller.actor,
    );
    return {
      ok: true,
      offer: buildOffer(
        { ...picked, account: null, tier: null, reason },
        {
          project: caller.projectName,
          today: windowKey,
          now,
          why: emptyWindowWhy(reason),
        },
      ),
    };
  }

  const account = picked.account;
  const offer = buildOffer(picked, {
    project: caller.projectName,
    // День выдачи — окно суток (05:00 → 05:00 МСК), а не календарная дата.
    today: windowKey,
    // Факта по клетке нет: забора в выдаче не делаем (решение владельца
    // 15.12.2026) — потребитель узнаёт очки у себя, в своей сети.
    fact: null,
    // Срок жизни access — честные данные для потребителя.
    tokenExpiresAt: new Date(handover.expires_at_ms).toISOString(),
    now,
  });
  // Аккаунт только что отдан — в счётчике свободных он больше не числится.
  offer.free = Math.max(0, offer.free - 1);
  // Метка окна в ответе — та, что мы только что поставили: аккаунт уже «использован
  // в окне <дата>». Иначе потребитель прочитал бы «последний раз отдан 11.12» и
  // решил бы, что ему достался старый аккаунт.
  if (offer.account) offer.account.used_on = windowKey;

  // Токен агента — отдаём ТОЛЬКО access (мандат владельца 14.11: «отдавай ему
  // только по одному токену»). Refresh остаётся у нас: он одноразовый, и второй
  // раз отдать его проект не должен. Цепочка токенов — наша, её продлением
  // занимаемся мы, а не потребитель.
  await markAccessHandedOver(account.id, now);
  offer.access_token = handover.access_token;
  offer.expires_at_ms = handover.expires_at_ms;

  // Леджер бонусов НЕ пишем: клетки больше нет (забора в выдаче не делаем —
  // решение владельца 15.12.2026). Строка журнала активации уже записана
  // `activateAccount` (вместе с меткой окна), и очки потребитель присылает
  // наблюдением (`POST /api/minimax/activations`) — это факт, а не модель.

  // В аудит — без токена: что за аккаунт, кому, в каком окне выдали.
  //
  // Клетки и очков здесь нет: их мы не знаем — забора не было. Потребитель
  // узнаёт их у себя, в своей сети, и присылает нам фактом.
  await logAudit(
    caller.roomId,
    caller.tokenId,
    'minimax_account_issued',
    `выдан аккаунт #${account.id} «${account.title}»: окно ${windowKey} (05:00 → 05:00 МСК), access отдан${
      filters.area ? `, область ${filters.area}` : ''
    }${filters.project ? `, проект ${filters.project}` : ''}, жизнь access ${Math.round(
      (handover.expires_at_ms - now.getTime()) / 60000,
    )} мин`,
    ip,
    caller.actor,
  );

  return { ok: true, offer };
}

/**
 * Человеческое объяснение пустоты — по причине отказа.
 *
 * Текст один на каждую причину: потребитель должен понимать, что делать дальше
 * (подождать до 05:00, позвать владельца, прислать другой фильтр).
 */
function emptyWindowWhy(reason: PoolOffer['reason']): string | null {
  switch (reason) {
    case 'accounts_exhausted':
      return 'на сегодня аккаунты кончились — в этом окне (05:00 → 05:00 МСК) все уже отданы; вернутся в 05:00';
    case 'no_tokens_ready':
      return 'в пуле есть аккаунты, но ни у кого нет добытой пары токенов — отдавать нечего';
    case 'no_handable_accounts':
      return 'аккаунты в пуле есть, но ни один не годится: неделя исчерпана или всё отсечено фильтрами запроса';
    default:
      return null;
  }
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
