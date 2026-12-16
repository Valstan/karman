import 'server-only';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { accountsAccount, accountsDailyBonus } from '@/lib/db/schema';
import { moscowToday, operationalDayStart } from '@/lib/accounts/rotation';
import type { OperationalBonusStats } from '@/lib/accounts/accounting';
import { OWNER_TIMEZONE } from '@/lib/minimax/panel';
import {
  CLAIM_RESULT_ALREADY,
  CLAIM_RESULT_CLAIMED,
  claimDailyBonus,
  type ClaimError,
} from '@/lib/minimax/claim';
import { liveAccessToken } from './account-tokens';
import { accountingView, accountingViewAll, type AccountingView } from './accounting';
import { formatShortDate } from '@/lib/format';
import type { SessionUser } from '@/lib/auth/rbac';

/**
 * Сколько сбоев вендора подряд обрывают обход.
 *
 * Обход повторяется каждые 5 минут. Если вендор лежит (живой случай 11.12.2026:
 * HTTP 500 на `signin/claim` в 92% запросов), обход не должен стучаться в него по
 * всем аккаунтам подряд: толку нет, а вендор только сильнее ляжет. Три отказа
 * подряд ⇒ вендор недоступен, обход останавливается и ждёт следующего прогона.
 */
export const VENDOR_FAILURE_ABORT = 3;

/**
 * Пауза между заборами в обходе (мс).
 *
 * Живая находка 15.12.2026: вендор режет серию заборов лимитом по сети
 * (`HTTP 429`, код 1400011431 — «Too many free accounts are active from your current
 * network»). Обход, который идёт по всем аккаунтам подряд без паузы, сам себя
 * загоняет в этот лимит. Пауза между попытками — часть схемы «забор ленивый».
 */
export const SWEEP_CLAIM_PAUSE_MS = 1500;

/**
 * Пауза после отказа по лимиту (мс) — backoff перед следующей попыткой.
 */
export const RATE_LIMIT_BACKOFF_MS = 30_000;

/**
 * Сколько секунд после отказа по лимиту вендора НЕ пытаемся забирать снова.
 *
 * Лимит сети сбрасывается не мгновенно: сразу после 429 следующий запрос обычно
 * тоже 429. Пауза нужна и выдаче (она зовёт вендор на каждого кандидата).
 */
export const RATE_LIMIT_COOLDOWN_MS = 120_000;

/** Пауза (мс) — обёртка над `setTimeout`, чтобы ждать можно было в тестах. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Когда вендор в последний раз отказал по лимиту сети (мс, 0 — не отказывал).
 *
 * Нужен выдаче: после 429 следующий запрос обычно тоже 429, поэтому сразу после
 * отказа по лимиту мы НЕ стучимся к вендору, а ждём остыновки (`RATE_LIMIT_COOLDOWN_MS`).
 */
let rateLimitedAt = 0;

/** Отметка «вендор только что отказал по лимиту» — для выдачи и обхода. */
export function noteRateLimited(at: number = Date.now()): void {
  rateLimitedAt = at;
}

/** Идёт ли сейчас остыновка после отказа по лимиту вендора. */
export function inRateLimitCooldown(now: number = Date.now()): boolean {
  return rateLimitedAt > 0 && now - rateLimitedAt < RATE_LIMIT_COOLDOWN_MS;
}

/** Сбросить отметку (после успешного забора — лимит нас больше не держит). */
export function clearRateLimited(): void {
  rateLimitedAt = 0;
}

/**
 * Ежесуточный забор бонусов MiniMax + забор в момент выдачи.
 *
 * ## Задача
 *
 * «Каждые сутки проходим по всем аккаунтам MiniMax и активируем на них бонусы, заодно
 * записываем у себя в базе, у кого сколько очков сегодня активировалось, а потом в
 * течение дня раздаём эти аккаунты по запросам, зная, по сколько очков отдаём».
 *
 * ## Как это работает
 *
 * 1. **Обход (05:00 МСК).** По каждому аккаунту с живой цепочкой токенов зовём
 *    `POST signin/claim` — забираем сегодняшний бонус. Забор **начисляет** очки, а не
 *    тратит их: сразу после забора клетка имеет `status = 3` (забрано), но `points = 400`
 *    (живая проба 18.11). Позже потребитель заберёт те же очки повторным `claim`
 *    (`claim_result = 2`, `points` прежние) и потратит их работой.
 * 2. **Леджер.** Каждая строка — «аккаунт + московские сутки»: клетка вендора, номинал
 *    очков, результат забора (кто клетку забрал — мы или потребитель), кому и когда отдали.
 * 3. **Раздача.** Забор в МОМЕНТ выдачи (`claimForIssue`): клетку забираем прямо тогда,
 *    когда отдаём аккаунт, и по ответу вендора решаем — отдавать аккаунт или отправить
 *    его в конец очереди (заказ владельца 20.11).
 * 4. **Статистика.** За сутки: сколько бонусов забрали, сколько очков в банке, сколько
 *    отдали, сколько фактически потрачено, сколько осталось неиспользованным.
 *
 * ## Чья это клетка — по идентификатору забора
 *
 * У вендора `claim_id` один на вендорские сутки. Он и есть «счётчик» клетки: если в
 * леджере есть строка с тем же `claim_id` и `claim_result = 1`, значит клетку забрали
 * МЫ (утренний обход или забор при выдаче) — и очки наши и свежие, если её не отдали.
 *
 * Ищем по ВСЕМ датам, а не за текущую: вендорские сутки и наши московские — разные
 * календари. В окне 00:00–03:00 МСК наши сутки уже сменились, а вендорские (UTC) — ещё
 * нет, и забор потребителя в это окно бьёт ровно в клетку, которую мы забрали накануне.
 *
 * ## Почему 05:00 МСК
 *
 * Сутки MiniMax считаются по поясу запроса, и у нас два пояса: московский (владелец) и
 * UTC (потребитель). Их границы — 00:00 и 03:00 МСК. Обход в 05:00 МСК идёт **после
 * обеих**, поэтому «сегодня» у обеих сторон совпадает, и клетка, которую мы забрали, —
 * именно сегодняшняя клетка потребителя.
 *
 * ## Чего модуль НЕ делает
 *
 * - Не тратит очки: забор только начисляет их (см. выше).
 * - Не пишет строки журнала активаций: обход — это не потребительская активация,
 *   аккаунт после обхода остаётся свободным и выдаётся как обычно.
 * - Не трогает учёт: клетка и очки в журнале уточняются сверкой по панели.
 */

