/**
 * Раздача пула MiniMax проектам по HTTP — ЧИСТАЯ часть (без БД и без server-only).
 *
 * ## Карусель одна (заказ владельца 20.11)
 *
 * «Сделай одну карусель без разделения, и выдавай всем проектам и прод и
 * программированию просто то что есть… Просит токен, ты берешь токен,
 * активируешь на нем бонус какой там есть, и если он активировался, то отдаешь
 * потребителю, а если не активировался, то аккаунт отправляешь в конец очереди
 * карусели и берешь новый токен по порядку и снова пытаешься активировать бонус».
 *
 * Отсюда три правила, и все три — здесь:
 *
 * 1. **Одна очередь.** Никакого деления на «тысячные» и «четырёхсотковые», никакого
 *    приоритета по потребителю (прод / программирование). Пул крутится простым
 *    перебором: кто дольше всех не выдавался — тот первый.
 * 2. **Очки при выборе НЕ проверяются — и клетку мы не забираем** (решение
 *    владельца 15.12.2026, 14:54). Забор `signin/claim` в момент выдачи больше не
 *    делается: вендор режет такие заборы лимитом по сети (`HTTP 429`, код
 *    1400011431), и выдача вставала целиком, хотя пул был полон. Теперь
 *    работоспособность проверяет **потребитель, у себя в своей сети**: не
 *    работает — просто просит следующий.
 * 3. **Выданный аккаунт уезжает в конец очереди** и считается использованным в
 *    текущем окне суток (05:00 → 05:00 МСК). На следующем окне он снова
 *    доступен.
 *
 * ## Правило окна — в одном месте
 *
 * «Не отдавали в текущем окне» — это правило проекта, и оно живёт в
 * `lib/accounts/issue-window.ts`. Здесь только сборка ответа: что обещаем
 * потребителю и что пишем в журнал.
 *
 * ## Факт вместо прогноза
 *
 * Факта забора больше нет: клетку и номинал потребитель узнаёт у себя, в своей
 * сети, и присылает их нам наблюдением (`POST /api/minimax/activations`). В
 * ответе на выдачу `points_next` и `activation_index` — `null`, а `hint_source` —
 * `model`: мы не знаем номинал и не врём про него.
 *
 * ## Почему подбор аккаунта и правило клетки живут не здесь
 *
 * Подбор — `lib/accounts/issue-window.ts` (окно и карусель), квота —
 * `lib/accounts/weekly.ts`. Здесь только: что мы обещаем потребителю и что
 * пишем в журнал, когда проект прислал свой номер клетки или фактические очки.
 *
 * Модуль чистый — юнит-тестируется без БД.
 */

import { isSpent, type AccountRotationRow } from './rotation';
import {
  issuedInWindow,
  pickIssuedAccount,
  type IssueWindowReason,
  type IssueWindowRow,
} from './issue-window';
import { pointsForIndex, type WeeklyQuota } from './weekly';

/** Что именно отдаём проекту. Ровно то, что нужно для активации. */
export type PoolHandout = {
  /** id аккаунта в базе владельца. */
  id: number;
  /** Своя метка владельца («Матрица РМЗ — 12»). */
  title: string;
  /** Почта аккаунта — ею проект входит в MiniMax. */
  email: string;
  /** Клетка вендора (1..7) — из ответа на забор, или null — вендор не ответил. */
  activation_index: number | null;
  /** Номинал клетки (400 / 1000) — из ответа на забор, или null — не знаем. */
  points_next: number | null;
  /** Текущая серия дней подряд. */
  streak: number;
  /** Через сколько дней будет бонусная клетка (1000 очков). */
  next_bonus_in_days: number;
  /** Окно суток последней выдачи ('YYYY-MM-DD') или null — не выдавали. */
  used_on: string | null;
  /** Исчерпана ли неделя аккаунта (7 из 7) — тогда его не предлагают. */
  quota_exhausted: boolean;
  /** Под вопросом ли клетка. Забора клетки в выдаче нет — вопроса нет. */
  unverified: boolean;
  /** Откуда взялись клетка и очки: ответ вендора на забор или наша модель. */
  hint_source: 'owner_confirmed' | 'model' | 'panel';
  /**
   * Когда истекает access-токен выданного аккаунта (ISO) или null — токена нет.
   *
   * Честные данные для потребителя: токен живёт 12 часов, и потребитель должен
   * знать, до какого момента. По решению владельца 15.12.2026 refresh не
   * тратится: истёкший токен заменяется только свежей парой (вход по паролю
   * на стороне подачи, та же пара приходит через приём).
   */
  token_expires_at?: string | null;
};

