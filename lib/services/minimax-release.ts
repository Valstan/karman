import 'server-only';
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { accountsAccount, accountsDailyBonus } from '@/lib/db/schema';
import { readBalance } from '@/lib/minimax/balance';
import { liveAccessToken } from '@/lib/services/account-tokens';
import { markCellSpent } from '@/lib/services/accounting';
import { moscowToday } from '@/lib/accounts/rotation';

/**
 * Освобождение аккаунта, чья сессия СОРВАЛАСЬ.
 *
 * ## Зачем
 *
 * Живой случай 11.12.2026. Вендер отдавал HTTP 500 на `POST /signin/claim`
 * (код 1406011050) с 04:53 МСК. Потребитель брал аккаунт у КАРМАНА и сразу бросал
 * его: сессия рвалась, очки потратить не успевал. КАРМАН при этом УЖЕ помечал
 * аккаунт занятым — `accounts_account.used_at` ставится при ВЫДАЧЕ, — и **снимать
 * эту метку было некому**: ни один код в проекте `used_at` не обнулял. Снимался
 * он только суточным окном, то есть через 24 часа.
 *
 * Итог: 180 аккаунтов из 181 числились занятыми/потраченными, хотя очки никто не
 * потратил (`accounts_daily_bonus.spent_at` — ноль у всех строк). Пул исчерпался за
 * одну ночь, и десктопу нечего было взять: `no_handable_accounts` /
 * `vendor_unavailable`, все нитки падали с 50110 «квота модели исчерпана».
 *
 * ## Как решаем
 *
 * **Панель — единственный судья.** Остаток читается через `credit/details`
 * (единственный эндпоинт с балансом; `signin/status` остаток не отдаёт).
 *
 * - **остаток ≥ номинала клетки** ⇒ очки целы, сессия ничего не потратила ⇒
 *   аккаунт ВОЗВРАЩАЕМ в оборот: `released_at` ставится, а отметка о выдаче
 *   клетки снимается (очки никто не получил — выдачу можно повторить);
 * - **остаток < номинала клетки** ⇒ очки потрачены (или почти) ⇒ аккаунт остаётся
 *   занятым, освобождать нечего;
 * - **остаток неизвестен** (вендор не ответил) ⇒ **«не знаем» ⇒ ничего не делаем**.
 *   Это правило владельца от 11.12: «не знаем» — не «умер».
 *
 * ## Про паузу (grace)
 *
 * `RELEASE_GRACE_MINUTES` — сколько аккаунт должен «повисеть» после выдачи, прежде
 * чем его можно освободить. Это защита от гонки: сессия, которая только что
 * стартовала, ещё не успела израсходовать очки, и её баланс выглядит нетронутым.
 *
 * ⚠️ Риск, честно: если сессия жива, но простаивает дольше паузы, аккаунт вернётся
 * в оборот и может достаться второму потребителю. Ставка сделана на то, что рабочая
 * сессия расходует очки сразу (сотни очков в минуту), а брошенная — нет.
 */

/** Сколько минут аккаунт висит после выдачи, прежде чем его можно освободить. */
export const RELEASE_GRACE_MINUTES = 15;

/** Что сделал освобождающий проход по аккаунту. */
export type ReleaseOutcome = {
  accountId: number;
  /** Аккаунт больше не висит занятым (метка занятости снята). */
  released: boolean;
  /**
   * Чем закончилось освобождение:
   * - `unspent` — очки целы, сессия сорвалась ⇒ аккаунт вернулся в оборот;
   * - `spent` — очки кончились ⇒ аккаунт из оборота до следующего гранта;
   * - не задано — освободить не удалось (см. `why`).
   */
  kind?: 'unspent' | 'spent';
  /** Почему — человеческим языком. */
  why: string;
  /** Остаток, который увидела панель (null — не знаем). */
  remaining: number | null;
};

/**
 * Строка леджера по клетке аккаунта за сегодня.
 *
 * Именно она отвечает на два вопроса: какой номинал у клетки (сколько очков
 * аккаунт должен дать потребителю) и отдавали ли мы её (если отметка о выдаче
 * стоит — очки ушли, клетку второй раз не отдать).
 */
type CellRow = {
  id: number;
  points: number;
  remaining: number | null;
  claimResult: number;
  handedAt: string | null;
  handedToProjectId: number | null;
  handedPoints: number | null;
  spentAt: string | null;
};