/** Итог обхода за сутки. */
export type DailyBonusSweepReport = {
  /** Московская дата суток. */
  date: string;
  /** Сколько аккаунтов ВСЕГО под обходом. */
  total: number;
  /** Сколько аккаунтов прошли обход (при досрочной остановке — меньше `total`). */
  accounts: number;
  /** Забрали сейчас (`claim_result = 1`). */
  claimed: number;
  /** Уже было получено сегодня (`claim_result = 2`) — забор идемпотентен. */
  already: number;
  /** Нет живой цепочки токенов — аккаунт пропущен (нужен новый вход владельца). */
  skipped: number;
  /** Вендор не ответил или ответил отказом. */
  failed: number;
  /**
   * Из них — сбой ВЕНДОРА (5xx или сеть), а не ошибка по аккаунту.
   *
   * Разница принципиальная: сбой вендора не говорит ничего об аккаунтах, и
   * обход не должен ни выбрасывать аккаунты, ни долбить вендор (живой случай
   * 11.12.2026: HTTP 500 на `signin/claim` в 92% запросов, обход повторялся
   * каждые 5 минут по всем аккаунтам).
   */
  vendorFailed: number;
  /** Обход остановлен досрочно: вендор лежит, дальше идти бессмысленно. */
  aborted: boolean;
  /** Сколько очков в банке по итогу обхода (номинал сегодняшних клеток). */
  points: number;
  /** Клетка → сколько аккаунтов. */
  byCell: Record<number, number>;
  /** Аккаунты, у которых забор удался (забрали или уже было). */
  ids: number[];
  /**
   * Обход шёл в ленивом режиме: клетки у вендора не забирались (забор — в момент
   * выдачи). Решение владельца 15.12.2026.
   */
  lazy?: boolean;
};

export type DailyBonusSweepOptions = {
  /** Только этот владелец аккаунтов (по умолчанию — все). */
  userId?: number;
  /** Не больше скольки аккаунтов за обход (0 — без ограничения). Нужен для пробы. */
  limit?: number;
  /**
   * Забирать ли клетки у вендора.
   *
   * **По умолчанию — НЕТ** (решение владельца 15.12.2026: «забор ленивый — суточную
   * клетку забирать в момент реальной потребности»). Массовый обход в 05:00 МСК
   * ходит по всем аккаунтам и сам упирается в лимит вендора по сети
   * (`HTTP 429`, код 1400011431): 15.12.2026 пул из 179 аккаунтов дал 25 отказов
   * подряд и ноль очков. Клетка теперь берётся в момент выдачи
   * (`claimForIssue`), а обход по умолчанию лишь сверяет учёт.
   *
   * Ручной забор по всему пулу — осознанный режим (`claim: true`).
   */
  claim?: boolean;
  /** Текущий момент (тесты). */
  now?: Date;
};

/**
 * Обойти аккаунты и забрать сегодняшние бонусы.
 *
 * Аккаунты без живой цепочки токенов пропускаются: забрать бонус без access нельзя,
 * а новый вход делает владелец (device-flow).
 */