/** Ответ на «дай аккаунт»: аккаунт (или честная пустота) + состояние пула. */
/**
 * Почему аккаунта нет.
 *
 * - `accounts_exhausted` — в текущем окне суток (05:00 → 05:00 МСК) все аккаунты
 *   уже отдавались: «на сегодня аккаунты кончились». Честная причина, а не
 *   маскировка под «вендор недоступен» (живой случай 15.12.2026: пул из 179
 *   аккаунтов, вендор режет заборы по сети — и потребитель получал
 *   `vendor_unavailable`, хотя пул был полон);
 * - `no_tokens_ready` — аккаунты есть, но без добытой пары токенов;
 * - `no_handable_accounts` — аккаунты есть, но ни один не годится (неделя
 *   исчерпана или всё отсечено фильтрами запроса).
 *
 * ⚠️ Причин «вендор недоступен» и «сеть не дошла» здесь больше НЕТ: с 15.12.2026
 * ручка выдачи не ходит к вендору за клеткой (решение владельца 14:54), и вендор
 * в пути выдачи не участвует — отказаться там нечем.
 */
export type PoolReason = IssueWindowReason;

export type PoolOffer = {
  /** Аккаунт к активации или null — сегодня брать нечего. */
  account: PoolHandout | null;
  /** Почему аккаунта нет (когда account === null). */
  reason: PoolReason | null;
  /** Очковый класс отданного аккаунта — по ФАКТУ забора, а не по модели. */
  tier: PoolTier | null;
  /** Аккаунт первый — его и предлагаем активировать сейчас. */
  recommended: boolean;
  /** Почему он: человеческим языком, без «по правилу сортировки». */
  why: string | null;
  /** Сколько аккаунтов свободно прямо сейчас (включая предложенный). */
  free: number;
  /** Сколько освободится в ближайшие полчаса. */
  soon: number;
  /** Кто получил (имя комнаты проекта). */
  project: string;
  /** Сегодняшняя московская дата — по ней «день активации». */
  today: string;
  /**
   * Токен агента этого аккаунта — **access** (мандат владельца 14.11: «отдавай ему
   * только по одному токену»; пара целиком не отдаётся, refresh остаётся у нас).
   *
   * Поле появляется только когда access есть, ещё не отдан и не протух (access живёт
   * 12 часов). `expires_at_ms` — честный срок от MiniMax.
   */
  access_token?: string;
  expires_at_ms?: number;
};

/**
 * Очковый класс отданного аккаунта.
 *
 * Класса-«карусели» больше нет: одна очередь, и класс в ответе — это ФАКТ о том,
 * сколько очков нёс аккаунт (по ответу вендора на забор), а не признак, по
 * которому мы что-то отбираем. `points_0` и `unverified` остались в типе ради
 * совместимости ответа: в новой схеме не возникают — очки мы проверяем забором.
 */
export type PoolTier = 'points_400' | 'points_1000' | 'points_0' | 'unverified';

/**
 * Строка аккаунта для подбора: как в списке, плюс недельная квота.
 *
 * Квота обязательна: по ней считается серия и «до бонуса N дн.». Без неё в ответе
 * было бы пусто, хуже отсутствия.
 */
export type PoolRow = AccountRotationRow & {
  /** Недельная квота аккаунта. */
  week: WeeklyQuota;
};

/**
 * ФАКТ забора бонуса в момент выдачи — ответ вендора на `POST signin/claim`.
 *
 * Это единственный честный признак «есть ли на аккаунте очки»: панель остатка не
 * отдаёт, а модель клетки по датам с панелью расходилась (274 строки леджера из
 * 416 на 20.11).
 */
export type ClaimFact = {
  /** Клетка вендора (1..7) или null — вендор не ответил. */
  index: number | null;
  /** Номинал клетки (400 / 1000) или null — не знаем. */
  points: number | null;
  /** 1 — забрали мы сейчас, 2 — клетку забрали до нас. */
  result: number;
  /** Идентификатор забора вендора (один на сутки). */
  claimId: string | null;
};

/** Очковый класс по номиналу клетки (факт забора). */
export function tierOfPoints(points: number | null): PoolTier {
  if (points === null) return 'points_0';
  return points >= 1000 ? 'points_1000' : 'points_400';
}

