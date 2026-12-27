/**
 * Чистые правила TokenHarbor, общие для сервера и UI.
 *
 * Здесь нет доступа к базе и `server-only`: модуль можно импортировать из
 * клиентского компонента. Один источник истины для занятости, окна 7 суток,
 * признака «исчерпан» и порядка карточек.
 */

export type TokenHarborExhaustedFields = {
  allowanceExhausted: boolean | null;
  allowanceResetAt: string | null;
  allowanceUsedPct?: number | null;
};

export type TokenHarborSortable = {
  name: string;
  usedAt: string | null;
  windowStartedAt: string | null;
  windowEndsAt: string | null;
  availableAt: string | null;
  allowanceUsedPct: number | null;
  allowanceExhausted: boolean | null;
  allowanceResetAt: string | null;
};

function toMs(value: Date | string | number): number {
  return typeof value === 'number' ? value : new Date(value).getTime();
}

/** Занятость снята: ключ никогда не выдавался или срок занятости прошёл. */
export function isTokenHarborAvailable(
  availableAt: string | null | undefined,
  now: Date | string | number = new Date(),
): boolean {
  if (!availableAt) return true;
  return new Date(availableAt).getTime() <= toMs(now);
}

/** Идёт ли сейчас окно 7 суток + 1 час (по КАРМАНУ). */
export function isTokenHarborWindowActive(
  windowEndsAt: string | null | undefined,
  now: Date | string | number = new Date(),
): boolean {
  if (!windowEndsAt) return false;
  return new Date(windowEndsAt).getTime() > toMs(now);
}

/**
 * Исчерпан ли лимит по последним данным вендора. Если `reset_at` уже прошёл,
 * старые данные больше не считаем исчерпанием: следующий обход уточнит.
 */
export function effectiveTokenHarborExhausted(
  row: TokenHarborExhaustedFields,
  now: Date | string | number = new Date(),
): boolean {
  const marked =
    row.allowanceExhausted === true ||
    (typeof row.allowanceUsedPct === 'number' && row.allowanceUsedPct >= 100);
  if (!marked) return false;
  if (!row.allowanceResetAt) return true;
  return new Date(row.allowanceResetAt).getTime() > toMs(now);
}

/**
 * Порядок карточек:
 * 0 — активированные с остатком (свежие по времени активации выше),
 * 1 — свободные с остатком,
 * 2 — свободные исчерпанные,
 * 3 — активированные исчерпанные (свежие выше).
 * Внутри групп после свежести — больше остатка, затем свободные/занятые,
 * затем имя.
 */
export function sortTokenHarborAccounts<T extends TokenHarborSortable>(
  accounts: readonly T[],
  now: Date | string | number = new Date(),
): T[] {
  const nowMs = toMs(now);
  const rank = (account: T): number => {
    const exhausted = effectiveTokenHarborExhausted(account, nowMs);
    const activated = isTokenHarborWindowActive(account.windowEndsAt, nowMs);
    if (activated) return exhausted ? 3 : 0;
    return exhausted ? 2 : 1;
  };
  const activationTime = (account: T): number => {
    const value = account.usedAt ?? account.windowStartedAt;
    if (!value) return 0;
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) ? ms : 0;
  };

  return [...accounts].sort((a, b) => {
    const aRank = rank(a);
    const bRank = rank(b);
    const rankDiff = aRank - bRank;
    if (rankDiff !== 0) return rankDiff;
    if (aRank === 0 || aRank === 3) {
      const aAt = activationTime(a);
      const bAt = activationTime(b);
      if (aAt !== bAt) return bAt - aAt;
    }
    const aPct = a.allowanceUsedPct ?? 101;
    const bPct = b.allowanceUsedPct ?? 101;
    if (aPct !== bPct) return aPct - bPct;
    const aFree = isTokenHarborAvailable(a.availableAt, nowMs) ? 0 : 1;
    const bFree = isTokenHarborAvailable(b.availableAt, nowMs) ? 0 : 1;
    if (aFree !== bFree) return aFree - bFree;
    const aAt = a.availableAt ? new Date(a.availableAt).getTime() : 0;
    const bAt = b.availableAt ? new Date(b.availableAt).getTime() : 0;
    if (aAt !== bAt) return aAt - bAt;
    return a.name.localeCompare(b.name, 'ru');
  });
}