export async function sweepDailyBonus(
  options: DailyBonusSweepOptions = {},
): Promise<DailyBonusSweepReport> {
  const now = options.now ?? new Date();
  const date = moscowToday(now);

  const accounts = await db
    .select({ id: accountsAccount.id, userId: accountsAccount.userId })
    .from(accountsAccount)
    .where(
      options.userId === undefined
        ? sql`true`
        : eq(accountsAccount.userId, options.userId),
    )
    .orderBy(accountsAccount.id);

  const report: DailyBonusSweepReport = {
    date,
    total: accounts.length,
    accounts: 0,
    claimed: 0,
    already: 0,
    skipped: 0,
    failed: 0,
    vendorFailed: 0,
    aborted: false,
    points: 0,
    byCell: {},
    ids: [],
  };

  // ЛЕНИВЫЙ РЕЖИМ (решение владельца 15.12.2026): суточную клетку забираем в момент
  // реальной потребности — в момент выдачи аккаунта (`claimForIssue`). Массовый
  // обход по всему пулу в 05:00 МСК не идёт: вендор режет такую серию лимитом по сети
  // (`HTTP 429`, код 1400011431), и пул из полутора сотен аккаунтов превращается в
  // 25 отказов подряд и ноль очков. Обход по умолчанию НИЧЕГО не забирает и в вендор
  // НЕ ходит.
  if (options.claim !== true) {
    report.lazy = true;
    return report;
  }

  for (const account of accounts) {
    if (options.limit && report.ids.length >= options.limit) break;
    report.accounts += 1;

    // Пауза между попытками: серия заборов подряд — это ровно то, что вендор режет.
    if (report.accounts > 1) {
      await sleep(SWEEP_CLAIM_PAUSE_MS);
    }

    // ОДИН сбойный аккаунт не должен обрывать весь обход: у остальных без забора
    // клетка вендора не сдвинется, и серия дней подряд у них порвётся. Поэтому тело
    // аккаунта — в try/catch, а сбой считаем неудачей и идём дальше (живая находка
    // 18.11: исключение на одном аккаунте убивало обход целиком — и сутки обхода
    // терялись целиком).
    try {
      // Живой access: протухший цепочкой обновляем (refresh остаётся у нас), обрубленную
      // цепочку получить нечем — аккаунт пропускаем.
      const access = await liveAccessToken(account.id, now);
      if (!access) {
        report.skipped += 1;
        continue;
      }

      const claim = await claimDailyBonus(access, OWNER_TIMEZONE);
      if (!claim.ok) {
        report.failed += 1;
        // Лимит вендора по сети (`HTTP 429`, код 1400011431) — это НЕ отказ по
        // аккаунту: сеть исчерпала лимит «активных» аккаунтов. Дальше идти бессмысленно
        // (каждый следующий запрос — ещё один 429), поэтому обход останавливается, а
        // выдаче объявляется остыновка.
        if (claim.error === 'rate_limited') {
          report.vendorFailed += 1;
          report.aborted = true;
          noteRateLimited();
          await sleep(RATE_LIMIT_BACKOFF_MS);
          break;
        }
        // Сбой ВЕНДОРА — не ошибка по аккаунту. Факт забора не теряем: пишем в
        // леджер строку «забора не было» (иначе у полутора сотен аккаунтов запись
        // за сутки просто выпадала, и учёт считал их «не обойдёнными»).
        if (claim.error === 'vendor_unavailable') {
          report.vendorFailed += 1;
          await markBonusVendorFailure(account.userId, account.id, date, now);
          // Вендор лежит — не долбим его по всем аккаунтам: после трёх подряд
          // таких отказов обход останавливаем (следующий прогон — по расписанию).
          if (report.vendorFailed >= VENDOR_FAILURE_ABORT) {
            report.aborted = true;
            break;
          }
        }
        continue;
      }

      const { claim_result, claim_id, day_no, points, expire_at_ms, panel } = claim.data;
      const today = panel?.days.find((d) => d.is_today) ?? null;
      await writeBonusRow({
        userId: account.userId,
        accountId: account.id,
        date,
        dayNo: day_no ?? today?.day_no ?? 0,
        points: points ?? today?.points ?? 0,
        status: today?.status ?? 0,
        claimResult: claim_result,
        claimId: claim_id,
        expireAt: expire_at_ms ? new Date(expire_at_ms).toISOString() : null,
        now,
      });

      if (claim_result === CLAIM_RESULT_CLAIMED) report.claimed += 1;
      else if (claim_result === CLAIM_RESULT_ALREADY) report.already += 1;
      else report.failed += 1;

      const cell = day_no ?? today?.day_no ?? 0;
      report.byCell[cell] = (report.byCell[cell] ?? 0) + 1;
      report.points += points ?? today?.points ?? 0;
      report.ids.push(account.id);
    } catch (error) {
      report.failed += 1;
      console.error('[minimax/daily-bonus] аккаунт %d: сбой обхода', account.id, error);
    }
  }

  return report;
}

/** Что записать в строку леджера. */
type BonusRowWrite = {
  userId: number;
  accountId: number;
  /**
   * Московская дата суток (ключ строки в БД).
   *
   * Ключ строки леджера — `UNIQUE (account_id, used_on)`, и менять его нельзя:
   * живая проба продан 01.12.2026 показала, что под ключом «аккаунт × операционные
   * сутки» у 74 аккаунтов в одних сутках оказалось бы ДВЕ клетки (забор в 05:00
   * МСК клетки N и забор потребителя в 00:00–03:00 МСК клетки N+1) — такой
   * индекс стёр бы вторую клетку.
   */
  date: string;
  /** Клетка вендора (1..7). */
  dayNo: number;
  /** Номинал клетки. */
  points: number;
  /** Статус клетки панели: 2 — можно забрать, 3 — забрано. */
  status: number;
  /** Результат забора: 1 — забрали мы, 2 — клетку забрали до нас. */
  claimResult: number;
  /** Идентификатор забора вендора (один на вендорские сутки). */
  claimId: string | null;
  /** До какого момента бонус жив. */
  expireAt: string | null;
  now: Date;
};

/**
 * Записать (или обновить) строку леджера.
 *
 * ## Правила
 *
 * 1. **Одна строка — один забор.** Если строка с тем же `claim_id` уже есть, обновляем
 *    её (та же клетка); иначе пишем строку за текущую московскую дату. Так в леджере не
 *    появляется двух строк об одном заборе, и по `claim_id` всегда видно, чья клетка.
 * 2. **«Забрали мы» не понижается.** Повторный забор в те же сутки возвращает 2, и без
 *    этой оговорки наши свежие очки считались бы потраченными, а аккаунты выпадали бы
 *    из выдачи (жалоба владельца 18.11).
 * 3. **Новая клетка — чистая строка.** Если `claim_id` не совпал, строка описывает
 *    ДРУГУЮ клетку: отметка о прежней выдаче (кому и когда отдали) обнуляется — иначе
 *    свежая клетка выглядела бы уже отданной.
 */
