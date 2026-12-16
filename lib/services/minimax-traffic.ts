import 'server-only';
import { and, desc, eq, isNotNull, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { accountsAccount, accountsDailyBonus, accountsUsage } from '@/lib/db/schema';
import { ownership, type SessionUser } from '@/lib/auth/rbac';
import { formatShortDate } from '@/lib/format';
import { operationalDayKey, type AccountingReport } from '@/lib/accounts/accounting';
import { shiftDate } from '@/lib/accounts/stats';
import { accountingView, type AccountingView } from '@/lib/services/accounting';
import type { TrafficIssue, TrafficStats } from '@/lib/accounts/traffic';

/**
 * «Текучка» — блок про ПОТОК аккаунтов MultiMax (заказ владельца 23.11,
 * переписан 01.12.2026 по промту КАРМАНА #458).
 *
 * ## Откуда что берётся
 *
 * **Всё из одного источника — леджера `accounts_daily_bonus`** (см.
 * `lib/accounts/accounting.ts`). Раньше блок собирал «потрачено» из трёх
 * пересекающихся групп (выдали / клетку забрал потребитель / вручную владельцем),
 * а «осталось» считалось отдельно — и в одном месте числа расходились с
 * другими. Теперь:
 *
 * | Вопрос | Источник |
 * |---|---|
 * | сколько аккаунтов в системе | список аккаунтов владельца (`accounts_account`) |
 * | сколько потрачено (очки сгорели) | леджер: `spent_at`/`spent_points` |
 * | сколько отдали и по сколько очков | леджер: `handed_at`/`handed_points` |
 * | сколько осталось | леджер: наши клетки без выдачи |
 * | последние 10 выдач | леджер: те же строки выдачи, свежие сверху |
 *
 * Аудит комнат (`secrets_audit`) остаётся для СЛЕДСТВИЯ («кто и когда брал» по
 * тексту), но числа блока он не считает: иначе это был бы второй источник.
 *
 * ## Окно «сегодня»
 *
 * Операционные сутки 05:00 → 05:00 МСК — тот же контур, что у блока
 * «Пул и бонусы». По времени события, а не по московской дате строки: вендорские
 * сутки и наши — разные календари, и забор в 00:00–03:00 МСК попадает в
 * `used_on` следующей даты, хотя по нашим суткам он ещё внутри текущих.
 */

/** Сколько выдач показываем в списке «последние 10». */
const RECENT_LIMIT = 10;

/**
 * Свод блока «Текучка» на текущие операционные сутки.
 *
 * «Всего в системе» считается здесь же: тот же фильтр по владельцу, что у
 * списка аккаунтов на странице, — значит числа не могут разойтись.
 */
export async function trafficStats(
  user: SessionUser,
  now: Date = new Date(),
  view?: AccountingView,
): Promise<TrafficStats> {
  const { report, cells, projectNames } = view ?? (await accountingView(user, now));
  // Окно выдачи — 05:00 → 05:00 МСК. «Выдано сегодня» считается по ЖУРНАЛУ
  // (`accounts_usage`, source='api'), а не по леджеру клеток: с 15.12.2026
  // забора суточной клетки в выдаче нет (решение владельца 14:54), клеток в
  // леджере не появляется, и «выдано» — это факт выдачи аккаунта.
  const windowKey = operationalDayKey(now);
  const [totalRows, recentRows, issuedRows] = await Promise.all([
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(accountsAccount)
      .where(ownership(user, accountsAccount.userId)),
    db
      .select({
        at: accountsDailyBonus.handedAt,
        accountId: accountsDailyBonus.accountId,
        points: accountsDailyBonus.handedPoints,
        projectId: accountsDailyBonus.handedToProjectId,
        cell: accountsDailyBonus.dayNo,
      })
      .from(accountsDailyBonus)
      .where(
        and(
          isNotNull(accountsDailyBonus.handedAt),
          ownership(user, accountsDailyBonus.userId),
        ),
      )
      .orderBy(desc(accountsDailyBonus.handedAt))
      .limit(RECENT_LIMIT),
    db
      .select({
        n: sql<number>`count(*)::int`,
        points: sql<number>`coalesce(sum(${accountsUsage.tokens}), 0)::int`,
      })
      .from(accountsUsage)
      .where(
        and(
          ownership(user, accountsUsage.userId),
          eq(accountsUsage.usedOn, windowKey),
          eq(accountsUsage.source, 'api'),
        ),
      ),
  ]);

  const titles = await accountTitles(
    [...new Set(recentRows.map((row) => row.accountId))],
  );

  const recent: TrafficIssue[] = recentRows.map((row) => ({
    at: row.at ?? '',
    accountId: row.accountId,
    title: titles.get(row.accountId) ?? null,
    // Комната-потребитель = проект, которому мы отдали аккаунт.
    room: row.projectId === null ? null : (projectNames.get(row.projectId) ?? null),
    // Проект и область потребителя знает только аудит (там заголовки
    // X-MiniMax-Project / X-MiniMax-Area) — в леджере их нет, и выдумывать их
    // нельзя: «—» честнее правдоподобного названия.
    project: null,
    area: null,
    points: row.points,
    owner: row.projectId === null,
  }));

  // День отчёта ищем ОДИН раз: четыре одинаковых `find` по `report.days` — это
  // четыре копии одного и того же вопроса («какая строка — сегодняшняя?»).
  const today = report.days.find((day) => day.day === report.today);

  return {
    label: reportLabel(report),
    total: totalRows[0]?.n ?? 0,
    // Выдано потребителям в текущем окне (05:00 → 05:00 МСК) — по журналу.
    issuedToday: issuedRows[0]?.n ?? 0,
    issuedTodayPoints: issuedRows[0]?.points ?? 0,
    spent: today?.spentAccounts ?? 0,
    spentPoints: today?.spentPoints ?? 0,
    handed: today?.handed ?? 0,
    handedPoints: today?.handedPoints ?? 0,
    consumerTaken: today?.consumerClaimed ?? 0,
    manual: manualCount(cells, report),
    // ⚠️ Единицы: раньше сюда клали `inWorkCells` (КЛЕТКИ), а подпись на экране
    // говорила «аккаунтов» — на бою выходило «1 468 аккаунтов в работе» при
    // 181 аккаунте в системе. Теперь все три числа свои: аккаунты, клетки, очки.
    inWorkAccounts: report.balance.inWorkAccounts,
    inWorkCells: report.balance.inWorkCells,
    inWorkPoints: report.balance.inWorkPoints,
    balancePoints: report.balance.points,
    balanceAccounts: report.balance.accounts,
    balanceCells: report.balance.cells,
    balanceFreshPoints: report.balance.freshPoints,
    balanceOlderPoints: report.balance.olderPoints,
    failed: today?.failed ?? 0,
    recent,
  };
}

/** Подпись окна суток: '21.11 → 22.11'. */
function reportLabel(report: AccountingReport): string {
  const today = report.today;
  // Календарный сдвиг на сутки — ОДНО место: `shiftDate` в
  // `lib/accounts/stats.ts` (его же берёт `lib/accounts/rotation.ts`). Своя
  // копия расчёта здесь означала второе место правды: правка сдвига в одном
  // модуле не трогала бы другой, и подпись окна разошлась бы с границей
  // суток, которую считает леджер.
  const to = shiftDate(today, 1);
  return `${formatShortDate(today)} → ${formatShortDate(to)}`;
}

/**
 * Сколько аккаунтов владелец включил вручную (своим программированием).
 *
 * Отдельная цифра рядом с «потрачено»: очки, сгоревшие на программировании
 * владельца, не должны выглядеть как расход комнат-потребителей.
 */
function manualCount(
  cells: readonly { accountId: number; projectId: number | null; handedDay: string | null }[],
  report: AccountingReport,
): number {
  const ids = new Set<number>();
  for (const cell of cells) {
    if (cell.projectId !== null) continue;
    if (cell.handedDay !== report.today) continue;
    ids.add(cell.accountId);
  }
  return ids.size;
}

/** Свои метки аккаунтов по их id — для списка последних выдач. */
async function accountTitles(ids: readonly number[]): Promise<Map<number, string>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: accountsAccount.id, title: accountsAccount.title })
    .from(accountsAccount)
    .where(sql`${accountsAccount.id} in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`);
  return new Map(rows.map((row) => [row.id, row.title]));
}

/** Операционные сутки строки — для тех, кто спрашивает напрямую. */
export { operationalDayKey };
