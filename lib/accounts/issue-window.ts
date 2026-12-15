/**
 * ОКНО ВЫДАЧИ АККАУНТОВ — 05:00 → 05:00 МСК (решение владельца 15.12.2026, 14:54).
 *
 * ## Что изменилось
 *
 * Раньше выдача выглядела так: КАРМАН зовёт вендора (`signin/claim`), забирает
 * суточную клетку, и только потом отдаёт аккаунт. Отказ вендора (HTTP 429 код
 * 1400011431 «Too many free accounts are active from your current network», 5xx
 * код 1406010471) останавливал выдачу целиком: потребитель получал
 * `vendor_unavailable`, хотя пул был полон. Живой случай 15.12.2026: пул из 179
 * аккаунтов, 25 кандидатов подряд — 25 ответов 429 и ноль очков.
 *
 * Теперь правило простое (голосовое владельца 15.12, 14:54):
 *
 * 1. **Никакой предварительной проверки и никакого забора клетки.** КАРМАН просто
 *    отдаёт следующий аккаунт, который в текущем окне суток ещё не отдавался.
 * 2. **Проверяет потребитель — у себя, в своей сети.** Аккаунт не рабочий →
 *    потребитель просто просит следующий (следующий запрос = следующий аккаунт).
 * 3. **Выданный аккаунт автоматически считается использованным** и уходит в конец
 *    очереди: «сегодня его не трогаем».
 * 4. **На следующем окне суток аккаунт снова доступен.**
 *
 * ## Окно суток — одно на весь проект
 *
 * Граница окна — **05:00 МСК** (на сервере это 02:00 UTC → 02:00 UTC следующего
 * дня). Ключ окна берётся из `operationalDayKey` (`lib/accounts/accounting.ts`) —
 * это ЕДИНСТВЕННОЕ место, где решается, что такое «сутки» (гейт
 * `lib/security/one-source.test.ts` следит, чтобы правило не расползлось на
 * вторую реализацию).
 *
 * «Использовано сегодня» сбрасывается на следующем окне, а не в полночь: в
 * полночь московская дата меняется, а окно — нет.
 *
 * ## Где хранится отметка
 *
 * В `accounts_account.used_on` — дата окна, в котором аккаунт последний раз
 * отдавали ('YYYY-MM-DD'). Поле было и раньше, новая миграция не заводилась.
 * Один смысл поля — «окно последней выдачи», и пишут его два места: выдача
 * потребителю (`lib/services/minimax.ts`) и активация владельцем
 * (`lib/services/accounts.ts`).
 *
 * ## Модуль чистый
 *
 * Без БД и без server-only — юнит-тестируется (`lib/accounts/issue-window.test.ts`).
 */

import { operationalDayKey } from './accounting';

/**
 * Ключ окна выдачи ('YYYY-MM-DD') для момента времени.
 *
 * Это НЕ второй источник правила: `operationalDayKey` — единственное место,
 * где решается, что такое сутки КАРМАНА (05:00 → 05:00 МСК).
 */
export function issueWindowKey(at: Date = new Date()): string {
  return operationalDayKey(at);
}

/**
 * Аккаунт в том виде, в котором нужно знать «отдавали ли его в этом окне».
 *
 * Форма намеренно узкая: копия описания — это второе место, где правило может
 * разойтись с оригиналом (промт КАРМАНА #381).
 */
export type IssueWindowRow = {
  id: number;
  /** Окно суток последней выдачи ('YYYY-MM-DD') или null — не выдавали. */
  usedOn: string | null;
  /** Момент последней выдачи (ISO) или null. */
  usedAt: string | null;
  /** Почта аккаунта (нужна фильтру `emails`; пусто — фильтр по почте не применим). */
  email?: string;
  /** Исчерпана ли неделя аккаунта (7 из 7) — тогда его не предлагают. */
  weekExhausted?: boolean;
};

/**
 * Отдавали ли аккаунт в текущем окне суток.
 *
 * Отметка ставится В МОМЕНТ выдачи — «сразу же метит его как использованный
 * сегодня» (решение владельца 15.12, 14:54). Поэтому в одном окне один
 * аккаунт не выдаётся дважды: второй запрос видит метку и берёт другой.
 */
export function issuedInWindow(account: IssueWindowRow, now: Date = new Date()): boolean {
  if (!account.usedOn) return false;
  return account.usedOn === issueWindowKey(now);
}

/**
 * Порядок карусели: чем дольше аккаунт не выдавали — тем он раньше.
 *
 * Никогда не выдававшийся — самый первый; дальше — по времени последней выдачи
 * (`used_at`), при равенстве — по id. Каждый выданный аккаунт уезжает в конец
 * очереди и возвращается, когда до него доходит круг.
 *
 * Клетки вендора в порядок больше не участвуют: забора в выдаче нет (решение
 * владельца 15.12.2026), а «тысячные вперёд» держалось на леджере забора,
 * который больше не пополняется.
 */
export function issueOrder(a: IssueWindowRow, b: IssueWindowRow): number {
  if (a.usedAt === null && b.usedAt === null) return a.id - b.id;
  if (a.usedAt === null) return -1;
  if (b.usedAt === null) return 1;
  if (a.usedAt !== b.usedAt) return a.usedAt < b.usedAt ? -1 : 1;
  return a.id - b.id;
}

/**
 * Почему аккаунта не выдали.
 *
 * - `accounts_exhausted` — в текущем окне все аккаунты уже отдавались («на
 *   сегодня аккаунты кончились») — честная причина, а не маскировка под
 *   «вендор недоступен»;
 * - `no_tokens_ready` — аккаунты в пуле есть, но ни у кого нет добытой пары
 *   токенов: отдавать нечего;
 * - `no_handable_accounts` — аккаунты в пуле есть, но ни один не годится:
 *   неделя исчерпана (7 из 7 — очки больше не дадут) либо всё отсечено фильтрами
 *   запроса.
 */