async function writeBonusRow(row: BonusRowWrite): Promise<void> {
  // 1. Строка с тем же забором — та же клетка: обновляем её.
  if (row.claimId) {
    const [same] = await db
      .select({
        id: accountsDailyBonus.id,
        claimResult: accountsDailyBonus.claimResult,
        remaining: accountsDailyBonus.remaining,
      })
      .from(accountsDailyBonus)
      .where(
        and(
          eq(accountsDailyBonus.accountId, row.accountId),
          eq(accountsDailyBonus.claimId, row.claimId),
        ),
      )
      .limit(1);
    if (same) {
      const ours =
        row.claimResult === CLAIM_RESULT_CLAIMED || same.claimResult === CLAIM_RESULT_CLAIMED;
      await db
        .update(accountsDailyBonus)
        .set({
          dayNo: row.dayNo,
          points: row.points,
          // Остаток: наша клетка — номинал; чужая — то, что помечено сторожем
          // (0 = «проверено, пусто»), его не затираем.
          remaining: ours ? row.points : same.remaining,
          status: row.status,
          claimResult: ours ? CLAIM_RESULT_CLAIMED : row.claimResult,
          claimId: row.claimId,
          expireAt: row.expireAt,
          checkedAt: row.now.toISOString(),
          // Отметка о выдаче — от ЭТОЙ клетки (claim_id тот же), сохраняем.
        })
        .where(eq(accountsDailyBonus.id, same.id));
      return;
    }
  }

  // 2. Строки с таким забором нет — ищем строку за московскую дату.
  //
  //    Ищем по ТОЧНОМУ ключу строки — `(account_id, used_on)`. Именно он стоит
  //    уникальным индексом в БД (`accounts_daily_bonus_account_day_uq`), и
  //    искать по чему-то другому нельзя: живая проба продан 01.12.2026 показала,
  //    что у 74 аккаунтов в одних операционных сутках лежат ДВЕ клетки (забор
  //    в 05:00 МСК клетки N и забор потребителя в 00:00–03:00 МСК клетки N+1).
  //    Поиск по «аккаунт × операционные сутки» нашёл бы одну из двух и стёр бы
  //    вторую — то есть сломал бы выдачу.
  //
  //    Граница суток при этом не теряется: день клетки считается ПРОИЗВОДНО от
  //    момента забора (`operationalDayKey`, `lib/accounts/accounting.ts`), и
  //    именно он определяет, в какие сутки попадёт забор в отчётности. Окно
  //    00:00–03:00 МСК не выбрасывает бонус в чужой день — день выводится из
  //    момента, а не из календарной даты строки.
  //
  //    Обратной записи истории нет: переписывать прошлое без решения владельца
  //    нельзя.
  const [existing] = await db
    .select({
      id: accountsDailyBonus.id,
      claimId: accountsDailyBonus.claimId,
      claimResult: accountsDailyBonus.claimResult,
      remaining: accountsDailyBonus.remaining,
      handedAt: accountsDailyBonus.handedAt,
      handedToProjectId: accountsDailyBonus.handedToProjectId,
      handedPoints: accountsDailyBonus.handedPoints,
    })
    .from(accountsDailyBonus)
    .where(
      and(
        eq(accountsDailyBonus.accountId, row.accountId),
        eq(accountsDailyBonus.usedOn, row.date),
      ),
    )
    .limit(1);

  if (!existing) {
    await db.insert(accountsDailyBonus).values({
      userId: row.userId,
      accountId: row.accountId,
      usedOn: row.date,
      dayNo: row.dayNo,
      points: row.points,
      remaining: row.claimResult === CLAIM_RESULT_CLAIMED ? row.points : null,
      status: row.status,
      claimResult: row.claimResult,
      claimId: row.claimId,
      expireAt: row.expireAt,
      claimedAt: row.now.toISOString(),
      checkedAt: row.now.toISOString(),
    });
    return;
  }

  // Та же клетка или другая? От этого зависит, чья отметка о выдаче.
  const sameCell = existing.claimId === row.claimId;
  const ours =
    row.claimResult === CLAIM_RESULT_CLAIMED ||
    (sameCell && existing.claimResult === CLAIM_RESULT_CLAIMED);
  await db
    .update(accountsDailyBonus)
    .set({
      dayNo: row.dayNo,
      points: row.points,
      remaining: ours ? row.points : sameCell ? existing.remaining : null,
      status: row.status,
      claimResult: ours ? CLAIM_RESULT_CLAIMED : row.claimResult,
      claimId: row.claimId,
      expireAt: row.expireAt,
      checkedAt: row.now.toISOString(),
      // Отметка о выдаче относится к ПРЕЖНЕЙ клетке, если клетка сменилась: чистим.
      handedAt: sameCell ? existing.handedAt : null,
      handedToProjectId: sameCell ? existing.handedToProjectId : null,
      handedPoints: sameCell ? existing.handedPoints : null,
    })
    .where(eq(accountsDailyBonus.id, existing.id));
}

/**
 * Отметить: забор не состоялся из-за вендора.
 *
 * Факт забора не теряется: у аккаунта появляется строка леджера с признаком
 * «забора не было» (`claim_result = 0`, остаток не знаем). Раньше сбой вендора
 * просто не писал ничего, и за сутки у полутора сотен аккаунтов запись выпадала
 * целиком — учёт считал их «не обойдёнными», хотя вендор просто лежал.
 *
 * Хорошая строка (забор состоялся, клетка отдана) НЕ затирается: сбой вендора не
 * должен стирать факт забора. Поэтому здесь только вставка, если строки нет.
 */
export async function markBonusVendorFailure(
  userId: number,
  accountId: number,
  date: string,
  now: Date = new Date(),
): Promise<void> {
  const [existing] = await db
    .select({ id: accountsDailyBonus.id })
    .from(accountsDailyBonus)
    .where(
      and(
        eq(accountsDailyBonus.accountId, accountId),
        eq(accountsDailyBonus.usedOn, date),
      ),
    )
    .limit(1);
  if (existing) {
    // Строка есть — факт забора важнее сбоя; трогаем только отметку «когда видели».
    await db
      .update(accountsDailyBonus)
      .set({ checkedAt: now.toISOString() })
      .where(eq(accountsDailyBonus.id, existing.id));
    return;
  }
  await db.insert(accountsDailyBonus).values({
    userId,
    accountId,
    usedOn: date,
    dayNo: 0,
    points: 0,
    // Остаток не знаем: вендор не ответил, а не «очков нет».
    remaining: null,
    status: 0,
    // 0 — забора не было (в отличие от 1 «забрали мы» и 2 «забрали до нас»).
    claimResult: 0,
    claimId: null,
    expireAt: null,
    claimedAt: now.toISOString(),
    checkedAt: now.toISOString(),
  });
}

