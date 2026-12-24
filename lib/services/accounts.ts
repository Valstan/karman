import 'server-only';
import { and, asc, desc, eq, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { db } from '@/lib/db/client';
import {
  accountsAccount,
  accountsDailyBonus,
  accountsProject,
  accountsUsage,
} from '@/lib/db/schema';
import { ownership, type SessionUser } from '@/lib/auth/rbac';
import { decryptSecret, encryptSecret } from '@/lib/secrets/crypto';
import { isUniqueViolation } from '@/lib/db/pg-error';
import { defaultAccountTitle } from '@/lib/accounts/import';
import { type DailyUsage } from '@/lib/accounts/stats';
import {
  availableAt,
  bonusOursByClaimResult,
  isSpent,
  moscowToday,
  sortAccounts,
  type AccountRotationRow,
} from '@/lib/accounts/rotation';
import { operationalDayKey } from '@/lib/accounts/accounting';
import {
  type GroupDayUsage,
  type GroupSummary,
} from '@/lib/accounts/project-groups';
import {
  apiUsageByDayFromView,
  dailyUsageFromView,
  ledgerApiUsageByDay,
  ledgerDailyUsage,
  ledgerProjectUsage,
  ledgerProjectUsageByDay,
  markCellSpent,
  projectUsageByDayFromView,
  projectUsageFromView,
  type AccountingView,
} from '@/lib/services/accounting';
import type { ApiUsageDay as AccountingApiUsageDay } from '@/lib/accounts/accounting';

// Типы свода журнала — наружу из сервиса: их читают клиентские блоки статистики.
export type { GroupDayUsage, GroupSummary };
import {
  isFreshPanelState,
  markPanelStatesClaimed,
  readPanelStates,
  type PanelState,
} from '@/lib/accounts/panel-state';
import { OWNER_TIMEZONE, panelClaimable } from '@/lib/minimax/panel';
import {
  WEEKLY_ACTIVATION_LIMIT,
  pointsForIndex,
  weeklyQuota,
  type WeeklyCheckIn,
  type WeeklyQuota,
} from '@/lib/accounts/weekly';
import type {
  AccountActivateInput,
  AccountCreateInput,
  AccountUpdateInput,
  ProjectCreateInput,
} from '@/lib/validation/account';

/**
 * Мультиаккаунт: список аккаунтов, «тушение» на 10 часов и учёт проектов.
 *
 * Правило владельца (04.11, уточнено 07.11 и 08.11): активация гасит аккаунт
 * на СВОИ 10 ЧАСОВ — от момента активации, а не до полуночи по календарю. Каждый
 * аккаунт отсчитывает своё время, поэтому список «оживает» по мере истечения
 * окон. Ночной задачи нет: доступность считается при чтении.
 *
 * Неделя (заказ владельца 07.11): недельная квота аккаунта — 7 активаций, и
 * неделя у каждого своя (7 дней от первого использования, как устроено окно
 * MiniMax). См. `lib/accounts/weekly.ts`.
 *
 * Пароль — шифротекст AES-256-GCM с AAD от id аккаунта (нельзя переставить
 * шифротекст между строками). Ключ — тот же мастер-ключ, что у vault.
 */

/** AAD пароля: привязывает шифротекст к конкретному аккаунту. */
export function accountPasswordAad(accountId: number): string {
  return `accounts:account:${accountId}:password`;
}

export type AccountListItem = AccountRotationRow & {
  /** Израсходован ли аккаунт (окно простоя не истекло) — строка гаснет. */
  spent: boolean;
  /** Когда аккаунт снова свободен (ISO) или null — если не активировался ни разу. */
  availableAt: string | null;
  /** Сколько осталось до освобождения (мс) — для обратного отсчёта в UI. */
  remainingMs: number;
  /** Сколько сессий активации у аккаунта за всю историю (заказ владельца 05.11). */
  activations: number;
  /** Сколько токенов на них ушло суммарно — по всем активациям, не только за последнюю. */
  totalTokens: number;
  /**
   * Недельная квота аккаунта (заказ владельца 07.11): неделя у аккаунта своя —
   * 7 дней от его ПЕРВОГО использования (окно MiniMax). По ней считается, какой
   * номер у следующей активации и сколько очков за неё положено.
   */
  week: WeeklyQuota;
  /** Номер активации, записанный за сегодняшний чек-ин (если он был). */
  weekTodayIndex: number | null;
};

export type ProjectListItem = {
  id: number;
  name: string;
  createdAt: string;
};

/** Колонки аккаунта для списка: общие для всего списка и для одного аккаунта. */
const accountColumns = {
  id: accountsAccount.id,
  title: accountsAccount.title,
  email: accountsAccount.email,
  usedOn: accountsAccount.usedOn,
  usedAt: accountsAccount.usedAt,
  releasedAt: accountsAccount.releasedAt,
  projectId: accountsAccount.usedProjectId,
  projectName: accountsProject.name,
  lastTokens: accountsAccount.lastTokens,
};

/**
 * Строка списка: аккаунт + состояние окна простоя + недельная квота.
 */
function toListItem(
  row: AccountRotationRow,
  now: Date,
  stats?: { activations: number; tokens: number },
  week?: WeeklyQuota,
  weekTodayIndex: number | null = null,
): AccountListItem {
  const free = availableAt(row.usedAt, row.releasedAt);
  return {
    ...row,
    spent: isSpent(row, now),
    availableAt: free,
    remainingMs: free ? Math.max(0, new Date(free).getTime() - now.getTime()) : 0,
    activations: stats?.activations ?? 0,
    totalTokens: stats?.tokens ?? 0,
    week: week ?? weeklyQuota([], moscowToday(now)),
    weekTodayIndex,
  };
}

/**
 * Панель MiniMax в строке аккаунта — только свежий ответ.
 *
 * Протухший ответ панели — это «не знаю», а не «очков нет»: иначе аккаунт,
 * у которого очки давно появились, навсегда остался бы вне оборота (ровно та
 * беда, которую чинит заказ владельца 16.11). Поэтому свежесть решает всё:
 * ответ старше получаса не попадает в строку вовсе.
 */
function panelFields(
  panel: PanelState | undefined,
  now: Date,
): Pick<
  AccountRotationRow,
  'panelStatus' | 'panelPoints' | 'panelCellNo' | 'panelCheckedAt'
> {
  if (!isFreshPanelState(panel, now)) {
    return { panelStatus: null, panelPoints: null, panelCellNo: null, panelCheckedAt: null };
  }
  return {
    panelStatus: panel!.status,
    panelPoints: panel!.points,
    panelCellNo: panel!.cell_no,
    panelCheckedAt: panel!.checked_at,
  };
}

/**
 * Очки следующей активации: правда — по нашему забору, панель — только если мы
 * сегодня ещё не забирали.
 *
 * Панель остатка НЕ показывает (`points` клетки — её номинал, а не «сколько
 * осталось»), поэтому очки определяет то, кто забрал клетку:
 *
 * - забрали мы → очки наши и свежие → номинал клетки из леджера;
 * - забрал потребитель → очки потрачены → ноль;
 * - забора ещё не было → панель: «очки есть» → номинал; «забрано» → ноль;
 * - панели нет → считаем по недельной квоте, как раньше.
 */
function pointsNext(
  row: {
    usedAt: string | null;
    panelStatus?: number | null;
    bonusOurs?: boolean | null;
    bonusPoints?: number | null;
  },
  panel: PanelState | undefined,
  quota: WeeklyQuota | undefined,
  now: Date,
): number {
  if (row.bonusOurs === true) return row.bonusPoints ?? 0;
  if (row.bonusOurs === false) return 0;
  if (panel && isFreshPanelState(panel, now)) {
    if (panelClaimable(panel.status)) return panel.points ?? 0;
    return 0;
  }
  if (isSpent(row, now)) return 0;
  return quota?.pointsToday ?? 0;
}

/**
 * Чек-ины аккаунтов из журнала: московская дата и (если есть) подтверждённый
 * владельцем номер активации.
 *
 * Журнал — единственный источник: у аккаунта хранится только ПОСЛЕДНЯЯ
 * активация, а недельная квота считается по всей его истории.
 */
async function accountCheckIns(
  user: SessionUser,
  accountId?: number,
): Promise<Map<number, WeeklyCheckIn[]>> {
  const rows = await db
    .select({
      accountId: accountsUsage.accountId,
      usedOn: accountsUsage.usedOn,
      activationIndex: accountsUsage.activationIndex,
      // Источник и момент активации: по ним видно ручную активацию владельца
      // (заказ владельца 19.11, ночь) — она убирает аккаунт из счётчика.
      source: accountsUsage.source,
      createdAt: accountsUsage.createdAt,
    })
    .from(accountsUsage)
    .where(
      accountId === undefined
        ? ownership(user, accountsUsage.userId)
        : and(ownership(user, accountsUsage.userId), eq(accountsUsage.accountId, accountId)),
    );
  const byAccount = new Map<number, WeeklyCheckIn[]>();
  for (const row of rows) {
    const list = byAccount.get(row.accountId) ?? [];
    list.push({
      date: row.usedOn,
      index: row.activationIndex,
      source: row.source === 'owner' ? 'owner' : 'api',
      createdAt: row.createdAt,
    });
    byAccount.set(row.accountId, list);
  }
  return byAccount;
}

/**
 * Забрали ли сегодняшнюю клетку МЫ (null — судить не по чему).
 *
 * Правило живёт в `bonusOursByClaimResult` (`lib/accounts/rotation.ts`) — там
 * оно чистое и покрыто юнит-гейтом. Здесь — только вызов.
 *
 * **Почему не «остаток очков»:** панель остатка НЕ показывает — `points` клетки
 * это её НОМИНАЛ (400 или 1000), а не «сколько осталось» (живая проверка 18.11:
 * у аккаунта с давно потраченными очками панель отвечает `points: 1000,
 * bonus_points: 0`). Поэтому «очки ли» по панели не определить, и не нужно:
 * свежесть очков определяет, кто забрал клетку.
 */
function bonusOurs(claimResult: number | null): boolean | null {
  return bonusOursByClaimResult(claimResult);
}

/**
 * Недельная квота по аккаунтам: состояние + был ли сегодня чек-ин + номер,
 * записанный за сегодняшний чек-ин.
 */
function weekStates(
  checkIns: Map<number, WeeklyCheckIn[]>,
  today: string,
): Map<number, { week: WeeklyQuota; checkedInToday: boolean; todayIndex: number | null }> {
  const states = new Map<number, { week: WeeklyQuota; checkedInToday: boolean; todayIndex: number | null }>();
  for (const [accountId, list] of checkIns) {
    const todayCheckIn = list.find((c) => c.date === today);
    states.set(accountId, {
      week: weeklyQuota(list, today),
      checkedInToday: todayCheckIn !== undefined,
      todayIndex: todayCheckIn?.index ?? null,
    });
  }
  return states;
}

/**
 * Сколько сессий активации у аккаунта и сколько на них токенов — по журналу
 * `accounts_usage` (заказ владельца 05.11: «сколько раз он был активирован»).
 *
 * Считается по журналу, а не по текущему состоянию аккаунта: у аккаунта хранится
 * только ПОСЛЕДНЯЯ активация, а рейтинг и строка аккаунта нуждаются во всей
 * истории.
 */
async function accountUsageStats(
  user: SessionUser,
  accountId?: number,
): Promise<Map<number, { activations: number; tokens: number }>> {
  const rows = await db
    .select({
      accountId: accountsUsage.accountId,
      activations: sql<number>`count(*)::int`,
      tokens: sql<number>`coalesce(sum(${accountsUsage.tokens}), 0)::int`,
    })
    .from(accountsUsage)
    .where(
      accountId === undefined
        ? ownership(user, accountsUsage.userId)
        : and(ownership(user, accountsUsage.userId), eq(accountsUsage.accountId, accountId)),
    )
    .groupBy(accountsUsage.accountId);
  return new Map(rows.map((row) => [row.accountId, { activations: row.activations, tokens: row.tokens }]));
}

/**
 * Последняя ручная активация владельцем (ISO) или null.
 *
 * Заказ владельца 19.11 (ночь): «если вручную активированы мною, то они тоже из
 * счётчика убираются до следующих суток, которые у нас начинаются в 5 утра по
 * Москве». То есть пока ручная активация позже последнего забора — аккаунт из
 * счётчика убран (его очки — владельца).
 */
function lastOwnerActivation(checkIns: WeeklyCheckIn[]): string | null {
  let latest: string | null = null;
  for (const checkIn of checkIns) {
    if (checkIn.source !== 'owner' || !checkIn.createdAt) continue;
    if (latest === null || checkIn.createdAt > latest) latest = checkIn.createdAt;
  }
  return latest;
}

/**
 * День леджера бонусов — операционные сутки (05:00 → 05:00 МСК).
 *
 * ## Что было сломано
 *
 * Правило «клетка бонуса живёт по операционным суткам» было написано в модуле
 * ДВАЖДЫ: список аккаунтов (`listAccounts`) брал день как
 * `moscowToday(operationalDayStart(now))`, а один аккаунт по id (`listAccount` —
 * всплывающее окно) — как `moscowToday(now)`, то есть по КАЛЕНДАРНОЙ дате.
 *
 * Между 00:00 и 05:00 МСК календарная дата уже новая, а наши сутки — ещё
 * вчерашние, и единственная свежая клетка лежит в леджере за вчера (забор в
 * 05:00 МСК). В ночном окне всплывающее окно читало пустую строку:
 *
 * - `bonusOurs` — null вместо true («клетку забрали мы»);
 * - `isSpent` — уходил в ветку «панель сказала „забрано“» и помечал аккаунт
 *   СОЖЖЁННЫМ, тогда как список в тот же момент отдавал его свободным.
 *
 * Панель и всплывающее окно показывали РАЗНОЕ про один и тот же аккаунт —
 * ровно тот класс расхождения, который в проекте запрещён.
 *
 * ## Где живёт правило
 *
 * Само правило суток объявлено ОДИН раз — `operationalDayKey()`
 * (`lib/accounts/accounting.ts`). Здесь живёт ВЫБОР, какой день читать в леджере
 * бонусов: он одинаков для обеих строк аккаунта, и обе берут его отсюда.
 */
function bonusCellDay(now: Date): string {
  return operationalDayKey(now);
}

/**
 * Остаток очков по нашему леджеру бонусов за московские сутки (заказ владельца
 * 18.11): сколько очков лежало на аккаунте при последней нашей проверке.
 *
 * Нужен строке списка, чтобы отличить «очки забрал наш утренний обход — ждут
 * потребителя» от «очки забрал потребитель — по аккаунту работают»: у забранной
 * клетки панель отдаёт остаток, а не номинал, и без леджера эти случаи неразличимы.
 *
 * `today` — день леджера, см. `bonusCellDay`.
 */
async function dailyBonusStates(
  userId: number,
  today: string,
  accountId?: number,
): Promise<
  Map<
    number,
    {
      remaining: number | null;
      points: number | null;
      dayNo: number | null;
      claimResult: number | null;
      handedAt: string | null;
      claimedAt: string | null;
    }
  >
> {
  const rows = await db
    .select({
      accountId: accountsDailyBonus.accountId,
      remaining: accountsDailyBonus.remaining,
      points: accountsDailyBonus.points,
      dayNo: accountsDailyBonus.dayNo,
      claimResult: accountsDailyBonus.claimResult,
      handedAt: accountsDailyBonus.handedAt,
      // Когда забрали (05:00 МСК): сравнением с ручной активацией понимаем, что
      // аккаунт занят до следующего забора.
      claimedAt: accountsDailyBonus.claimedAt,
    })
    .from(accountsDailyBonus)
    .where(
      accountId === undefined
        ? and(eq(accountsDailyBonus.userId, userId), eq(accountsDailyBonus.usedOn, today))
        : and(
            eq(accountsDailyBonus.userId, userId),
            eq(accountsDailyBonus.usedOn, today),
            eq(accountsDailyBonus.accountId, accountId),
          ),
    );
  const out = new Map<
    number,
    {
      remaining: number | null;
      points: number | null;
      dayNo: number | null;
      claimResult: number | null;
      handedAt: string | null;
      claimedAt: string | null;
    }
  >();
  for (const row of rows) {
    out.set(row.accountId, {
      remaining: row.remaining,
      points: row.points,
      dayNo: row.dayNo,
      claimResult: row.claimResult,
      handedAt: row.handedAt,
      claimedAt: row.claimedAt,
    });
  }
  return out;
}

/**
 * Все аккаунты пользователя в порядке «доступные сверху, израсходованные снизу».
 *
 * `timezoneId` — пояс, по которому берётся ответ панели MiniMax: у панели
 * владельца (Europe/Moscow) и у панели проекта (UTC) «сегодня» — разные дни в
 * ночном окне между 00:00 и 03:00 МСК. По умолчанию — пояс владельца.
 */
export async function listAccounts(
  user: SessionUser,
  now: Date = new Date(),
  options: { timezoneId?: string } = {},
): Promise<AccountListItem[]> {
  const today = moscowToday(now);
  // Клетка бонуса живёт по ОПЕРАЦИОННЫМ суткам (05:00 → 05:00 МСК): забор в 05:00
  // пишет строки за сутки, которые начались в 05:00. Между 00:00 и 05:00 МСК
  // календарная дата уже новая, а наши сутки — ещё вчерашние, и леджер за вчера
  // единственный, где лежит свежий забор. Смотрим по операционным суткам — иначе
  // ночью (00:00–05:00) список теряет клетку вендора: приоритет тысячных и
  // «кто забрал клетку» молча выключались бы на пять часов.
  //
  // День берётся из `bonusCellDay` — тем же, что и в `listAccount`: одна строка
  // аккаунта не может читаться двумя разными правилами (было: список — по
  // операционным суткам, окно — по календарной дате).
  const bonusDay = bonusCellDay(now);
  const timezoneId = options.timezoneId ?? OWNER_TIMEZONE;
  const [rows, stats, checkIns, panelStates, bonusStates] = await Promise.all([
    db
      .select(accountColumns)
      .from(accountsAccount)
      .leftJoin(accountsProject, eq(accountsAccount.usedProjectId, accountsProject.id))
      .where(ownership(user, accountsAccount.userId)),
    accountUsageStats(user),
    accountCheckIns(user),
    readPanelStates(user.id, timezoneId),
    dailyBonusStates(user.id, bonusDay),
  ]);
  const states = weekStates(checkIns, today);
  const enriched = rows.map((row) => {
    const state = states.get(row.id);
    const panel = panelStates.get(row.id);
    const withPanel = { ...row, ...panelFields(panel, now) };
    // Наш забор сегодня: клетка, её номинал и — главное — забрали ли её МЫ.
    const bonus = bonusStates.get(row.id) ?? null;
    const bonusOursValue = bonusOurs(bonus?.claimResult ?? null);
    const bonusPointsValue = bonus?.points ?? null;
    const withBonus = {
      ...withPanel,
      bonusRemaining: bonus?.remaining ?? null,
      bonusPoints: bonusPointsValue,
      bonusDayNo: bonus?.dayNo ?? null,
      bonusOurs: bonusOursValue,
      bonusHandedAt: bonus?.handedAt ?? null,
      bonusClaimedAt: bonus?.claimedAt ?? null,
    };
    return {
      ...withBonus,
      // Последняя ручная активация владельцем: такой аккаунт уходит из счётчика
      // до следующего забора (заказ владельца 19.11, ночь).
      ownerUsedAt: lastOwnerActivation(checkIns.get(row.id) ?? []),
      weekUsed: state?.week.used ?? 0,
      weekExhausted: state?.week.exhausted ?? false,
      // Чек-ин за сегодня уже был → сегодняшнего бонуса у аккаунта нет, и в
      // верхний слот он не попадает (заказ владельца 08.11).
      weekCheckedInToday: state?.checkedInToday ?? false,
      // Очки следующей активации и расстояние до бонусной клетки — по ним
      // выбирается, кого активировать (заказ владельца 11.11).
      // Панель ответила — верим ей (заказ владельца 16.11); иначе считаем по
      // недельной квоте, а сожжённый бонус (ночной сброс после активации ещё
      // не наступил) даёт ноль.
      weekPointsNext: pointsNext(withBonus, panel, state?.week, now),
      weekDaysToBonus: state?.week.daysToBonus ?? WEEKLY_ACTIVATION_LIMIT,
      weekStreak: state?.week.streak ?? 0,
    };
  });
  return sortAccounts(enriched, now).map((row) => {
    const state = states.get(row.id);
    return toListItem(
      row,
      now,
      stats.get(row.id),
      state?.week,
      state?.todayIndex ?? null,
    );
  });
}

/**
 * Один аккаунт по id — та же строка списка, что и в разделе (для всплывающего
 * окна). Чужой аккаунт или несуществующий — null.
 *
 * «Та же строка» — это контракт, а не пожелание: все правила строки (в том числе
 * день леджера бонусов, `bonusCellDay`) берутся теми же, что и в `listAccounts`.
 * Раньше копия правила разъехалась: список читал клетку бонуса по операционным
 * суткам, а это окно — по календарной дате, и между 00:00 и 05:00 МСК окно и
 * панель показывали разное про один и тот же аккаунт.
 */
export async function listAccount(
  user: SessionUser,
  accountId: number,
  now: Date = new Date(),
  options: { timezoneId?: string } = {},
): Promise<AccountListItem | null> {
  const today = moscowToday(now);
  const timezoneId = options.timezoneId ?? OWNER_TIMEZONE;
  const [row] = await db
    .select(accountColumns)
    .from(accountsAccount)
    .leftJoin(accountsProject, eq(accountsAccount.usedProjectId, accountsProject.id))
    .where(and(eq(accountsAccount.id, accountId), ownership(user, accountsAccount.userId)))
    .limit(1);
  if (!row) return null;
  const [stats, checkIns, panelStates, bonusStates] = await Promise.all([
    accountUsageStats(user, accountId),
    accountCheckIns(user, accountId),
    readPanelStates(user.id, timezoneId, [accountId]),
    dailyBonusStates(user.id, bonusCellDay(now), accountId),
  ]);
  const state = weekStates(checkIns, today).get(accountId);
  const panel = panelStates.get(accountId);
  const withPanel = { ...row, ...panelFields(panel, now) };
  const bonus = bonusStates.get(accountId) ?? null;
  const withBonus = {
    ...withPanel,
    bonusRemaining: bonus?.remaining ?? null,
    bonusPoints: bonus?.points ?? null,
    bonusDayNo: bonus?.dayNo ?? null,
    bonusOurs: bonusOurs(bonus?.claimResult ?? null),
    bonusHandedAt: bonus?.handedAt ?? null,
    bonusClaimedAt: bonus?.claimedAt ?? null,
  };
  return toListItem(
    {
      ...withBonus,
      // Последняя ручная активация владельцем (см. listAccounts) — тот же признак.
      ownerUsedAt: lastOwnerActivation(checkIns.get(accountId) ?? []),
      weekUsed: state?.week.used ?? 0,
      weekExhausted: state?.week.exhausted ?? false,
      weekCheckedInToday: state?.checkedInToday ?? false,
      // Панель ответила — верим ей (заказ владельца 16.11); иначе считаем по
      // недельной квоте, а сожжённый бонус даёт ноль.
      weekPointsNext: pointsNext(withBonus, panel, state?.week, now),
      weekDaysToBonus: state?.week.daysToBonus ?? WEEKLY_ACTIVATION_LIMIT,
      weekStreak: state?.week.streak ?? 0,
    },
    now,
    stats.get(accountId),
    state?.week,
    state?.todayIndex ?? null,
  );
}

/**
 * Создаёт аккаунт. Пароль шифруется с AAD от id, поэтому insert и шифрование
 * идут в одной транзакции (insert плейсхолдера → update) — как у карточек
 * секретов.
 */
export async function createAccount(user: SessionUser, input: AccountCreateInput): Promise<number> {
  return db.transaction(async (tx) => {
    const [created] = await tx
      .insert(accountsAccount)
      .values({
        userId: user.id,
        title: input.title,
        email: input.email,
        passwordCt: '',
        passwordIv: '',
        passwordTag: '',
      })
      .returning({ id: accountsAccount.id });
    const id = created!.id;
    const enc = encryptSecret(input.password, accountPasswordAad(id));
    await tx
      .update(accountsAccount)
      .set({ passwordCt: enc.ciphertext, passwordIv: enc.iv, passwordTag: enc.authTag })
      .where(eq(accountsAccount.id, id));
    return id;
  });
}

/**
 * Правило владения аккаунтом — ОДНО место (промт КАРМАНА #1102).
 *
 * «Аккаунт мой» — это `accounts_account.user_id = мой id`. Правило было написано
 * в проекте в ДВУХ видах: предварительным SELECT'ом (`ownedAccount`) и
 * предикатом `eq(accountsAccount.id, id)` в UPDATE и DELETE. Два вида — две
 * копии одного решения: правка одной не трогала вторую, а читающий человек
 * видел два написания одного правила и не мог решить, какое правильное.
 *
 * Проверка владения живёт В ПРЕДИКАТЕ запроса, а не предварительным SELECT:
 * иначе между проверкой и записью успевает измениться владелец аккаунта, и
 * правка уезжает в чужую строку. Соседние домены (`credits.ts`,
 * `payments.ts`, `documents.ts`) так и сделаны.
 */
export function myAccount(user: SessionUser, accountId: number | PgColumn): SQL {
  // `and` отдаёт `undefined`, только если НИ ОДНО условие не задано, — а здесь
  // оба заданы всегда.
  return and(eq(accountsAccount.id, accountId), ownership(user, accountsAccount.userId))!;
}

/**
 * Есть ли такой аккаунт и он мой — тем же правилом, что и обычная правка.
 *
 * Отдельный ответ на вопрос «а существует ли он вообще» нужен правке на ПУСТОМ
 * патче: там нечего менять, и «нечего менять» — не то же самое, что «аккаунта
 * нет» (правда была бы о поле, а не об аккаунте).
 */
export async function accountExists(user: SessionUser, id: number): Promise<boolean> {
  const rows = await db
    .select({ id: accountsAccount.id })
    .from(accountsAccount)
    .where(myAccount(user, id))
    .limit(1);
  return rows.length > 0;
}

/** Аккаунт пользователя (id + строка) или null, если чужой/нет. */
async function ownedAccount(
  user: SessionUser,
  accountId: number,
): Promise<{ id: number; email: string } | null> {
  const [row] = await db
    .select({ id: accountsAccount.id, email: accountsAccount.email })
    .from(accountsAccount)
    .where(and(eq(accountsAccount.id, accountId), ownership(user, accountsAccount.userId)))
    .limit(1);
  return row ?? null;
}

export async function updateAccount(user: SessionUser, input: AccountUpdateInput): Promise<boolean> {
  const patch: Partial<typeof accountsAccount.$inferInsert> = {};
  if (input.title !== undefined) patch.title = input.title;
  if (input.email !== undefined) patch.email = input.email;
  if (input.password !== undefined) {
    const enc = encryptSecret(input.password, accountPasswordAad(input.id));
    patch.passwordCt = enc.ciphertext;
    patch.passwordIv = enc.iv;
    patch.passwordTag = enc.authTag;
  }
  // Проект аккаунта можно переключить (04.11: «может быть, изменить проект»).
  // Он должен принадлежать владельцу — иначе аккаунт уедет на чужой id.
  if (input.projectId !== undefined) {
    if (input.projectId === null) {
      patch.usedProjectId = null;
    } else {
      const [project] = await db
        .select({ id: accountsProject.id })
        .from(accountsProject)
        .where(and(eq(accountsProject.id, input.projectId), ownership(user, accountsProject.userId)))
        .limit(1);
      if (!project) return false;
      patch.usedProjectId = project.id;
    }
  }
  if (Object.keys(patch).length === 0) {
    // Менять нечего — но это НЕ значит «аккаунта нет». Аккаунт есть, и он мой:
    // пустой патч приходит, когда править нечего (форма шлёт все поля, но вызов
    // может прийти и напрямую). Проверка владения — та же, что и у обычной
    // правки.
    return await accountExists(user, input.id);
  }
  // Владение — В ПРЕДИКАТЕ, а не предварительным SELECT: иначе между проверкой
  // и записью успевает измениться владелец аккаунта. И число задетых строк
  // смотрится явно: раньше правка возвращала «да» даже тогда, когда UPDATE
  // не задел НИ ОДНОЙ строки (строку успели удалить), — и человек видел
  // «сохранено» при записи, которой не было.
  const result = await db
    .update(accountsAccount)
    .set(patch)
    .where(myAccount(user, input.id))
    .returning({ id: accountsAccount.id });
  return result.length > 0;
}

export async function deleteAccount(user: SessionUser, accountId: number): Promise<boolean> {
  // Владение — В ПРЕДИКАТЕ, а не предварительным SELECT (см. `myAccount`).
  // Число задетых строк смотрится явно: раньше удаление возвращало «да» даже
  // тогда, когда DELETE не задел ни одной строки.
  const result = await db
    .delete(accountsAccount)
    .where(myAccount(user, accountId))
    .returning({ id: accountsAccount.id });
  return result.length > 0;
}

/**
 * Активация аккаунта: гасит его ДО НОЧНОГО СБРОСА у MiniMax — суточный
 * бонус сожжён, и до сброса аккаунт ни проекту не отдаётся, ни очков не даёт
 * (мандат владельца 15.11; подробности — `lib/accounts/rotation.ts`).
 *
 * Вызывается ТОЛЬКО явной кнопкой «Активировать» (заказ владельца 05.11):
 * копирование почты или пароля аккаунт не гасит и в журнал не пишет.
 *
 * Сессия активации: окно открывает кнопка «Активировать», и она же держит его
 * открытым. Повторная активация того же аккаунта, пока окно не истекло, —
 * продолжение той же сессии: окно не сдвигается, в журнале одна строка (иначе
 * статистика по проектам удваивалась бы). Новая сессия начинается, когда окно
 * истекло.
 *
 * ⚠️ **Момент последней выдачи (`used_at`) при этом ДВИГАЕТСЯ** — это «когда
 * последний раз отдавали», а не «когда началась сессия». По нему строится
 * порядок карусели, и заморозка останавливала круг (см. `issuedAt` ниже).
 *
 * НОМЕР АКТИВАЦИИ В НЕДЕЛЕ (заказ владельца 07.11, уточнение 08.11): очки
 * MiniMax даёт ежедневный чек-ин — 400 очков, а в 4-й и 7-й день недели 1000.
 * Номер считается по недельной квоте аккаунта (неделя своя: 7 дней от первого
 * использования) — это КАЛЕНДАРНАЯ позиция дня в окне, а не число строк
 * журнала (см. `lib/accounts/weekly.ts`).
 *
 * - `tokens` undefined — «не меняю»: у уже записанного дня очки не затираются;
 *   у нового дня берутся по номеру активации;
 * - `activationIndex` undefined — «определи сам» (по недельной квоте);
 * - `activationIndex` задан — очки считаются ПО НЕМУ: 4-я и 7-я дают 1000,
 *   остальные 400. Номер, названный владельцем, — это то, что он увидел на
 *   панели MiniMax, и программа дальше считает от него.
 */
export async function activateAccount(
  user: SessionUser,
  input: AccountActivateInput,
  now: Date = new Date(),
  options?: { onlyIfFree?: boolean },
): Promise<boolean> {
  if ((await ownedAccount(user, input.id)) === null) return false;

  // Проект должен принадлежать владельцу — иначе в журнал попадёт чужой id.
  let projectId: number | null = null;
  if (input.projectId !== undefined && input.projectId !== null) {
    const [project] = await db
      .select({ id: accountsProject.id })
      .from(accountsProject)
      .where(and(eq(accountsProject.id, input.projectId), ownership(user, accountsProject.userId)))
      .limit(1);
    if (!project) return false;
    projectId = project.id;
  }

  const usedAt = now.toISOString();
  const tokens = input.tokens;
  // «Сегодня» — это ОКНО суток 05:00 → 05:00 МСК (`operationalDayKey`), а не
  // календарная московская дата: с 15.12.2026 аккаунт считается использованным
  // на окно, и в окне 00:00–05:00 МСК календарная дата уже новая, а окно — ещё
  // вчерашнее. Один день на весь проект — `lib/accounts/accounting.ts`.
  const today = operationalDayKey(now);

  const activated = await db.transaction(async (tx) => {
    const [account] = await tx
      .select({
        id: accountsAccount.id,
        usedOn: accountsAccount.usedOn,
        usedAt: accountsAccount.usedAt,
        releasedAt: accountsAccount.releasedAt,
      })
      .from(accountsAccount)
      .where(and(eq(accountsAccount.id, input.id), ownership(user, accountsAccount.userId)))
      .limit(1);
    if (!account) return false;

    // Сессия = ОКНО суток. Сессия открыта, пока мы в том же окне, в котором
    // аккаунт отдали: повторная запись в этом окне — продолжение той же работы
    // (строка журнала та же, окно не сдвигается). Новое окно — новая сессия.
    //
    // ⚠️ Отменённая выдача (`released_at`) — это НЕ продолжение сессии, а новая
    // сессия: прошлую отменили (очки целы, сессия сорвалась), теперь аккаунт
    // отдают заново.
    const sessionOpen =
      account.usedAt !== null &&
      account.releasedAt === null &&
      operationalDayKey(account.usedAt) === today;
    // Сожжён ли суточный бонус: пока сессия открыта — сброс не наступил, значит
    // повторная активация очков не даёт (чек-ин в сутки один).
    const burned = sessionOpen;
    // День сессии — окно суток. Он и в метке аккаунта (`used_on`), и в строке
    // журнала: один день на оба места, иначе «использовано сегодня» и «запись
    // журнала за сегодня» разъедутся.
    const sessionUsedOn = today;
    // ⚠️ **Момент последней выдачи (`used_at`) ДВИГАЕТСЯ на каждой выдаче.**
    //
    // Раньше он замораживался, пока сессия открыта (`sessionOpen`): «выдача в
    // том же окне — продолжение той же работы». Но по `used_at` строится
    // порядок карусели («кто дольше всех не выдавали — тот первый»), и заморозка
    // **останавливала круг**: аккаунт, отданный раньше всех в этом окне, оставался
    // самым «старым» и выдавался снова и снова.
    //
    // Живой случай 18.12.2026: Карман 25 раз подряд отдал один и тот же аккаунт
    // (`valstan@valstan.ru`), а по кругу владелец ждал все 210 (заказ 18.12:
    // «карман просто по кругу отдает аккаунты без проверки»).
    //
    // Сессия от этого не меняется: `used_on` — окно, строка журнала — то же
    // событие. Двигается только «когда последний раз отдавали».
    const issuedAt = usedAt;
    // Строка журнала — СОБЫТИЕ («кто, когда и за сколько очков взял этот аккаунт»).
    //
    // Сессия открыта → продолжаем ту же работу: обновляем строку ЭТОЙ сессии
    // (последнюю по дате). Сессия закрыта → НОВОЕ событие: заводим новую строку.
    // Раньше строка дня была одна (UNIQUE (account_id, used_on)), и вторая выдача
    // того же аккаунта ПЕРЕЗАПИСЫВАЛА прежнюю — чужое событие исчезало вместе с
    // меткой, проектом и очками. Журналом событий он стал после миграции 0036.
    //
    // Уточнение (сверка с продом 20.11): журнал и раньше считал расход ПРАВИЛЬНО —
    // строк за сутки ровно столько же, сколько РАЗНЫХ аккаунтов в выдачах за сутки
    // (17.11: 111 и 111; 19.11: 66 и 66; 20.11: 33 и 33). Вдвое больше выглядело в
    // АУДИТЕ: сторож возврата отдавал аккаунт в оборот, и тот же аккаунт уходил
    // потребителю снова.
    const [existing] = sessionOpen
      ? await tx
          .select({
            id: accountsUsage.id,
            tokens: accountsUsage.tokens,
            activationIndex: accountsUsage.activationIndex,
            source: accountsUsage.source,
          })
          .from(accountsUsage)
          .where(
            and(
              eq(accountsUsage.accountId, input.id),
              eq(accountsUsage.usedOn, sessionUsedOn),
              ownership(user, accountsUsage.userId),
            ),
          )
          .orderBy(desc(accountsUsage.createdAt), desc(accountsUsage.id))
          .limit(1)
      : [];

    // Недельная квота аккаунта — по его журналу. Номер активации: явно
    // заданный владельцем (он смотрит панель MiniMax), иначе посчитанный по
    // квоте — календарная позиция дня в неделе аккаунта.
    const checkIns = await tx
      .select({
        usedOn: accountsUsage.usedOn,
        activationIndex: accountsUsage.activationIndex,
      })
      .from(accountsUsage)
      .where(and(eq(accountsUsage.accountId, input.id), ownership(user, accountsUsage.userId)));
    const quota = weeklyQuota(
      checkIns.map((row) => ({ date: row.usedOn, index: row.activationIndex })),
      today,
    );
    const index = input.activationIndex ?? quota.nextIndex ?? null;
    // Отмечен ли аккаунт сегодня (чек-ин в сутки один).
    const checkedInToday = checkIns.some((row) => row.usedOn === today);

    // Очки считаются ПО НОМЕРУ АКТИВАЦИИ: 4-я и 7-я клетки — 1000, остальные
    // 400. Номер, названный владельцем, — истина (заказ 08.11: «очки будут в
    // зависимости от этой точки проставляться»), поэтому при заданном номере
    // очки берутся из него, а не из присланного значения.
    //
    // Чек-ин в сутки один: строка дня уже есть → сегодняшние очки не затираем,
    // а номер дня остаётся прежним (иначе «не меняю» превратилось бы в затирку).
    //
    // **А отмеченный сегодня аккаунт сегодня очков НЕ даёт** (заказ владельца
    // 11.11) — поэтому в модели очки нулевые, а не по клетке. Иначе выдача такого
    // аккаунта проекту (последний резерв пула) записала бы в статистику 400 очков,
    // которых у MiniMax нет.
    const rowTokens =
      input.activationIndex !== undefined && index !== null
        ? pointsForIndex(index)
        : (tokens ??
          (existing ? existing.tokens : undefined) ??
          (index !== null
            ? burned || checkedInToday
              ? 0
              : pointsForIndex(index)
            : 0));
    const rowIndex =
      existing && input.activationIndex === undefined ? existing.activationIndex : index;
    // projectId: undefined — «проект не меняем»; null — «проекта нет»;
    // число — «проект такой». Различать надо: копирование пароля не должно
    // стирать проект, выбранный при копировании почты.

    // Метка «кто потратил аккаунт» (миграция 0033) ставится ТОЛЬКО при создании
    // строки: существующая строка сохраняет свою метку. Иначе выдача аккаунта,
    // отмеченного сегодня владельцем, переписала бы его запись (проект и очки) на
    // проектную — и 400 очков владельца исчезли бы из его статистики.
    //
    // С журналом-событиями (миграция 0036) это правило читается проще: у КАЖДОЙ
    // выдачи своя строка и своя метка — владельца и потребителя не путаем.
    const newSource = input.source ?? 'owner';
    const source = existing?.source ?? newSource;

    // Проект строки — тоже не переписывается, если строка принадлежит другому
    // источнику: запись по запросу проекта (source = 'api') остаётся своей, и
    // программирование владельца не забирает её себе (и наоборот). Внутри одной
    // транзакции — гонки не бывает: «владелец активировал, тут же выдали» решается
    // тем, кто записал строку первым.
    const sameSource = !existing || existing.source === newSource;
    const projectPatch =
      input.projectId === undefined || !sameSource ? undefined : projectId;

    // Захват аккаунта. При `onlyIfFree` обновление идёт ТОЛЬКО если аккаунт в
    // текущем окне суток ещё НЕ отдавали: гонка двух проектов за один аккаунт
    // решена на уровне БД — второй получит 0 обновлённых строк и возьмёт другой.
    //
    // Гвард — по метке окна (`used_on`), а не по «моменту последней выдачи»:
    // правило одно на весь проект (`lib/accounts/issue-window.ts`) — в одном окне
    // один аккаунт не выдаётся дважды, а на следующем окне он снова доступен.
    const updated = await tx
      .update(accountsAccount)
      .set({
        usedOn: sessionUsedOn,
        // «Когда последний раз отдавали» — всегда сейчас (см. `issuedAt`):
        // по этой метке круг карусели идёт дальше, а не стоит на одном аккаунте.
        usedAt: issuedAt,
        // Новая выдача — метка «выдачу отменили» снимается: аккаунт снова в работе.
        releasedAt: null,
        lastTokens: rowTokens,
        ...(projectPatch !== undefined ? { usedProjectId: projectPatch } : {}),
        updatedAt: usedAt,
      })
      .where(
        options?.onlyIfFree
          ? and(
              myAccount(user, input.id),
              or(
                isNull(accountsAccount.usedOn),
                ne(accountsAccount.usedOn, sessionUsedOn),
              ),
            )
          : myAccount(user, input.id),
      )
      .returning({ id: accountsAccount.id });
    if (updated.length === 0) return false;

    if (existing) {
      await tx
        .update(accountsUsage)
        .set({
          tokens: rowTokens,
          activationIndex: rowIndex,
          source,
          ...(projectPatch !== undefined ? { projectId: projectPatch } : {}),
        })
        .where(eq(accountsUsage.id, existing.id));
    } else {
      await tx.insert(accountsUsage).values({
        userId: user.id,
        accountId: input.id,
        projectId: projectPatch ?? null,
        usedOn: sessionUsedOn,
        tokens: rowTokens,
        activationIndex: rowIndex,
        source,
      });
    }
    return true;
  });

  // Очки только что сожглись — панель MiniMax об этом ещё не знает (она узнает
  // при следующей сверке). Помечаем её ответ «очки сожжены», а НЕ удаляем:
  // удалённый ответ означал бы возврат к модели по датам, а модель с панелью
  // разошлась (живая сверка 16.11: класс очков расходится у 48 аккаунтов из
  // 109) — в каталоге появлялись «тысячные», которые на деле давали 400.
  // Помеченный ответ правдив сразу, а сверка вернёт «очки есть» после
  // ночного сброса, и аккаунт вернётся в оборот сам.
  if (activated) await markPanelStatesClaimed(input.id, now);
  // Владелец включил аккаунт — очки его клетки СГОРЕЛИ: он на них работает.
  //
  // Это единственный сигнал расхода со стороны владельца. До 01.12 (промт
  // КАРМАНА #458) списание не писалось НИГДЕ, и «расход» считался по выдаче, а не
  // по сжиганию очков. Потребительскую сторону пишет наблюдение потребителя
  // (`lib/services/minimax.ts` → `markCellSpent`).
  if (activated && (input.source ?? 'owner') === 'owner') {
    await markCellSpent({ accountId: input.id, by: 'owner', at: now });
  }
  return activated;
}

/**
 * Правка номера активации уже записанного дня (заказ владельца 08.11).
 *
 * «Мало ли, если я забыл, неправильно ее поставил, или забыл вообще ее
 * поменять» — владелец должен иметь возможность вернуться и указать настоящий
 * номер клетки на панели MiniMax. Очки пересчитываются по новому номеру
 * (4-я и 7-я — 1000, остальные 400), потому что очки — производная от номера.
 *
 * Правка идёт по последней записи журнала этого аккаунта (тот день, за который
 * он и хочет пересчитать) — привязка к «сегодня» была бы неверна: активация
 * могла быть вчера.
 */
export async function correctActivationIndex(
  user: SessionUser,
  accountId: number,
  activationIndex: number,
): Promise<boolean> {
  if (!Number.isInteger(activationIndex) || activationIndex < 1 || activationIndex > 7) {
    return false;
  }

  return db.transaction(async (tx) => {
    // Последняя строка журнала аккаунта — тот день, который владелец правит.
    const [row] = await tx
      .select({ id: accountsUsage.id, tokens: accountsUsage.tokens })
      .from(accountsUsage)
      .where(and(eq(accountsUsage.accountId, accountId), ownership(user, accountsUsage.userId)))
      .orderBy(desc(accountsUsage.usedOn), desc(accountsUsage.id))
      .limit(1);
    if (!row) return false;

    const tokens = pointsForIndex(activationIndex);
    // У аккаунта «очки за последнюю активацию» — те же, что в строке журнала:
    // правка номера обязана их обновить, иначе строка аккаунта разойдётся с
    // журналом. Правка идёт по ПОСЛЕДНЕЙ строке журнала — значит, это и есть
    // последняя активация.
    //
    // Сначала строка аккаунта — с владением В ПРЕДИКАТЕ (см. `myAccount`): если
    // аккаунта уже нет, правки не было, и трогать журнал нельзя (иначе журнал
    // разошёлся бы со строкой аккаунта, которой нет).
    const account = await tx
      .update(accountsAccount)
      .set({ lastTokens: tokens })
      .where(myAccount(user, accountId))
      .returning({ id: accountsAccount.id });
    if (account.length === 0) return false;

    await tx
      .update(accountsUsage)
      .set({ tokens, activationIndex })
      .where(eq(accountsUsage.id, row.id));

    return true;
  });
}

/**
 * Расшифровывает пароль аккаунта (по клику «копировать пароль»).
 *
 * Три ответа, различать их обязаны вызывающие:
 *
 * - `null` — такого аккаунта нет (или он не наш);
 * - `''` — аккаунт есть, а **пароля у него нет**: учётные данные только пара
 *   токенов (так бывает после приёма карточки без пароля — см. «Пароль — НЕ
 *   гейт приёма» в `lib/services/minimax-intake.ts`). Пустая строка, а не исключение:
 *   `decryptSecret` на пустом шифротексте падает, и панель получала бы 500 вместо
 *   внятного «пароль не задан»;
 * - непустая строка — сам пароль.
 */
export async function accountPassword(user: SessionUser, accountId: number): Promise<string | null> {
  const [row] = await db
    .select({
      passwordCt: accountsAccount.passwordCt,
      passwordIv: accountsAccount.passwordIv,
      passwordTag: accountsAccount.passwordTag,
    })
    .from(accountsAccount)
    .where(and(eq(accountsAccount.id, accountId), ownership(user, accountsAccount.userId)))
    .limit(1);
  if (!row) return null;
  // Пароля нет — зашифрованного блока тоже нет: возвращаем пустую строку.
  if (!row.passwordCt) return '';
  return decryptSecret(
    { ciphertext: row.passwordCt, iv: row.passwordIv, authTag: row.passwordTag },
    accountPasswordAad(accountId),
  );
}

export async function listProjects(user: SessionUser): Promise<ProjectListItem[]> {
  return db
    .select({ id: accountsProject.id, name: accountsProject.name, createdAt: accountsProject.createdAt })
    .from(accountsProject)
    .where(ownership(user, accountsProject.userId))
    .orderBy(asc(accountsProject.name));
}

export async function createProject(user: SessionUser, input: ProjectCreateInput): Promise<number> {
  const [created] = await db
    .insert(accountsProject)
    .values({ userId: user.id, name: input.name })
    .returning({ id: accountsProject.id });
  return created!.id;
}

export async function deleteProject(user: SessionUser, projectId: number): Promise<boolean> {
  const [row] = await db
    .select({ id: accountsProject.id })
    .from(accountsProject)
    .where(and(eq(accountsProject.id, projectId), ownership(user, accountsProject.userId)))
    .limit(1);
  if (!row) return false;
  await db.delete(accountsProject).where(eq(accountsProject.id, projectId));
  return true;
}

/**
 * Статистика по проектам: сколько активаций и сколько очков.
 *
 * Журнал сначала сводится в ГРУППЫ проектов (`lib/accounts/project-groups.ts`,
 * заказ владельца 21.11): синонимы одного проекта сливаются («Матрица РМЗ» и
 * «MatricaRMZ» — один проект), продсервер Сарафана («SARAFAN» и «setka») виден
 * отдельно от программирования, а общие очки («brain» и «без проекта») делятся
 * поровну между проектами программирования и сами не показываются.
 *
 * `view` — готовый снимок леджера: если он есть, леджер НЕ читается заново.
 * Страница «Минимакс» берёт ОДИН снимок на все свои своды — иначе каждый свод
 * читал бы леджер целиком заново.
 */
export async function projectUsage(
  user: SessionUser,
  view?: AccountingView,
): Promise<GroupSummary[]> {
  return view ? projectUsageFromView(view) : ledgerProjectUsage(user);
}

/**
 * Статистика по дням и проектам: «на какой проект в какой день сколько
 * аккаунтов было активировано» (владелец, 03.11), уже сведённая в группы
 * проектов (21.11).
 *
 * Считается по журналу активаций, а не по текущему состоянию аккаунтов: у
 * аккаунта хранится только ПОСЛЕДНЯЯ активация, а по дням нужно всё.
 */
export type GroupUsageDay = GroupDayUsage;

export async function projectUsageByDay(
  user: SessionUser,
  view?: AccountingView,
): Promise<GroupUsageDay[]> {
  return view ? projectUsageByDayFromView(view) : ledgerProjectUsageByDay(user);
}

/**
 * Расход аккаунтов ПО ЗАПРОСАМ ПРОЕКТОВ — по дням.
 *
 * Заказ владельца 14.11: «в статистике отдельно учитывай расход аккаунтов минимакса
 * запросами с Сарафана — это не программирование, это сам проект Сарафан тратит
 * аккаунты на обработки постов из ВК. Это надо подсчитывать отдельно от аккаунтов,
 * которые я трачу на программирование, но также по дням смотреть, чтобы в какие дни
 * по сколько аккаунтов и очков тратится на Сарафане».
 *
 * Различаем по ПОЛУЧАТЕЛЮ клетки в леджере (`handed_to_project_id` пуст — значит
 * отдали владельцу, не комнате), а не по названию проекта: у владельца проект
 * «САРАФАН» (кириллица — программирование), у комнаты «SARAFAN» (латиница) —
 * разница в одном символе, а не различие.
 *
 * Общие очки (комната Мозга, «brain») в этот блок НЕ идут: он показывает волны
 * ПРОЕКТОВ, а расход Мозга — программирование (заказ владельца 21.11; та же
 * мысль в `CONSUMER_ROLES`, `lib/accounts/consumer-tiers.ts`).
 *
 * **Источник — леджер** (`accounts_daily_bonus`), тот же, что у блоков «Пул и
 * бонусы» и «Текучка»: раньше блок считал по журналу активаций, и цифры в
 * разных блоках расходились (промт КАРМАНА #458).
 */
export type ApiUsageDay = AccountingApiUsageDay;

export async function apiUsageByDay(
  user: SessionUser,
  view?: AccountingView,
): Promise<ApiUsageDay[]> {
  return view ? apiUsageByDayFromView(view) : ledgerApiUsageByDay(user);
}

/**
 * Суммы по дням: сколько активаций, сколько разных проектов задействовано и
 * сколько токенов потрачено (заказ владельца 05.11).
 *
 * Считается ЧИСТОЙ функцией `aggregateDailyUsage` по сырым строкам журнала —
 * ровно той, что покрыта юнит-гейтом `lib/accounts/stats.test.ts`. Считать то
 * же самое дважды (здесь и в компоненте) нельзя: числа на экране разъедутся с
 * проверенными.
 *
 * «Проектов» — число РАЗНЫХ ГРУПП за день (заказ владельца 21.11): синонимы одного
 * проекта — один проект, а общие очки («brain», «без проекта») проектом не
 * считаются.
 */
export async function dailyUsage(
  user: SessionUser,
  view?: AccountingView,
): Promise<DailyUsage[]> {
  return view ? dailyUsageFromView(view) : ledgerDailyUsage(user);
}

/**
 * Массовый импорт аккаунтов: создаёт отсутствующие, существующие пропускает
 * (идемпотентно — повторный импорт того же списка ничего не ломает).
 *
 * Название по умолчанию — имя ящика (часть до «@»): владелец просил названия
 * аккаунтов брать из названий ящиков.
 */
export type AccountImportResult = {
  created: number;
  /** Почты, которые уже были в базе (дубли). */
  skipped: string[];
  /** Почты, которые не удалось создать (с причиной). */
  failed: string[];
};

export async function importAccounts(
  user: SessionUser,
  items: { title?: string; email: string; password: string }[],
): Promise<AccountImportResult> {
  const result: AccountImportResult = { created: 0, skipped: [], failed: [] };
  const normalized = items.map((item) => ({
    ...item,
    email: item.email.trim().toLowerCase(),
  }));
  const emails = [...new Set(normalized.map((item) => item.email))];
  const existing = new Set<string>();
  if (emails.length > 0) {
    const rows = await db
      .select({ email: accountsAccount.email })
      .from(accountsAccount)
      .where(and(ownership(user, accountsAccount.userId), inArray(accountsAccount.email, emails)));
    for (const row of rows) existing.add(row.email);
  }

  for (const item of normalized) {
    const email = item.email;
    if (existing.has(email)) {
      result.skipped.push(email);
      continue;
    }
    try {
      await createAccount(user, {
        title: item.title?.trim() || defaultAccountTitle(email),
        email,
        password: item.password,
      });
      existing.add(email);
      result.created += 1;
    } catch (e) {
      if (isUniqueViolation(e)) {
        existing.add(email);
        result.skipped.push(email);
      } else {
        result.failed.push(`${email}: ${e instanceof Error ? e.message : 'неизвестная ошибка'}`);
      }
    }
  }

  return result;
}