/** Фильтры запроса: что проекту не подходит. */
export type PoolFilters = {
  /** id аккаунтов, которые проекту не подходят (он их уже пробовал). */
  excludeIds?: number[];
  /** Почты, которые у проекта есть: отдаём только такие аккаунты. */
  emails?: string[];
  /**
   * id аккаунтов, у которых пара токенов уже добыта и её ещё можно отдать.
   *
   * Схема 14.11: вход в MiniMax делает владелец (программного логина по паролю у
   * MiniMax нет — `grant_type=password` → 400), а проект работает с **нашей** парой
   * токенов. Значит аккаунт без добытой пары проекту бесполезен: отдавать такой нельзя,
   * иначе проект упрётся в «нет токена» на живом аккаунте.
   */
  tokenReadyIds?: number[];
  /**
   * Область потребителя (заголовок `X-MiniMax-Area`) — в аудит: кто и под что брал.
   * В журнал не пишется: журнальный проект — это ПОТРЕБИТЕЛЬ (комната, из которой
   * пришёл запрос), а область — его внутренняя разметка.
   */
  area?: string | null;
  /**
   * Своё имя проекта у потребителя (заголовок `X-MiniMax-Project`) — в аудит.
   *
   * В журнал не пишется: журнальный проект — всегда комната-потребитель (так расход
   * Сарафана и расход панели программирования не смешиваются), а это — разметка
   * потребителя внутри себя.
   */
  project?: string | null;
};

/**
 * Верхний слот пула — **одна карусель** (заказ владельца 20.11).
 *
 * - Порядок — по времени последней выдачи: кто дольше всех не выдавался — тот
 *   первый. Каждый выданный аккаунт уезжает в конец, и карусель крутится.
 * - Никакого деления на 400/1000 и никакого приоритета по потребителю: прод и
 *   программирование берут из одной очереди.
 * - **Очки не проверяются.** Аккаунт, у которого очки уже потратил потребитель,
 *   попадёт в выдачу, но его отсечёт забор `signin/claim` в момент выдачи
 *   (`claim_result = 2`) — аккаунт уедет в конец очереди, и мы возьмём следующий.
 *
 * Занятые (сессия открыта) и аккаунты с исчерпанной неделей в выдачу не попадают.
 */
export function pickPoolAccount<T extends PoolRow>(
  accounts: T[],
  now: Date = new Date(),
  filters: PoolFilters = {},
): {
  account: T | null;
  free: number;
  /** Сколько аккаунтов в текущем окне уже отдали. */
  issued: number;
  soon: number;
  tier: PoolTier | null;
  reason: PoolReason | null;
} {
  // Правило выдачи — ОДНО на весь проект (`lib/accounts/issue-window.ts`):
  // «не отдавали в текущем окне суток» + карусель по времени последней выдачи.
  // Ни предварительной проверки, ни забора клетки здесь нет (решение владельца
  // 15.12.2026, 14:54) — проверяет потребитель, у себя в своей сети.
  const picked = pickIssuedAccount(accounts, now, {
    excludeIds: filters.excludeIds,
    emails: filters.emails,
    tokenReadyIds: filters.tokenReadyIds,
  });
  return {
    account: picked.account,
    free: picked.free,
    issued: picked.issued,
    // «Скоро освободятся» в новой модели пусто: аккаунт освобождается не
    // посреди окна, а на следующем окне суток (05:00 МСК).
    soon: 0,
    tier: null,
    reason: picked.reason,
  };
}

/**
 * Аккаунт в том виде, которого достаточно, чтобы посчитать «готов к выдаче».
 *
 * Форма — ровно та, о которой думает правило окна выдачи
 * (`lib/accounts/issue-window.ts`), плюс `id` (по нему аккаунт опознаётся в
 * списке готовых). Списка полей здесь намеренно нет: копия описания — это
 * второе место, где правило может разойтись с оригиналом (промт КАРМАНА #381).
 */
export type AvailableAccount = IssueWindowRow;

/**
 * id аккаунтов, готовых к выдаче прямо сейчас.
 *
 * Правило одно на весь проект (решение владельца 15.12.2026, 14:54): «готов» =
 * **в текущем окне суток (05:00 → 05:00 МСК) ещё не отдавали**; неделя не
 * исчерпана (7 из 7 — очки больше не дадут) и — если фильтр задан — есть
 * добытая пара токенов (без неё отдавать нечего: вход в MiniMax делает
 * владелец).
 *
 * Раньше это правило было написано дважды — здесь и в блоке «Текучка»
 * (`lib/accounts/traffic.ts`), а страница «Минимакса» считала оба числа рядом.
 * Второе место разъехалось бы с первым, поэтому теперь оно одно.
 */