/**
 * Кому принадлежит клетка по идентификатору забора вендора.
 *
 * `ours` — клетку забрали мы (утренний обход или забор при выдаче): очки наши, и если
 * их ещё не отдавали (`handed === false`) — свежие.
 *
 * `handed` — эту клетку уже отдавали потребителю: очки могли быть потрачены, отдавать
 * аккаунт второй раз нельзя.
 */
export type ClaimOwnership = {
  ours: boolean;
  handed: boolean;
};

export async function claimOwnership(
  accountId: number,
  claimId: string | null,
): Promise<ClaimOwnership> {
  if (!claimId) return { ours: false, handed: false };
  const rows = await db
    .select({
      claimResult: accountsDailyBonus.claimResult,
      handedAt: accountsDailyBonus.handedAt,
    })
    .from(accountsDailyBonus)
    .where(
      and(
        eq(accountsDailyBonus.accountId, accountId),
        eq(accountsDailyBonus.claimId, claimId),
      ),
    );
  if (rows.length === 0) return { ours: false, handed: false };
  return {
    ours: rows.some((row) => row.claimResult === CLAIM_RESULT_CLAIMED),
    handed: rows.some((row) => row.handedAt !== null),
  };
}

/**
 * Своя свежая клетка за сегодня, которую ещё не отдавали.
 *
 * Ищем в леджере по аккаунту и московской дате: строка, где `claim_result = 1`
 * (забрали МЫ) и `handed_at` пуст (не отдавали). Если такая есть — клетку можно
 * отдать без нового обращения к вендору.
 */
async function reusableCell(
  accountId: number,
  date: string,
): Promise<{ dayNo: number; points: number; claimId: string | null; expireAt: string | null } | null> {
  const [row] = await db
    .select({
      dayNo: accountsDailyBonus.dayNo,
      points: accountsDailyBonus.points,
      claimId: accountsDailyBonus.claimId,
      expireAt: accountsDailyBonus.expireAt,
      claimResult: accountsDailyBonus.claimResult,
      handedAt: accountsDailyBonus.handedAt,
    })
    .from(accountsDailyBonus)
    .where(
      and(
        eq(accountsDailyBonus.accountId, accountId),
        eq(accountsDailyBonus.usedOn, date),
        eq(accountsDailyBonus.claimResult, CLAIM_RESULT_CLAIMED),
      ),
    )
    .limit(1);
  if (!row || row.handedAt !== null) return null;
  // Клетка без очков — брать нечего (взять её у вендора ещё можно).
  if ((row.points ?? 0) <= 0) return null;
  return {
    dayNo: row.dayNo ?? 0,
    points: row.points ?? 0,
    claimId: row.claimId,
    expireAt: row.expireAt,
  };
}

/** Факт забора при выдаче — что вендор ответил и чья это клетка. */
export type IssueClaim = {  /** Клетку забрали МЫ и её ещё не отдавали → аккаунт можно отдавать. */
  ours: boolean;
  /** Эту клетку уже отдавали потребителю. */
  handed: boolean;
  /** Клетка вендора (1..7). */
  dayNo: number;
  /** Номинал клетки (400 / 1000). */
  points: number;
  /** Идентификатор забора вендора. */
  claimId: string | null;
  /** Результат забора вендора: 1 — забрали, 2 — уже было. */
  claimResult: number;
  /** До какого момента бонус жив (ISO). */
  expireAt: string | null;
};

/** Итог забора при выдаче — с честной причиной, если забора не было. */
export type ClaimForIssueResult =
  | { ok: true; claim: IssueClaim }
  | {
      ok: false;
      /** Что именно сломалось: `vendor_unavailable` — вендор не ответил (5xx/сеть). */
      error: ClaimError;
      message?: string;
      /** HTTP-статус ответа вендора — в аудит и в разбор причин. */
      status?: number;
      /** Код вендора из `base_resp.status_code` (например 1406011050). */
      vendorCode?: number;
    };

/**
 * Забрать бонус аккаунта В МОМЕНТ ВЫДАЧИ и понять, чья это клетка.
 *
 * Заказ владельца 20.11: «Просит токен, ты берешь токен, активируешь на нем бонус
 * какой там есть, и если он активировался, то отдаешь потребителю, а если не
 * активировался, то аккаунт отправляешь в конец очереди карусели и берешь новый
 * токен по порядку и снова пытаешься активировать бонус».
 *
 * Возвращает `ours: false`, когда клетку забрали не мы (очки у потребителя и потрачены)
 * или когда её уже отдавали: такой аккаунт уходит в конец очереди, а мы берём следующий.
 *
 * Отказ вендора — это «не знаю», а не «очков нет»: вызывающий решает сам. Поэтому в
 * отказе остаются HTTP-статус и код вендора — по ним видно, чей сбой стоит за
 * отказом (живой случай 11.12: HTTP 500 и код 1406011050).
 */
