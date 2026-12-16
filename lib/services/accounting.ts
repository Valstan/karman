import 'server-only';
import { and, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { accountsDailyBonus, accountsProject } from '@/lib/db/schema';
import { ownership, type SessionUser } from '@/lib/auth/rbac';
import {
  buildAccountingReportFromClassified,
  classifyCell,
  dailyUsageRows,
  foldApiUsageByDay,
  handedProjectRows,
  operationalDayKey,
  type AccountingReport,
  type ApiUsageDay,
  type ClassifiedCell,
  type LedgerCell,
} from '@/lib/accounts/accounting';
import {
  aggregateDailyUsage,
  type DailyUsage,
} from '@/lib/accounts/stats';
import {
  groupUsage,
  isCommonProject,
  summarizeGroups,
  type GroupDayUsage,
  type GroupSummary,
} from '@/lib/accounts/project-groups';

/**
 * Учёт аккаунтов и очков — чтение и запись в ЕДИН источник правды
 * (промт КАРМАНА #458).
 *
 * Источник — леджер `accounts_daily_bonus`. Журнал активаций
 * (`accounts_usage`) остаётся журналом СОБЫТИЙ (он нужен недельной квоте и
 * подсчёту активаций), аудит (`secrets_audit`) — сырой записью для следствия;
 * ни тот, ни другой не считает расход.
 *
 * ## Граница суток
 *
 * День клетки — **операционные сутки 05:00 → 05:00 МСК**, и он ВСЕГДА
 * производный: считается от момента забора (`claimed_at`) единственным
 * правилом `operationalDayKey()`. Отдельной колонки для него нет и не будет:
 * хранить производное значение — значит завести второе место правды, которое
 * разъедется с моментом. Обратной записи истории тоже нет — это решение
 * владельца, а не агента.
 */

/** Клетки леджера в форме, из которой считает канонический отчёт. */
export type AccountingView = {
  /**
   * Канонический отчёт: расход, остаток, ряды суток.
   *
   * **Считается лениво и ОДИН раз:** отчёт нужен не всем читателям снимка
   * (своды по проектам и по суткам берут из него только клетки), а считать
   * его — работа на каждую строку леджера. Пока к отчёту не обратились, он не
   * построен; обратившись — построен один раз и лежит в том же снимке.
   */
  readonly report: AccountingReport;
  /** Разобранные клетки — из них же строятся своды по проектам. */
  cells: ClassifiedCell[];
  /** Название проекта (комнаты) по его id. */
  projectNames: Map<number, string>;
};

/**
 * Канонический отчёт по учёту.
 *
 * Единственное место, откуда берутся расход и остаток: все экраны и выгрузки
 * читают его, поэтому цифры в разных местах обязаны совпадать (проверяется
 * тестом `lib/accounts/accounting.test.ts`).
 *
 * @param user владелец аккаунтов
 * @param now текущий момент (определяет текущие сутки)
 * @param options окно ряда суток: `from`/`to` — ключи суток (включительно)
 */
export async function accountingView(
  user: SessionUser,
  now: Date = new Date(),
  options: { from?: string; to?: string } = {},
): Promise<AccountingView> {
  const rows = await db
    .select({
      id: accountsDailyBonus.id,
      accountId: accountsDailyBonus.accountId,
      cell: accountsDailyBonus.dayNo,
      points: accountsDailyBonus.points,
      claimResult: accountsDailyBonus.claimResult,
      claimedAt: accountsDailyBonus.claimedAt,
      handedAt: accountsDailyBonus.handedAt,
      handedPoints: accountsDailyBonus.handedPoints,
      projectId: accountsDailyBonus.handedToProjectId,
      spentAt: accountsDailyBonus.spentAt,
      spentPoints: accountsDailyBonus.spentPoints,
      spentBy: accountsDailyBonus.spentBy,
    })
    .from(accountsDailyBonus)
    .where(ownership(user, accountsDailyBonus.userId));

  return buildView(rows, now, options);
}

/**
 * Тот же канонический отчёт, но по ВСЕМ владельцам сразу.
 *
 * Нужен там, где счёт идёт не по конкретному владельцу, а по обходу целиком:
 * эндпоинт ежесуточного забора (`POST /api/internal/minimax/daily-bonus`) и его
 * лог. Определения те же самые — просто без фильтра по владельцу, иначе в
 * эндпоинте снова появилось бы второе место правды.
 */
export async function accountingViewAll(
  now: Date = new Date(),
  options: { from?: string; to?: string } = {},
): Promise<AccountingView> {
  const rows = await db
    .select({
      id: accountsDailyBonus.id,
      accountId: accountsDailyBonus.accountId,
      cell: accountsDailyBonus.dayNo,
      points: accountsDailyBonus.points,
      claimResult: accountsDailyBonus.claimResult,
      claimedAt: accountsDailyBonus.claimedAt,
      handedAt: accountsDailyBonus.handedAt,
      handedPoints: accountsDailyBonus.handedPoints,
      projectId: accountsDailyBonus.handedToProjectId,
      spentAt: accountsDailyBonus.spentAt,
      spentPoints: accountsDailyBonus.spentPoints,
      spentBy: accountsDailyBonus.spentBy,
    })
    .from(accountsDailyBonus);

  return buildView(rows, now, options);
}

/** Собрать вид из строк леджера: отчёт + разобранные клетки + названия комнат. */
async function buildView(
  rows: readonly LedgerRow[],
  now: Date,
  options: { from?: string; to?: string },
): Promise<AccountingView> {
  const cells: LedgerCell[] = rows.map((row) => ({
    id: row.id,
    accountId: row.accountId,
    cell: row.cell,
    points: row.points,
    claimResult: row.claimResult,
    claimedAt: row.claimedAt,
    handedAt: row.handedAt,
    handedPoints: row.handedPoints,
    projectId: row.projectId,
    spentAt: row.spentAt,
    spentPoints: row.spentPoints,
    spentBy: row.spentBy,
  }));

  // Разбор клеток — ОДИН раз на снимок: и своды по проектам, и отчёт берут
  // одни и те же разобранные клетки (канон — `classifyCell`).
  const classified = cells.map(classifyCell);

  const projectIds = [
    ...new Set(classified.map((cell) => cell.projectId).filter((id): id is number => id !== null)),
  ];
  const projects = projectIds.length
    ? await db
        .select({ id: accountsProject.id, name: accountsProject.name })
        .from(accountsProject)
        .where(
          sql`${accountsProject.id} in (${sql.join(projectIds.map((id) => sql`${id}`), sql`, `)})`,
        )
    : [];

  // Отчёт — по требованию: до обращения не строится, после — строится один раз.
  let report: AccountingReport | undefined;
  return {
    get report(): AccountingReport {
      report ??= buildAccountingReportFromClassified(classified, now, options);
      return report;
    },
    cells: classified,
    projectNames: new Map(projects.map((project) => [project.id, project.name])),
  };
}

/** Строка леджера в том виде, в каком её читает сервис. */
type LedgerRow = {
  id: number;
  accountId: number;
  cell: number;
  points: number;
  claimResult: number;
  claimedAt: string;
  handedAt: string | null;
  handedPoints: number | null;
  projectId: number | null;
  spentAt: string | null;
  spentPoints: number | null;
  spentBy: string | null;
};

/**
 * Отметить, что очки клетки СГОРЕЛИ.
 *
 * **Это и есть фактический расход** — единственный его источник. До 01.12
 * списание не писалось нигде: вендор остаток очков не отдаёт, поэтому
 * «сколько очков потребитель реально израсходовал» узнать нельзя, но «клетка
 * сгорела» — можно, и именно это мы теперь пишем.
 *
 * Правила (явные, чтобы не гадать):
 *
 * - `by: 'consumer'` — потребитель работал на аккаунте: сгорела клетка, которую
 *   **мы отдали** (последняя отданная и ещё не сгоревшая);
 * - `by: 'owner'` — владелец сам включил аккаунт на программирование: сгорела
 *   наша клетка, которую мы забрали, но не отдавали.
 *
 * Идемпотентно: клетка, уже помеченная сгоревшей, не помечается снова.
 *
 * @returns true — сгорание записано; false — нечего было помечать.
 */
export async function markCellSpent(params: {
  accountId: number;
  /** Кто сжёг. */
  by: 'consumer' | 'owner';
  /** Когда сгорело (ISO). */
  at?: Date;
  /** id проекта-комнаты, если расход идёт на неё. */
  projectId?: number | null;
}): Promise<boolean> {
  const at = params.at ?? new Date();
  const by = params.by;

  // Клетка, которую МЫ отдали КОМНАТЕ и которая ещё не сгорела.
  //
  // Именно комнате: потребитель получает аккаунт только через выдачу комнате
  // (`handed_to_project_id` — id комнаты), а выдача владельцу его кнопкой —
  // это другая история, и её сгорание помечает владелец (`by: 'owner'`).
  const [handed] = await db
    .select({
      id: accountsDailyBonus.id,
      points: accountsDailyBonus.points,
      handedPoints: accountsDailyBonus.handedPoints,
      projectId: accountsDailyBonus.handedToProjectId,
    })
    .from(accountsDailyBonus)
    .where(
      and(
        eq(accountsDailyBonus.accountId, params.accountId),
        isNotNull(accountsDailyBonus.handedAt),
        isNotNull(accountsDailyBonus.handedToProjectId),
        isNull(accountsDailyBonus.spentAt),
      ),
    )
    .orderBy(desc(accountsDailyBonus.handedAt))
    .limit(1);

  // Клетка, которую мы забрали и НЕ отдали комнате (владелец сжёг её сам).
  const [ours] = await db
    .select({
      id: accountsDailyBonus.id,
      points: accountsDailyBonus.points,
      handedPoints: accountsDailyBonus.handedPoints,
      projectId: accountsDailyBonus.handedToProjectId,
    })
    .from(accountsDailyBonus)
    .where(
      and(
        eq(accountsDailyBonus.accountId, params.accountId),
        eq(accountsDailyBonus.claimResult, 1),
        isNull(accountsDailyBonus.handedToProjectId),
        isNull(accountsDailyBonus.spentAt),
      ),
    )
    .orderBy(desc(accountsDailyBonus.claimedAt))
    .limit(1);

  // Потребитель жёг выданную клетку; владелец — свою (нашу, но не выданную).
  const target = by === 'consumer' ? handed : ours;
  if (!target) return false;

  await db
    .update(accountsDailyBonus)
    .set({
      spentAt: at.toISOString(),
      // Сколько сгорело: номинал клетки, который она несла (у выданной —
      // ровно то, что отдали; у своей — номинал клетки).
      spentPoints: target.handedPoints ?? target.points,
      spentBy: by,
    })
    .where(eq(accountsDailyBonus.id, target.id));
  return true;
}

/**
 * Ключ операционных суток для момента — тонкая обёртка над каноном.
 *
 * Существует, чтобы сервисы не импортировали правило напрямую из
 * `lib/accounts/accounting.ts` и не заводили копию.
 */
export { operationalDayKey };

/**
 * Свод по проектам за всё время — из снимка леджера.
 *
 * Чистая функция: клетки уже разобраны, названия комнат уже принесены. БД не
 * трогает — потому и «снимок» можно взять ОДИН на страницу и переиспользовать
 * сколько угодно раз.
 */
export function projectUsageFromView(view: AccountingView): GroupSummary[] {
  return summarizeGroups(projectUsageByDayFromView(view));
}

/** Свод по проектам по суткам — из снимка леджера. */
export function projectUsageByDayFromView(view: AccountingView): GroupDayUsage[] {
  const name = (id: number) => view.projectNames.get(id) ?? null;
  return groupUsage(handedProjectRows(view.cells, name), { shareCommon: true });
}

/**
 * Расход по запросам проектов по суткам — из снимка леджера.
 *
 * Только то, что ушло комнатам-потребителям (у владельца — это его
 * программирование, и в блоке «волны проектов» его нет).
 */
export function apiUsageByDayFromView(view: AccountingView): ApiUsageDay[] {
  const name = (id: number) => view.projectNames.get(id) ?? null;
  const rows = handedProjectRows(view.cells, name).filter(
    (row) => row.projectId !== null && !isCommonProject(row.projectName),
  );
  return foldApiUsageByDay(groupUsage(rows, { shareCommon: false }));
}

/**
 * Суммы по суткам — из снимка леджера.
 *
 * Сколько аккаунтов выдали, сколько разных проектов задействовано и сколько
 * очков ушло.
 */
export function dailyUsageFromView(view: AccountingView): DailyUsage[] {
  const name = (id: number) => view.projectNames.get(id) ?? null;
  return aggregateDailyUsage(dailyUsageRows(view.cells, name));
}

/**
 * Свод по проектам за всё время — из леджера.
 *
 * `view` — готовый снимок леджера: если он есть, леджер НЕ читается заново.
 * Так страница «Минимакс» берёт ОДИН снимок на все шесть сводов вместо
 * шести полных проходов по таблице.
 */
export async function ledgerProjectUsage(
  user: SessionUser,
  now: Date = new Date(),
  view?: AccountingView,
): Promise<GroupSummary[]> {
  return projectUsageFromView(view ?? (await accountingView(user, now)));
}

/** Свод по проектам по суткам — из леджера (или из готового снимка). */
export async function ledgerProjectUsageByDay(
  user: SessionUser,
  now: Date = new Date(),
  view?: AccountingView,
): Promise<GroupDayUsage[]> {
  return projectUsageByDayFromView(view ?? (await accountingView(user, now)));
}

/**
 * Расход по запросам проектов по суткам — из леджера (или из готового снимка).
 *
 * Только то, что ушло комнатам-потребителям (у владельца — это его
 * программирование, и в блоке «волны проектов» его нет).
 */
export async function ledgerApiUsageByDay(
  user: SessionUser,
  now: Date = new Date(),
  view?: AccountingView,
): Promise<ApiUsageDay[]> {
  return apiUsageByDayFromView(view ?? (await accountingView(user, now)));
}

/**
 * Суммы по суткам — из леджера (или из готового снимка).
 *
 * Сколько аккаунтов выдали, сколько разных проектов задействовано и сколько
 * очков ушло.
 */
export async function ledgerDailyUsage(
  user: SessionUser,
  now: Date = new Date(),
  view?: AccountingView,
): Promise<DailyUsage[]> {
  return dailyUsageFromView(view ?? (await accountingView(user, now)));
}