export function availableIds(
  accounts: readonly AvailableAccount[],
  now: Date = new Date(),
  tokenReadyIds?: ReadonlySet<number> | number[],
): Set<number> {
  const ready = tokenReadyIds ? new Set(tokenReadyIds) : null;
  const ids = new Set<number>();
  for (const account of accounts) {
    // Отданное в этом окне — снова не предлагаем: в одном окне один аккаунт
    // не выдаётся дважды.
    if (issuedInWindow(account, now)) continue;
    if (account.weekExhausted === true) continue;
    if (ready && !ready.has(account.id)) continue;
    ids.add(account.id);
  }
  return ids;
}

/**
 * Сколько свободных аккаунтов с целыми очками.
 *
 * Подмножество свободных: аккаунт в открытой сессии в выдачу не идёт, сколько бы
 * очков у него ни лежало. Очки здесь важны по правилу «панель/леджер» — как в
 * `isSpent` по умолчанию (то есть с проверкой очков).
 *
 * **Зачем отдельный счётчик.** На странице рядом стоят «не заняты» (структурная
 * свобода), «с целыми очками» (очки не сожжены) и «готовы к выдаче» (с парой
 * токенов). Раньше «с целыми очками» считалось по всем аккаунтам, и число не
 * вписывалось ни в одно из этих множеств — владелец видел «178 с целыми очками»
 * рядом с «0 готовы к выдаче» и «181 в парке» и не мог их соотнести.
 */
export function wholePointsCount(
  accounts: readonly AvailableAccount[],
  now: Date = new Date(),
): number {
  let count = 0;
  for (const account of accounts) {
    // Свободен в текущем окне (отданные в окне в счёт не идут) — то же правило,
    // что у выдачи, иначе счётчик на странице спорил бы с ручкой.
    if (issuedInWindow(account, now)) continue;
    if (account.weekExhausted === true) continue;
    if (isSpent(account, now)) continue;
    count += 1;
  }
  return count;
}

/**
 * Сколько аккаунтов готовы к выдаче — для кнопки выдачи в интерфейсе владельца.
 *
 * Одна карусель — одно число (заказ владельца 20.11: две кнопки на 400 и на 1000
 * больше не нужны). В счёт идут только аккаунты с добытой парой токенов: без пары
 * отдавать нечего (вход в MiniMax делает владелец).
 *
 * Очки здесь не проверяются — их проверяет забор в момент выдачи.
 */
export function availableCount(
  accounts: readonly AvailableAccount[],
  now: Date = new Date(),
  tokenReadyIds?: ReadonlySet<number> | number[],
): number {
  return availableIds(accounts, now, tokenReadyIds).size;
}

/**
 * Человеческое объяснение выбора — «почему он, а не следующий».
 *
 * Brain (13.11): «не хватает только пометки, кто первый, и человеческого объяснения
 * (почему он, а не следующий)». Раздатчику-проекту разбор очков не нужен, а
 * владельцу — нужен.
 *
 * С 15.12.2026 (решение владельца, 14:54) забора клетки в выдаче нет, поэтому
 * факта по очкам обычно не бывает: объяснение говорит о ПРАВИЛЕ (окно суток и
 * карусель), а не о клетке вендора.
 */
export function explainChoice(account: PoolRow, fact: ClaimFact | null): string {
  const parts: string[] = [];
  parts.push('первый в карусели — в этом окне суток ещё не отдавали');
  if (fact) {
    if (fact.result === 1) {
      parts.push(`бонус забрали при выдаче: клетка ${fact.index ?? '-'} — ${fact.points ?? '-'} очков`);
    } else {
      parts.push('клетку забрали раньше — очки уже потрачены');
    }
  } else {
    parts.push('работоспособность проверяет потребитель, у себя в своей сети');
  }
  if (account.weekStreak > 0) parts.push(`серия ${account.weekStreak} дн. подряд`);
  parts.push(`до бонуса ${account.weekDaysToBonus} дн.`);
  return parts.join('; ');
}