export async function claimForIssue(params: {
  userId: number;
  accountId: number;
  access: string;
  timezoneId: string;
  /** Московская дата (ключ строки леджера). */
  date: string;
  now?: Date;
}): Promise<ClaimForIssueResult> {
  const now = params.now ?? new Date();

  // ПЕРЕИСПОЛЬЗОВАНИЕ (решение владельца 15.12.2026: «уже полученные токены
  // переиспользовать вместо повторного claim»).
  //
  // Если клетку забрали МЫ и её ещё не отдавали — вендору звонить не нужно: клетка
  // наша и свежая, леджер её знает. Лишний `signin/claim` — это лишний запрос в
  // сеть, а сеть у вендора под лимитом (код 1400011431). Поэтому сначала смотрим
  // леджер, и только если своей свежей клетки нет — идём к вендору.
  const reused = await reusableCell(params.accountId, params.date);
  if (reused) {
    return {
      ok: true,
      claim: {
        ours: true,
        handed: false,
        dayNo: reused.dayNo,
        points: reused.points,
        claimId: reused.claimId,
        claimResult: CLAIM_RESULT_CLAIMED,
        expireAt: reused.expireAt,
      },
    };
  }

  const claim = await claimDailyBonus(params.access, params.timezoneId);
  if (!claim.ok) {
    if (claim.error === 'rate_limited') {
      // Лимит вендора по сети: помечаем остыновку, чтобы следующая выдача не
      // стучалась в него подряд (backoff).
      noteRateLimited(now.getTime());
    } else {
      clearRateLimited();
    }
    return {
      ok: false,
      error: claim.error,
      message: claim.message,
      status: claim.status,
      vendorCode: claim.vendorCode,
    };
  }
  clearRateLimited();

  const { claim_result, claim_id, day_no, points, expire_at_ms, panel } = claim.data;
  const today = panel?.days.find((day) => day.is_today) ?? null;
  const dayNo = day_no ?? today?.day_no ?? 0;
  const nominal = points ?? today?.points ?? 0;
  const status = today?.status ?? 0;

  // Забрали сейчас — клетка наша, очки свежие (потребитель их ещё не видел).
  // Забрали раньше — смотрим леджер: там видно, наша это клетка и отдавали ли её.
  const ownership =
    claim_result === CLAIM_RESULT_CLAIMED
      ? { ours: true, handed: false }
      : await claimOwnership(params.accountId, claim_id);

  await writeBonusRow({
    userId: params.userId,
    accountId: params.accountId,
    date: params.date,
    dayNo,
    points: nominal,
    status,
    // «Забрали мы» — навсегда наша клетка: повторный забор возвращает 2, и без
    // этой оговорки наши свежие очки считались бы потраченными.
    claimResult: ownership.ours ? CLAIM_RESULT_CLAIMED : CLAIM_RESULT_ALREADY,
    claimId: claim_id,
    expireAt: expire_at_ms ? new Date(expire_at_ms).toISOString() : null,
    now,
  });

  return {
    ok: true,
    claim: {
      ours: ownership.ours,
      handed: ownership.handed,
      dayNo,
      points: nominal,
      claimId: claim_id,
      claimResult: claim_result,
      expireAt: expire_at_ms ? new Date(expire_at_ms).toISOString() : null,
    },
  };
}

/**
 * Записать выдачу: кому отдали аккаунт и сколько очков он нёс.
 *
 * Пишется в ту же строку леджера, что и забор, — вся история аккаунта за сутки в
 * одном месте.
 *
 * **Строка — по забору, а не по дате.** Отметку о выдаче пишем в строку с тем же
 * `claim_id`: вендорские сутки и наши московские — разные календари (в окне
 * 00:00–03:00 МСК наши сутки уже сменились, а вендорские — ещё нет), и строка «по
 * дате» оказалась бы не про ту клетку.
 *
 * Без `claimId` ищем по дате строки (`used_on`) — как и раньше: это точный ключ
 * строки леджера, и никакая другая строка под него не подставится.
 */
export async function markBonusHanded(
  accountId: number,
  date: string,
  projectId: number | null,
  points: number | null,
  now: Date = new Date(),
  claimId?: string | null,
): Promise<void> {
  const [row] = claimId
    ? await db
        .select({ id: accountsDailyBonus.id })
        .from(accountsDailyBonus)
        .where(
          and(
            eq(accountsDailyBonus.accountId, accountId),
            eq(accountsDailyBonus.claimId, claimId),
          ),
        )
        .limit(1)
    : await db
        .select({ id: accountsDailyBonus.id })
        .from(accountsDailyBonus)
        .where(
          and(
            eq(accountsDailyBonus.accountId, accountId),
            eq(accountsDailyBonus.usedOn, date),
          ),
        )
        .limit(1);
  if (!row) return;
  await db
    .update(accountsDailyBonus)
    .set({
      handedToProjectId: projectId,
      handedAt: now.toISOString(),
      handedPoints: points,
      // Остаток НЕ трогаем: это «сколько очков лежит по нашим данным», а не
      // «сколько отдали». Помечать аккаунт пустым (остаток = 0) — дело сторожа.
    })
    .where(eq(accountsDailyBonus.id, row.id));
}

/**
 * Записать настоящий остаток очков аккаунта (панель `credit/details`).
 *
 * `remaining` в леджере — это «остаток по панели (сколько ещё не потрачено);
 * null — не знаем» (так и написано в схеме миграции 0035). Номинал клетки
 * (400/1000) — другое число: это сколько даёт клетка, а не сколько осталось.
 *
 * Поэтому остаток пишет ТОТ, кто его знает: выдача (она читает панель). Обход в
 * 05:00 МСК остаток не знает и не выдумывает его.
 *
 * Ноль в остатке — честный факт панели: аккаунт без очков (он не «мёртвый», просто
 * сегодняшние очки потрачены, а завтра придёт новый грант).
 */
export async function markBonusRemaining(
  accountId: number,
  date: string,
  remaining: number | null,
  now: Date = new Date(),
): Promise<void> {
  const [row] = await db
    .select({ id: accountsDailyBonus.id })
    .from(accountsDailyBonus)
    .where(
      and(
        eq(accountsDailyBonus.accountId, accountId),
        eq(accountsDailyBonus.usedOn, date),
      ),
    )
    .limit(1);
  if (!row) return;
  await db
    .update(accountsDailyBonus)
    .set({
      remaining: remaining === null ? null : Math.round(remaining),
      // Отметка «когда последний раз видели состояние по панели» — сейчас.
      checkedAt: now.toISOString(),
    })
    .where(eq(accountsDailyBonus.id, row.id));
}