async function todayCell(accountId: number, date: string): Promise<CellRow | null> {
  const [row] = await db
    .select({
      id: accountsDailyBonus.id,
      points: accountsDailyBonus.points,
      remaining: accountsDailyBonus.remaining,
      claimResult: accountsDailyBonus.claimResult,
      handedAt: accountsDailyBonus.handedAt,
      handedToProjectId: accountsDailyBonus.handedToProjectId,
      handedPoints: accountsDailyBonus.handedPoints,
      spentAt: accountsDailyBonus.spentAt,
    })
    .from(accountsDailyBonus)
    .where(
      and(
        eq(accountsDailyBonus.accountId, accountId),
        eq(accountsDailyBonus.usedOn, date),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Освободить один аккаунт, если его очки целы.
 *
 * Возвращает, что сделано. Ничего — тоже результат (аккаунт занят законно).
 */
export async function releaseUnspentAccount(
  accountId: number,
  options: { now?: Date; graceMinutes?: number; date?: string } = {},
): Promise<ReleaseOutcome> {
  const now = options.now ?? new Date();
  const grace = options.graceMinutes ?? RELEASE_GRACE_MINUTES;
  const date = options.date ?? moscowToday(now);

  const [account] = await db
    .select({
      id: accountsAccount.id,
      usedAt: accountsAccount.usedAt,
      releasedAt: accountsAccount.releasedAt,
    })
    .from(accountsAccount)
    .where(eq(accountsAccount.id, accountId))
    .limit(1);
  if (!account) {
    return { accountId, released: false, why: 'аккаунта нет в пуле', remaining: null };
  }
  if (account.releasedAt) {
    return { accountId, released: false, why: 'выдача уже отменена', remaining: null };
  }
  if (!account.usedAt) {
    return { accountId, released: false, why: 'не выдавался — освобождать нечего', remaining: null };
  }
  const waitedMin = (now.getTime() - new Date(account.usedAt).getTime()) / 60_000;
  if (waitedMin < grace) {
    return {
      accountId,
      released: false,
      why: `выдан ${Math.round(waitedMin)} мин назад — рано (пауза ${grace} мин)`,
      remaining: null,
    };
  }

  const cell = await todayCell(accountId, date);
  if (!cell) {
    return {
      accountId,
      released: false,
      why: 'нет строки леджера за сегодня — судить не по чему',
      remaining: null,
    };
  }
  if (cell.spentAt) {
    return { accountId, released: false, why: 'очки клетки уже сгорели', remaining: null };
  }

  const access = await liveAccessToken(accountId, now);
  if (!access) {
    return {
      accountId,
      released: false,
      why: 'нет живого access-токена — остаток не узнать',
      remaining: null,
    };
  }

  const balance = await readBalance(access);
  if (!balance.ok) {
    // «Не знаем» — НЕ «очки кончились». Ничего не делаем (правило владельца).
    return {
      accountId,
      released: false,
      why: `остаток неизвестен (${balance.error}) — не знаю, значит не трогаю`,
      remaining: null,
    };
  }

  const remaining = balance.balance.remaining ?? 0;
  const nominal = cell.points;

  if (remaining === 0) {
    // ⚠️ Аккаунт РЕАЛЬНО исчерпан (остаток 0 по панели). Сессия кончилась — очки
    // потрачены. Значит, держать его «занятым» незачем: метка занятости снимается,
    // а факт расхода записывается. До нового гранта (ночной обход 05:00 МСК) аккаунт
    // будет «пустым», а не «занятым» — иначе пул остаётся занятым до конца окна.
    await db
      .update(accountsAccount)
      .set({ releasedAt: now.toISOString() })
      .where(and(eq(accountsAccount.id, accountId), isNull(accountsAccount.releasedAt)));
    await markCellSpent({ accountId, by: 'consumer', at: now });
    return {
      accountId,
      released: true,
      kind: 'spent',
      why: 'остаток 0 — очки потрачены, сессия кончилась: освобождаю аккаунт',
      remaining,
    };
  }

  if (nominal > 0 && remaining < nominal) {
    // Очки тронуты, но не кончились: сессия, скорее всего, работает. Трогать нечего.
    return {
      accountId,
      released: false,
      why: `остаток ${remaining} < номинала клетки ${nominal} — очки тронуты, сессия идёт`,
      remaining,
    };
  }

  // Очки целы ⇒ выдачу отменяем: аккаунт свободен, а отметка «отдано» снимается —
  // клетку можно отдать снова (очки никто не получил).
  await db
    .update(accountsAccount)
    .set({ releasedAt: now.toISOString() })
    .where(and(eq(accountsAccount.id, accountId), isNull(accountsAccount.releasedAt)));
  if (cell.handedAt) {
    await db
      .update(accountsDailyBonus)
      .set({ handedAt: null, handedToProjectId: null, handedPoints: null })
      .where(eq(accountsDailyBonus.id, cell.id));
  }

  return {
    accountId,
    released: true,
    kind: 'unspent',
    why:
      `остаток ${remaining} ≥ номинала клетки ${nominal} — сессия сорвалась, ` +
      'возвращаю аккаунт в оборот',
    remaining,
  };
}

/**
 * Освободить пачку аккаунтов: взять отданные, но не начатые (свежайшие — волной
 * текущей ночи) и проверить их по панели.
 *
 * Порядок — по свежести выдачи: в первую очередь освобождаются те, кто попал в
 * оборот волной последней ночи (именно их сорвало).
 */
export async function releaseUnspentCandidates(
  accountIds: number[],
  options: { now?: Date; graceMinutes?: number; limit?: number } = {},
): Promise<ReleaseOutcome[]> {
  const limit = options.limit ?? 5;
  const out: ReleaseOutcome[] = [];
  for (const accountId of accountIds.slice(0, limit)) {
    out.push(await releaseUnspentAccount(accountId, options));
  }
  return out;
}

/**
 * Кандидаты на освобождение: аккаунты, которые отдали, но не отменили.
 *
 * Свежайшие — первыми: волна текущей ночи сорвалась сильнее всего, и её
 * аккаунты нужнее.
 */
export async function releaseCandidates(
  userId: number,
  options: { now?: Date; limit?: number } = {},
): Promise<number[]> {
  const limit = options.limit ?? 5;
  const rows = await db
    .select({ id: accountsAccount.id })
    .from(accountsAccount)
    .where(
      and(
        eq(accountsAccount.userId, userId),
        isNull(accountsAccount.releasedAt),
        // Только те, кого ОТДАЛИ: невыданные аккаунты и так свободны.
        isNotNull(accountsAccount.usedAt),
      ),
    )
    // Свежайшие — первыми: волна текущей ночи сорвалась сильнее всего.
    .orderBy(sql`${accountsAccount.usedAt} DESC NULLS LAST`)
    .limit(limit);
  return rows.map((row) => row.id);
}