export type IssueWindowReason =
  | 'accounts_exhausted'
  | 'no_tokens_ready'
  | 'no_handable_accounts'
  | 'no_free_accounts';

/** Фильтры запроса потребителя: что ему не подходит. */
export type IssueWindowFilters = {
  /** id аккаунтов, которые проекту не подходят (он их уже пробовал). */
  excludeIds?: number[];
  /** Почты, которые у проекта есть: отдаём только такие аккаунты. */
  emails?: string[];
  /** id аккаунтов, у которых есть добытая пара токенов. */
  tokenReadyIds?: readonly number[] | ReadonlySet<number>;
};

/** Итог подбора: аккаунт (или честная пустота) + состояние окна. */
export type IssueWindowPick<T> = {
  /** Аккаунт к выдаче или null — в этом окне брать нечего. */
  account: T | null;
  /** Сколько аккаунтов в окне ещё не отдавали (структурно свободны). */
  free: number;
  /** Сколько аккаунтов в окне уже отдали. */
  issued: number;
  /** Почему аккаунта нет (когда account === null). */
  reason: IssueWindowReason | null;
};

/**
 * Следующий аккаунт к выдаче — по кругу, без предварительной проверки.
 *
 * Правило одно (решение владельца 15.12.2026, 14:54):
 *
 * 1. **не отдавали в текущем окне** (метка `used_on` ≠ ключ окна);
 * 2. **неделя не исчерпана** (7 из 7 — очки аккаунт больше не даст);
 * 3. фильтры запроса (`exclude`, `emails`) и наличие добытой пары токенов.
 *
 * Порядок — карусель (`issueOrder`): выданный уезжает в конец.
 */
export function pickIssuedAccount<T extends IssueWindowRow>(
  accounts: readonly T[],
  now: Date = new Date(),
  filters: IssueWindowFilters = {},
): IssueWindowPick<T> {
  const exclude = new Set(filters.excludeIds ?? []);
  const emails = filters.emails
    ? new Set(filters.emails.map((mail) => mail.trim().toLowerCase()).filter(Boolean))
    : null;
  const tokenReady = filters.tokenReadyIds
    ? new Set(filters.tokenReadyIds as Iterable<number>)
    : null;

  let issued = 0;
  const free: T[] = [];
  for (const account of accounts) {
    if (issuedInWindow(account, now)) {
      issued += 1;
      continue;
    }
    if (account.weekExhausted === true) continue;
    if (exclude.has(account.id)) continue;
    if (emails && !matchesEmail(account, emails)) continue;
    free.push(account);
  }

  const usable = tokenReady ? free.filter((account) => tokenReady.has(account.id)) : free;
  const account = [...usable].sort(issueOrder)[0] ?? null;
  if (account) {
    return { account, free: free.length, issued, reason: null };
  }
  return {
    account: null,
    free: free.length,
    issued,
    reason: pickReason({ free: free.length, issued, tokenReady, total: accounts.length }),
  };
}

/**
 * Честная причина пустоты.
 *
 * Порядок проверок важен: сначала «в этом окне всё кончилось», потом «кончилось
 * не из-за выдачи» (неделя/фильтры), и только потом «нет пары токенов».
 */
function pickReason(input: {
  free: number;
  issued: number;
  tokenReady: Set<number> | null;
  /** Сколько аккаунтов в пуле всего. */
  total: number;
}): IssueWindowReason {
  if (input.total === 0) {
    // Пул пуст — это не «сегодня кончились», а «аккаунтов нет вообще».
    return 'no_free_accounts';
  }
  if (input.free > 0) {
    // Аккаунты в окне есть, но выдать некого: без добытой пары токенов потребитель
    // на аккаунт не войдёт.
    return input.tokenReady ? 'no_tokens_ready' : 'no_handable_accounts';
  }
  if (input.issued > 0) {
    // Все аккаунты пула уже отдавали в этом окне — «на сегодня аккаунты кончились».
    return 'accounts_exhausted';
  }
  // Не выдавали ещё никогда, но отдавать некого: неделя исчерпана или фильтры.
  return 'no_handable_accounts';
}

/** Почта аккаунта входит в фильтр потребителя. */
function matchesEmail(account: IssueWindowRow, emails: Set<string>): boolean {
  if (!account.email) return false;
  return emails.has(account.email.trim().toLowerCase());
}

/**
 * Счётчики окна выдачи для страницы «Минимакс».
 *
 * - `issued` — сколько аккаунтов в текущем окне уже отдали;
 * - `free` — сколько в окне ещё не отдавали (структурно свободны);
 * - `ready` — сколько из них реально можно выдать (есть добытая пара токенов).
 *
 * Все три числа — за ОДНО окно (05:00 → 05:00 МСК), и все три считаются по
 * одному правилу (`issuedInWindow`), поэтому счётчик «свободно» на странице и
 * ручка выдачи не могут разойтись.
 */
export function issueWindowCounts(
  accounts: readonly IssueWindowRow[],
  now: Date = new Date(),
  tokenReadyIds?: readonly number[] | ReadonlySet<number>,
): { issued: number; free: number; ready: number } {
  const ready = tokenReadyIds ? new Set(tokenReadyIds as Iterable<number>) : null;
  let issued = 0;
  let free = 0;
  let readyCount = 0;
  for (const account of accounts) {
    if (issuedInWindow(account, now)) {
      issued += 1;
      continue;
    }
    if (account.weekExhausted === true) continue;
    free += 1;
    if (!ready || ready.has(account.id)) readyCount += 1;
  }
  return { issued, free, ready: readyCount };
}