/**
 * Сводка за сутки: забрали / отдали / потрачено / осталось.
 *
 * **Из того же леджера и по тем же правилам**, что и все остальные блоки
 * (промт КАРМАНА #458): «потрачено» — это очки, которые ФАКТИЧЕСКИ сгорели, а
 * «осталось» — остаток по единому источнику. Раньше здесь жила вторая трактовка
 * «потрачено» (очки клеток, которые забрал потребитель мимо нас), и из-за неё
 * в логе обхода и на экране стояли разные числа об одном и том же.
 */
export type DailyBonusStats = {
  /** Ключ операционных суток ('YYYY-MM-DD'). */
  date: string;
  /** Сколько аккаунтов клетку забрали за сутки. */
  accounts: number;
  /** Забрали мы (claim_result = 1). */
  claimed: number;
  /** Клетку забрал потребитель мимо нас (claim_result ≠ 1). */
  already: number;
  /** Очки клеток, которые забрал потребитель мимо нас. */
  alreadyPoints: number;
  /** Очки забрали мы за сутки. */
  points: number;
  /** Сколько аккаунтов отдали. */
  handed: number;
  /** Сколько очков отдали. */
  handedPoints: number;
  /** Сколько клеток СГОРЕЛО (фактический расход). */
  spent: number;
  /** Сколько очков сгорело (фактический расход). */
  spentPoints: number;
  /** Осталось в банке: наши клетки, которые мы ещё не отдали. */
  leftPoints: number;
  /**
   * Сколько аккаунтов несут тысячные очки — по ЛЕДЖЕРУ (правда), а не по модели
   * клетки: модель с вендором расходилась у 274 строк из 416.
   */
  thousands: number;
  /** Клетка → аккаунтов. */
  byCell: { cell: number; accounts: number; points: number }[];
  /** Комната-потребитель → аккаунтов. */
  byProject: { project: string; accounts: number; points: number }[];
};

/**
 * Сводка за сутки — из ЕДИНОГО источника правды (леджер `accounts_daily_bonus`).
 *
 * @param date ключ операционных суток ('YYYY-MM-DD'). Обход идёт в 05:00 МСК, и
 *   его московская дата в этот момент совпадает с ключом суток.
 */
export async function dailyBonusStats(
  date: string = moscowToday(),
): Promise<DailyBonusStats> {
  const view = await accountingViewAll(new Date(), { from: date, to: date });
  const day = view.report.days.find((item) => item.day === date);
  const cells = view.cells.filter((cell) => cell.claimedDay === date);

  const byCell = new Map<number, { accounts: number; points: number }>();
  for (const cell of cells) {
    const item = byCell.get(cell.cell) ?? { accounts: 0, points: 0 };
    item.accounts += 1;
    item.points += cell.points;
    byCell.set(cell.cell, item);
  }

  const byProject = new Map<string, { accounts: number; points: number }>();
  for (const cell of view.cells) {
    if (!cell.handed || cell.handedDay !== date) continue;
    const name =
      cell.projectId === null ? '(без комнаты)' : (view.projectNames.get(cell.projectId) ?? '—');
    const item = byProject.get(name) ?? { accounts: 0, points: 0 };
    item.accounts += 1;
    item.points += cell.handedPoints ?? 0;
    byProject.set(name, item);
  }

  return {
    date,
    accounts: day?.claimedAccounts ?? 0,
    claimed: day?.collected ?? 0,
    already: day?.consumerClaimed ?? 0,
    alreadyPoints: day?.consumerClaimedPoints ?? 0,
    points: day?.collectedPoints ?? 0,
    handed: day?.handed ?? 0,
    handedPoints: day?.handedPoints ?? 0,
    spent: day?.spent ?? 0,
    spentPoints: day?.spentPoints ?? 0,
    leftPoints: view.report.balance.points,
    thousands: day?.thousands ?? 0,
    byCell: [...byCell.entries()]
      .map(([cell, v]) => ({ cell, ...v }))
      .sort((a, b) => a.cell - b.cell),
    byProject: [...byProject.entries()]
      .map(([project, v]) => ({ project, ...v }))
      .sort((a, b) => b.accounts - a.accounts),
  };
}

/**
 * Сводка по **операционным суткам** — окну 05:00→05:00 МСК (заказ владельца 21.11).
 *
 * ## Почему не календарный день
 *
 * У Кармана сутки начинаются в 05:00 МСК: в этот момент утренний обход забирает
 * бонус по всем аккаунтам, и с этого момента очки на них свежие. Значит «сегодня» у
 * владельца — это окно `[D 05:00, D+1 05:00)`, а не календарная дата D.
 *
 * Панель считала по календарной дате (`dailyBonusStats(moscowToday())`), и из-за
 * этого в ночные часы показывала «почти пустой» новый день: между 00:00 и 05:00 МСК
 * календарная дата уже сменилась, а сутки — ещё нет. Владелец цифры не узнавал.
 *
 * ## Что считаем по окну, а что — «на сейчас»
 *
 * - **Поток** (окно): сколько забрали, сколько отдали, сколько забрал потребитель —
 *   по времени события (`claimed_at` / `handed_at`).
 * - **Остаток** (на сейчас, не окно): наши клетки, которые ещё не отдали. Это сток,
 *   а не поток: он копится сутками и в окно не вписывается.
 *
 * ## Почему по времени события, а не по `used_on`
 *
 * `used_on` — московская календарная дата строки леджера. У вендора свои сутки
 * (смена в 21:00 МСК), поэтому забор в 00:00–03:00 МСК попадает в `used_on` следующей
 * календарной даты, хотя по нашим суткам он ещё внутри текущих. По времени события
 * окно всегда сходится само с собой: что забрали в окно — то и отдали в окно.
 *
 * ## Темп
 *
 * Темп — сколько очков мы отдаём за операционные сутки, по срезу последних полных
 * операционных суток. Источник — леджер (`handed_points`), а не журнал активаций:
 * журнал считает момент активации, леджер — момент выдачи, и для вопроса «хватает ли
 * токенов на день» нужен именно расход.
 *
 * **Срез показывает фактические дни с данными**, а не весь окно: леджер живёт с
 * 18.11, и окно «11.11—20.11» на панели выглядело как десять суток среднего,
 * хотя среднее считалось по трём (21.11: 40 533 очк./сутки = 121 600 за 18—20.11).
 *
 * ## Остаток — раздельно «сегодня» и «с прошлых суток» (заказ владельца 21.11)
 *
 * «На аккаунтах 173 200 (141 акк.)» — две разные вещи в одной строке: клетки,
 * забранные СЕГОДНЯ (свежие очки, их ещё можно отдать потребителю), и клетки
 * прошлых суток, которые никто не забрал. Владелец читал это как «осталось
 * сегодня» — и получал число больше дневного забора. Теперь строки две.
 *
 * ## Форма — одна, в `lib/accounts/accounting.ts`
 *
 * Сама форма сводки объявлена там (`OperationalBonusStats`), рядом с
 * `AccountingReport`, `AccountingDay` и `AccountingBalance` — там уже живут
 * формы фактов учёта. Раньше она была объявлена здесь, и это была вторая
 * копия: в `lib/accounts/pool-stats.ts` она повторялась ещё раз
 * (`BonusStatsView`, 26 полей), а страница раздела переносила её в третий
 * раз — «поле в поле». Копия правила разъезжается молча: `BonusStatsView`
 * была объявлена отдельно, поэтому новое поле сводки в неё не попадало, и
 * панель показывала бы неполные данные — без ошибки компиляции. Здесь форма
 * только используется (и переэкспортируется — прежний публичный контракт
 * модуля сохранён).
 */