/** Сборка ответа: аккаунт + состояние пула. Пустота — честная, а не ошибка. */
export function buildOffer(
  picked: {
    account: PoolRow | null;
    free: number;
    soon: number;
    tier: PoolTier | null;
    reason?: PoolReason | null;
  },
  context: {
    project: string;
    today: string;
    /** Факт забора в момент выдачи: клетка и номинал — из ответа вендора. */
    fact?: ClaimFact | null;
    /** Когда истекает access выданного аккаунта (ISO) или null. */
    tokenExpiresAt?: string | null;
    /**
     * Человеческое объяснение пустоты — когда аккаунта нет.
     *
     * Для сбоя вендора это особенно важно: «вендор MiniMax не ответил» и
     * «аккаунтов нет» — разные вещи, и потребитель должен видеть, что пул цел.
     */
    why?: string | null;
    /** Момент, на котором считаем «занят ли аккаунт»; по умолчанию — сейчас. */
    now?: Date;
  },
): PoolOffer {
  const account = picked.account;
  if (!account) {
    return {
      account: null,
      reason: picked.reason ?? 'accounts_exhausted',
      tier: null,
      recommended: false,
      why: context.why ?? null,
      free: picked.free,
      soon: picked.soon,
      project: context.project,
      today: context.today,
    };
  }
  const fact = context.fact ?? null;
  return {
    account: {
      id: account.id,
      title: account.title,
      email: account.email,
      activation_index: fact?.index ?? null,
      points_next: fact?.points ?? null,
      streak: account.weekStreak,
      next_bonus_in_days: account.weekDaysToBonus,
      used_on: account.usedOn,
      quota_exhausted: account.weekExhausted,
      // Клетку вендора при выдаче мы больше НЕ забираем (решение владельца
      // 15.12.2026, 14:54) — факта по ней нет: сколько очков на аккаунте,
      // потребитель узнаёт у себя, в своей сети. Поэтому клетка «не проверена»,
      // а источник подсказки — наша модель, а не панель.
      unverified: fact === null,
      hint_source: fact ? 'panel' : 'model',
      // Срок жизни токена — честные данные для потребителя (токен живёт 12 часов).
      token_expires_at: context.tokenExpiresAt ?? null,
    },
    reason: null,
    // Класса очков без факта нет: честно — «не проверено».
    tier: picked.tier ?? (fact ? tierOfPoints(fact.points) : 'unverified'),
    // Аккаунт один — он и есть рекомендованный.
    recommended: true,
    why: explainChoice(account, fact),
    free: picked.free,
    soon: picked.soon,
    project: context.project,
    today: context.today,
  };
}

/** Откуда взялись очки и клетка в записи журнала. */
export type ActivationResolution = {
  /** Номер клетки, который записываем (1..7) или null — не знаем. */
  index: number | null;
  /** Очки, которые записываем. */
  points: number;
  /** Откуда взялись: номер назвал проект, очки прислал проект, или посчитали сами. */
  source: 'client_index' | 'client_points' | 'computed';
  /** Очки, которые мы ПРЕДСКАЗЫВАЛИ (для сверки с фактом). */
  expectedPoints: number | null;
  /** Расходится ли факт с предсказанием — сигнал, а не ошибка. */
  mismatch: boolean;
};

/**
 * Что записать в журнал по ответу проекта.
 *
 * - **номер назвал проект** (`activation_index`) — истина: так же, как номер, названный
 *   владельцем. Очки считаются ПО НОМЕРУ (4-я и 7-я клетки — 1000, остальные 400) —
 *   ровно как в интерфейсе;
 * - **очки прислал проект** (`points`) без номера — факт панели: записываем как есть;
 *   номер считаем сами (по датам, модель не трогаем);
 * - **ничего не прислал** — и то и другое считаем сами.
 *
 * `expected` — наше предсказание (очки и клетка) ДО записи: по нему видно, разошёлся
 * ли факт с моделью. Расхождение — это сигнал (второй источник по вопросу о клетке
 * после пропущенного дня), а не повод «поправить» модель: её меняет только показание
 * панели владельца.
 */
export function resolveActivation(
  input: { points?: number | null; activationIndex?: number | null },
  quota: WeeklyQuota | null,
  expected: { points: number | null; index: number | null } = { points: null, index: null },
): ActivationResolution {
  const computedIndex = quota?.nextIndex ?? null;
  const computedPoints = computedIndex !== null ? pointsForIndex(computedIndex) : 0;

  if (input.activationIndex !== undefined && input.activationIndex !== null) {
    const points = pointsForIndex(input.activationIndex);
    return {
      index: input.activationIndex,
      points,
      source: 'client_index',
      expectedPoints: expected.points,
      mismatch:
        (expected.points !== null && expected.points !== points) ||
        (expected.index !== null && expected.index !== input.activationIndex),
    };
  }

  if (input.points !== undefined && input.points !== null) {
    return {
      index: computedIndex,
      points: input.points,
      source: 'client_points',
      expectedPoints: expected.points,
      mismatch: expected.points !== null && expected.points !== input.points,
    };
  }

  return {
    index: computedIndex,
    points: computedPoints,
    source: 'computed',
    expectedPoints: expected.points,
    mismatch: false,
  };
}