export type { OperationalBonusStats };

const DAY_MS = 24 * 3_600_000;

/**
 * Сводка по **операционным суткам** — окну 05:00→05:00 МСК (заказ владельца 21.11,
 * переписано 01.12.2026 по промту КАРМАНА #458).
 *
 * ## Почему не календарный день
 *
 * У Кармана сутки начинаются в 05:00 МСК: в этот момент утренний обход забирает
 * бонус по всем аккаунтам, и с этого момента очки на них свежие. Значит «сегодня» у
 * владельца — это окно `[D 05:00, D+1 05:00)`, а не календарная дата D.
 *
 * ## Откуда цифры
 *
 * **Из одного источника — леджера `accounts_daily_bonus`** (канонический отчёт
 * `lib/services/accounting.ts`). Раньше свод собирался девятью отдельными
 * запросами по разным окнам, а «потрачено» в соседнем блоке считалось из трёх
 * пересекающихся групп — из-за этого цифры в разных блоках расходились. Теперь
 * оба блока читают ОДНИ и те же числа, и расхождение между ними равно нулю.
 *
 * ## Что считаем по окну, а что — «на сейчас»
 *
 * - **Поток** (окно): сколько забрали, сколько отдали, сколько забрал потребитель —
 *   по времени события (`claimed_at` / `handed_at` / `spent_at`).
 * - **Остаток** (на сейчас, не окно): наши клетки, которые ещё не отдали. Это сток,
 *   а не поток: он копится сутками и в окно не вписывается.
 */
export async function operationalBonusStats(
  user: SessionUser,
  now: Date = new Date(),
  view?: AccountingView,
): Promise<OperationalBonusStats> {
  const { report, cells, projectNames } = view ?? (await accountingView(user, now));
  const from = operationalDayStart(now);
  const to = new Date(from.getTime() + DAY_MS);
  const fromIso = from.toISOString();
  const toIso = to.toISOString();

  const today = report.days.find((day) => day.day === report.today);

  // Куда ушло по комнатам-потребителям (сырые названия комнат, как и раньше).
  const byProjectMap = new Map<string, { project: string; accounts: number; points: number }>();
  for (const cell of cells) {
    if (!cell.handed || cell.handedDay !== report.today) continue;
    const name =
      cell.projectId === null
        ? '(без комнаты)'
        : (projectNames.get(cell.projectId) ?? '—');
    const item = byProjectMap.get(name) ?? { project: name, accounts: 0, points: 0 };
    item.accounts += 1;
    item.points += cell.handedPoints ?? 0;
    byProjectMap.set(name, item);
  }

  const date = report.today;
  const toDate = moscowToday(to);

  return {
    from: fromIso,
    to: toIso,
    date,
    firstDay: report.firstDay,
    label: `${formatShortDate(date)} → ${formatShortDate(toDate)}`,
    collected: today?.collected ?? 0,
    collectedPoints: today?.collectedPoints ?? 0,
    consumerTaken: today?.consumerClaimed ?? 0,
    consumerTakenPoints: today?.consumerClaimedPoints ?? 0,
    failed: today?.failed ?? 0,
    claimedAccounts: today?.claimedAccounts ?? 0,
    visitedAccounts: today?.visitedAccounts ?? 0,
    handed: today?.handed ?? 0,
    handedPoints: today?.handedPoints ?? 0,
    stockPoints: report.balance.points,
    stockAccounts: report.balance.accounts,
    stockCells: report.balance.cells,
    thousands: today?.thousands ?? 0,
    freshPoints: report.balance.freshPoints,
    freshCells: report.balance.freshCells,
    freshAccounts: report.balance.freshAccounts,
    freshThousands: report.balance.freshThousands,
    freshThousandsPoints: report.balance.freshThousandsPoints,
    olderPoints: report.balance.olderPoints,
    olderCells: report.balance.olderCells,
    cells: report.cells,
    seriesBroken: report.seriesBroken,
    pointsPerDay: report.pointsPerDay,
    sliceDays: report.sliceDays,
    sliceFrom: report.sliceFrom,
    sliceTo: report.sliceTo,
    byProject: [...byProjectMap.values()].sort((a, b) => b.points - a.points),
  };
}
