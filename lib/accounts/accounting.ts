/**
 * Учёт аккаунтов и очков — ОДИН источник правды (промт КАРМАНА #458).
 *
 * ## Что было не так (заказ владельца 01.12.2026)
 *
 * «В одном месте одно показывает, в другом месте совсем другие цифры по таким же
 * позициям… Мне надо знать, сколько аккаунтов тратится в день, какие аккаунты
 * тратятся и по сколько очков на них».
 *
 * Разбор по коду (не по документации) показал три разные таблицы, из которых
 * считались одни и те же вещи:
 *
 * | Источник | Что считали | Чем был плох |
 * |---|---|---|
 * | `accounts_daily_bonus` (леджер) | забор клетки, выдача, остаток | правда вендора, но дневные ряды по КАЛЕНДАРНОЙ дате |
 * | `accounts_usage` (журнал) | активации, очки, проекты | очки перетирались наблюдением потребителя — до МОДЕЛЬНОЙ догадки |
 * | `secrets_audit` | выдачи (текст) | разбирается регуляркой; счётчиками не был |
 *
 * В «Текучке» (заказ 23.11) «потрачено» собиралось из трёх пересекающихся групп
 * (выдали / клетку забрал потребитель / вручную владельцем) — одно и то же
 * событие попадало в итог дважды, а «потрачено» на деле означало **число
 * активаций**, а не расход очков.
 *
 * ## Что это за модуль
 *
 * **Единая правда — леджер `accounts_daily_bonus`.** Он единственный знает всё
 * нужное про клетку: кто её забрал (мы или потребитель), какая это клетка
 * вендора и сколько очков она несёт, кому и когда мы её отдали и когда очки
 * **фактически сгорели**. Журнал активаций остаётся журналом СОБЫТИЙ (кто
 * активировал аккаунт — это нужно недельной квоте), аудит остаётся сырой
 * записью для следствия, но ни один экран не считает по ним расход.
 *
 * ## Граница суток — одна
 *
 * Операционные сутки Кармана — **05:00 → 05:00 МСК** (в этот момент утренний
 * обход забирает бонус по всем аккаунтам). Ключ суток — `operationalDayKey()`
 * ОТ САМОГО МОМЕНТА СОБЫТИЯ, а не календарная дата строки: забор в окне
 * 00:00–03:00 МСК относится к ПРЕДЫДУЩИМ суткам (по живым данным на проде
 * 01.12 таких строк 82 из 2157 — они и были «бонусом в чужом дне»).
 *
 * ## Честность про «потрачено»
 *
 * **Фактическое списание очков вендор не отдаёт.** Панель MiniMax показывает
 * номинал клетки, а не остаток (`bonus_points` всегда 0 — проверено 18.11), и
 * ответ на забор отдаёт номинал, а не остаток. Значит «сколько очков потребитель
 * реально сжёг» узнать нельзя.
 *
 * Что можно и что мы считаем:
 *
 * - **отдано** — измеримо точно: клетка, очки, кому, когда (в момент выдачи мы
 *   зовём вендора и получаем клетку и номинал);
 * - **сгорело** — измеримо по сигналу потребителя: он сообщил, что работал на
 *   аккаунте (`POST /api/minimax/activations`). Очки этой клетки считаются
 *   сгоревшими полностью — клетка вендора одноразовая, вторую порцию по ней
 *   не дадут;
 * - **сколько именно очков из клетки потребитель израсходовал** — НЕИЗВЕСТНО.
 *   Это и есть зафиксированный пробел (см. `docs/notes/458-accounting-audit.md`).
 *
 * ## Что НЕ делает этот модуль
 *
 * Не ходит в БД, не знает про потребителей и комнаты, ничего не пишет. Это
 * чистые правила: их считает сервис `lib/services/accounting.ts` и покрывает
 * юнит-гейтом.
 */

import { utcToMoscowLocal } from '@/lib/reminders/time';
import { CLAIM_RESULT_CLAIMED, CLAIM_RESULT_FAILED } from '@/lib/minimax/claim';
import { shiftDate } from './stats';
import {
  canonicalProjectName,
  isCommonProject,
  type GroupDayUsage,
  type JournalUsageRow,
} from './project-groups';
import type { UsageRecord } from './stats';

/** Час начала операционных суток (МСК). */
export const OPERATIONAL_DAY_HOUR = 5;

/**
 * Ключ операционных суток ('YYYY-MM-DD') для момента времени.
 *
 * **Единственное место, где решается, что такое «сутки».** Всё остальное
 * (дневные ряды, остаток, расход, экраны) берёт день отсюда — по моменту
 * события, а не по календарной дате строки.
 *
 * Раньше это правило было написано в двух модулях: здесь и в
 * `lib/accounts/rotation.ts` (там — своя копия константы и своя реализация
 * того же правила). Леджер писался по одной границе, отчёт считался по
 * другой — то есть ровно тот класс расхождения, из-за которого цифры в разных
 * экранах разъезжаются. Теперь `rotation.ts` берёт и константу, и ключ отсюда.
 *
 * Пример: 02:00 МСК 01.12 → сутки 30.11 (окно 30.11 05:00 → 01.12 05:00).
 */
export function operationalDayKey(at: Date | string): string {
  const local = utcToMoscowLocal(at);
  const day = local.slice(0, 10);
  const hour = Number(local.slice(11, 13));
  return hour >= OPERATIONAL_DAY_HOUR ? day : shiftDate(day, -1);
}

/**
 * Клетка вендора — одна строка леджера.
 *
 * Ровно то, что лежит в `accounts_daily_bonus` плюс производные day-метки.
 */
export type LedgerCell = {
  /** id строки леджера. */
  id: number;
  /** id аккаунта. */
  accountId: number;
  /** Клетка вендора (1..7) — из ответа на забор, истина. */
  cell: number;
  /** Номинал клетки (400 / 1000). */
  points: number;
  /** 1 — клетку забрали мы, 2 — забрал потребитель. */
  claimResult: number;
  /** Когда забрали (ISO). */
  claimedAt: string;
  /** Когда отдали (ISO) или null — не отдавали. */
  handedAt: string | null;
  /** Сколько очков нёс аккаунт в момент выдачи. */
  handedPoints: number | null;
  /** Кому отдали (id проекта-комнаты) или null — отдали владельцу. */
  projectId: number | null;
  /** Когда очки СГОРЕЛИ (ISO) или null — сгорание не зафиксировано. */
  spentAt: string | null;
  /** Сколько очков сгорело. */
  spentPoints: number | null;
  /** Кто сжёг: 'consumer' | 'owner'. */
  spentBy: string | null;
};

/** Клетка с разобранными сутками и признаками. */
export type ClassifiedCell = LedgerCell & {
  /** Сутки, в которые клетку забрали. */
  claimedDay: string;
  /** Сутки, в которые отдали (null — не отдавали). */
  handedDay: string | null;
  /** Сутки, в которые очки сгорели (null — не зафиксировано). */
  spentDay: string | null;
  /** Наши клетки (забрали мы). */
  ours: boolean;
  /**
   * Забор НЕ состоялся (вендор не ответил): клетку не забрал никто.
   *
   * Третье состояние рядом с «наши» и «забрал потребитель». Раньше его не
   * было, и любой `claim_result`, не равный 1, считался «потребителем» — сбой
   * вендора попадал в «мимо нас» и в «потраченные очки» (живой случай 15.12:
   * 36 строк «забора не удалось» шли как «клетку забрал потребитель»).
   */
  failed: boolean;
  /** Отдали ли вообще. */
  handed: boolean;
  /** Отдали комнате-потребителю (true) или владельцу (false). */
  toConsumer: boolean;
  /** Очки сгорели. */
  burned: boolean;
};

/**
 * Разобрать клетку: сутки по моменту события и признаки.
 *
 * Единственное место, где решается, что «наша клетка», что «отдали» и что
 * «сгорело» — чтобы экраны не различали это по-разному.
 */
export function classifyCell(cell: LedgerCell): ClassifiedCell {
  const handed = cell.handedAt !== null;
  const burned = cell.spentAt !== null;
  return {
    ...cell,
    claimedDay: operationalDayKey(cell.claimedAt),
    handedDay: cell.handedAt === null ? null : operationalDayKey(cell.handedAt),
    spentDay: cell.spentAt === null ? null : operationalDayKey(cell.spentAt),
    ours: cell.claimResult === CLAIM_RESULT_CLAIMED,
    // Забор не состоялся (вендор не ответил) — клетку не забрал НИКТО, и
    // «мимо нас» (потребитель) тут быть не может.
    failed: cell.claimResult === CLAIM_RESULT_FAILED,
    handed,
    toConsumer: handed && cell.projectId !== null,
    burned,
  };
}

/** Сутки в своде: одна строка — одно утверждение. */
export type AccountingDay = {
  /** Ключ операционных суток ('YYYY-MM-DD'). */
  day: string;
  /** Сколько клеток забрали мы за сутки. */
  collected: number;
  /** Сколько очков забрали мы. */
  collectedPoints: number;
  /** Сколько клеток забрал потребитель (мимо нас). */
  consumerClaimed: number;
  /** Сколько очков забрал потребитель. */
  consumerClaimedPoints: number;
  /**
   * Сколько заборов НЕ состоялось (вендор не ответил).
   *
   * Не «мимо нас» и не «забрали мы»: клетку не забрал никто, остаток неизвестен.
   */
  failed: number;
  /** Сколько РАЗНЫХ аккаунтов клетку забрали (наши и чужие). */
  claimedAccounts: number;
  /**
   * Сколько РАЗНЫХ аккаунтов обошли за сутки — с забором и без.
   *
   * «Обойдено» шире, чем «клетку забрали»: к аккаунту сорвался забор — он тоже
   * обойдён, просто клетку не взяли.
   */
  visitedAccounts: number;
  /** Сколько тысячных клеток забрали мы. */
  thousands: number;
  /** Сколько аккаунтов отдали (мы — потребителю или владельцу). */
  handed: number;
  /** Сколько очков отдали. */
  handedPoints: number;
  /** Сколько клеток СГОРЕЛО (фактический расход). */
  spent: number;
  /** Сколько очков сгорело (фактический расход). */
  spentPoints: number;
  /** Сколько РАЗНЫХ аккаунтов сгорело за сутки. */
  spentAccounts: number;
  /** Сколько очков отдали, но сгорание ещё не зафиксировано («в работе»). */
  inWork: number;
  /** Сколько аккаунтов в работе. */
  inWorkAccounts: number;
};

/** Остаток: одна правда по очкам. */
export type AccountingBalance = {
  /** Очки на наших клетках, которые мы ещё не отдали. */
  points: number;
  /** Сколько РАЗНЫХ аккаунтов держат эти клетки. */
  accounts: number;
  /** Сколько клеток. */
  cells: number;
  /** Из них — клетки текущих суток (свежие, их ещё можно отдать). */
  freshPoints: number;
  freshCells: number;
  freshAccounts: number;
  /** Сколько тысячных из свежих (их отдаём первыми). */
  freshThousands: number;
  freshThousandsPoints: number;
  /** Клетки прошлых суток — номинал, который не отдан. */
  olderPoints: number;
  olderCells: number;
  /** Отдали, но сгорание не зафиксировано: очки «в работе». */
  inWorkPoints: number;
  inWorkCells: number;
  inWorkAccounts: number;
};

/** Фактический расход по аккаунтам — строка ответа владельцу «по сколько очков». */
export type SpendRow = {
  /** id аккаунта. */
  accountId: number;
  /** Сутки, в которые очки сгорели. */
  day: string;
  /** Клетка вендора (1..7). */
  cell: number;
  /** Сколько очков сгорело. */
  points: number;
  /** Кому отдали (id проекта-комнаты) или null — владельцу. */
  projectId: number | null;
  /** Когда сгорело (ISO). */
  at: string;
  /** Кто сжёг: 'consumer' | 'owner'. */
  by: string | null;
};

/** Текущая клетка вендора по аккаунту. */
export type CurrentCell = {
  /** Клетка вендора (1..7). */
  cell: number;
  /** Номинал клетки. */
  points: number;
  /** Сколько аккаунтов на этой клетке. */
  accounts: number;
};

/** Итоги за период. */
export type AccountingTotals = {
  /** Сколько клеток сгорело за период. */
  spent: number;
  /** Сколько очков сгорело за период. */
  spentPoints: number;
  /** Сколько РАЗНЫХ аккаунтов сгорело за период. */
  spentAccounts: number;
  /** Сколько аккаунтов отдали за период. */
  handed: number;
  /** Сколько очков отдали за период. */
  handedPoints: number;
};

/** Канонический отчёт по учёту. */
export type AccountingReport = {
  /** Ключ текущих операционных суток. */
  today: string;
  /** Самый ранний день с данными (null — данных нет вовсе). */
  firstDay: string | null;
  /** Ряд суток: без пропусков, день с нулём — ноль (а не «нет данных»). */
  days: AccountingDay[];
  /** Остаток по аккаунтам. */
  balance: AccountingBalance;
  /** Фактический расход по аккаунтам. */
  spendRows: SpendRow[];
  /** Итоги за период. */
  totals: AccountingTotals;
  /** Текущая клетка вендора по аккаунтам. */
  cells: CurrentCell[];
  /** Сколько серий сгорело (клетка не выросла на 1 за сутки) — 0 means нить цела. */
  seriesBroken: number;
  /** Темп: очков в сутки по срезу последних полных операционных суток с выдачами. */
  pointsPerDay: number | null;
  /** Сколько суток с выдачами попало в срез темпа. */
  sliceDays: number;
  /** Начало среза темпа (ключ суток). */
  sliceFrom: string;
  /** Конец среза темпа (ключ суток). */
  sliceTo: string;
};

/**
 * Сводка по бонусам за ОПЕРАЦИОННЫЕ сутки — окно 05:00 → 05:00 МСК.
 *
 * ## Зачем форма живёт здесь
 *
 * Это та же сводка, что и `AccountingReport`, но разложенная по именам, которые
 * показывает блок «Пул и бонусы» («осталось сегодня», «мимо нас», «темп
 * отдачи»). Считает её сервис `lib/services/minimax-daily-bonus.ts`.
 *
 * ## Что было
 *
 * Форма была написана в проекте ТРИЖДЫ, и это ровно тот класс, что нитка #557
 * закрыла для трёх других правил:
 *
 * - здесь — канон;
 * - `lib/accounts/pool-stats.ts` — `BonusStatsView`: та же сводка, но
 *   переписанная от руки, поле в поле (26 полей);
 * - `app/(app)/minimax/page.tsx` — перенос из формы в форму «поле в поле»,
 *   тоже на 26 полей.
 *
 * ## Чем это грозит
 *
 * Копия правила разъезжается **молча**. `BonusStatsView` была объявлена
 * отдельно, поэтому новое поле канона в неё не попадало — и панель молча
 * показывала бы неполную сводку: цифры в блоке «Пул и бонусы» разошлись бы с
 * цифрами в сводке, а TypeScript не сказал бы ни слова (у переменной нет
 * «проверки лишних свойств», а недостающих полей в типе вид не требовал).
 *
 * ## Что стало
 *
 * Форма одна — здесь. Вид для блока (`BonusStatsView`) **выведен** из неё
 * через `Omit`, а не переписан руками, поэтому разойтись они уже не могут:
 * новое поле канона либо приходит в вид само, либо его надо назвать в списке
 * исключений — молча оно не пропадёт.
 */
export type OperationalBonusStats = {
  /** Начало окна (ISO) — 05:00 МСК. */
  from: string;
  /** Конец окна (ISO) — 05:00 МСК следующих суток. */
  to: string;
  /** Московская дата начала суток ('YYYY-MM-DD'). */
  date: string;
  /**
   * Первый день, за который данные ЕСТЬ (null — данных нет вовсе).
   *
   * Дни ДО него — не «ноль», а «нет данных»: графики и таблицы не рисуют их
   * нулём (см. `fillDailySeries`).
   */
  firstDay: string | null;
  /** Подпись окна: '20.11 → 21.11'. */
  label: string;
  /** Сколько клеток забрали МЫ за сутки. */
  collected: number;
  /** Сколько очков забрали мы за сутки. */
  collectedPoints: number;
  /** Сколько клеток забрал потребитель (мимо нас — очки ушли ему). */
  consumerTaken: number;
  /** Сколько очков забрал потребитель. */
  consumerTakenPoints: number;
  /**
   * Сколько заборов НЕ состоялось (вендор не ответил) за сутки.
   *
   * Не «мимо нас»: клетку не забрал никто, остаток неизвестен.
   */
  failed: number;
  /** Сколько РАЗНЫХ аккаунтов клетку забрали за сутки (наши и чужие). */
  claimedAccounts: number;
  /** Сколько РАЗНЫХ аккаунтов обошли за сутки — с забором и без. */
  visitedAccounts: number;
  /** Сколько аккаунтов отдали за сутки. */
  handed: number;
  /** Сколько очков отдали за сутки. */
  handedPoints: number;
  /** Остаток на аккаунтах: наши клетки, которые ещё не отдали (очки). */
  stockPoints: number;
  /** Сколько РАЗНЫХ аккаунтов держат эти клетки. */
  stockAccounts: number;
  /** Сколько клеток (строк леджера) лежит на аккаунтах. */
  stockCells: number;
  /** Сколько тысячных клеток забрали за сутки. */
  thousands: number;
  /** Остаток ТЕКУЩИХ суток: наши клетки, забранные в окне и ещё не отданные. */
  freshPoints: number;
  /** Сколько таких клеток. */
  freshCells: number;
  /** Сколько разных аккаунтов их держат. */
  freshAccounts: number;
  /** Сколько тысячных из них ждут в пуле (их надо отдавать первыми). */
  freshThousands: number;
  /** Сколько очков в этих тысячных. */
  freshThousandsPoints: number;
  /** Остаток ПРОШЛЫХ суток: наши клетки, забранные до окна и не отданные. */
  olderPoints: number;
  /** Сколько таких клеток. */
  olderCells: number;
  /** Текущая клетка вендора по аккаунтам: клетка → сколько аккаунтов. */
  cells: { cell: number; points: number; accounts: number }[];
  /** Сколько серий сгорело: клетка не выросла на 1 за сутки (0 — нить цела). */
  seriesBroken: number;
  /** Темп: очков в сутки по срезу последних полных операционных суток. */
  pointsPerDay: number | null;
  /** Сколько полных суток попало в срез темпа. */
  sliceDays: number;
  /** Начало среза темпа (московская дата начала суток) — первый день с данными. */
  sliceFrom: string;
  /** Конец среза темпа (московская дата начала суток) — последний полный день с данными. */
  sliceTo: string;
  /** Комната-потребитель → очки за сутки. */
  byProject: { project: string; accounts: number; points: number }[];
};

/** Пустая строка суток — нули, а не «нет данных». */
function emptyDay(day: string): AccountingDay {
  return {
    day,
    collected: 0,
    collectedPoints: 0,
    consumerClaimed: 0,
    consumerClaimedPoints: 0,
    failed: 0,
    claimedAccounts: 0,
    visitedAccounts: 0,
    thousands: 0,
    handed: 0,
    handedPoints: 0,
    spent: 0,
    spentPoints: 0,
    spentAccounts: 0,
    inWork: 0,
    inWorkAccounts: 0,
  };
}

/**
 * Ряд суток без пропусков.
 *
 * **День без событий — это ноль, а не «нет данных».** Пропуск в ряду означал
 * бы, что день не считали вовсе, и график молчал бы там, где расход был нулевой.
 * Дни ДО начала данных в ряд не входят: там действительно «нет данных», и
 * придумывать ноль значило бы соврать (лежера до 18.11 не было).
 *
 * @param days сутки, где что-то было
 * @param fromDay первый день ряда (включительно)
 * @param toDay последний день ряда (включительно)
 */
export function fillDaySeries(
  days: readonly AccountingDay[],
  fromDay: string,
  toDay: string,
): AccountingDay[] {
  const byDay = new Map(days.map((day) => [day.day, day]));
  const series: AccountingDay[] = [];
  let cursor = fromDay;
  // Ряд не может быть бесконечным: границы — по ключам суток.
  let guard = 0;
  while (cursor <= toDay && guard < 5000) {
    series.push(byDay.get(cursor) ?? emptyDay(cursor));
    cursor = shiftDate(cursor, 1);
    guard += 1;
  }
  return series;
}

/**
 * Свести клетки в канонический отчёт.
 *
 * @param cells строки леджера (все, что нужны за период)
 * @param now текущий момент — определяет текущие сутки и «свежесть» остатка
 * @param options окно отчёта: `from`/`to` — ключи суток (включительно)
 */
export function buildAccountingReport(
  cells: readonly LedgerCell[],
  now: Date = new Date(),
  options: { from?: string; to?: string } = {},
): AccountingReport {
  return buildAccountingReportFromClassified(cells.map(classifyCell), now, options);
}

/**
 * Тот же отчёт, но из УЖЕ разобранных клеток.
 *
 * ## Зачем вторая входная форма
 *
 * Разбор клетки (`classifyCell`) — это `operationalDayKey` на каждое событие
 * клетки, то есть работа на каждую строку леджера. Собиратель отчёта
 * (`buildView` в `lib/services/accounting.ts`) разбирает клетки ИМЕННО ОДИН РАЗ
 * — у него на руках уже разобранные клетки, из которых он же строит своды по
 * проектам. Если бы он звал `buildAccountingReport` с сырыми клетками, разбор
 * прошёл бы ВТОРОЙ раз по тем же строкам.
 *
 * Правило разбора остаётся одно: `classifyCell` — единственное место, где
 * решается, что «наша клетка», что «отдали» и что «сгорело». Эта функция
 * ничего не решает, а только сводит уже разобранное.
 *
 * @param classified клетки, разобранные `classifyCell`
 * @param now текущий момент — определяет текущие сутки и «свежесть» остатка
 * @param options окно отчёта: `from`/`to` — ключи суток (включительно)
 */
export function buildAccountingReportFromClassified(
  classified: readonly ClassifiedCell[],
  now: Date = new Date(),
  options: { from?: string; to?: string } = {},
): AccountingReport {
  const today = operationalDayKey(now);

  // --- Дневные ряды -------------------------------------------------------
  const byDay = new Map<string, AccountingDay>();
  const day = (key: string): AccountingDay => {
    const current = byDay.get(key) ?? emptyDay(key);
    byDay.set(key, current);
    return current;
  };
  const claimedAccountsByDay = new Map<string, Set<number>>();
  const visitedAccountsByDay = new Map<string, Set<number>>();
  const spentAccountsByDay = new Map<string, Set<number>>();
  const inWorkAccountsByDay = new Map<string, Set<number>>();

  for (const cell of classified) {
    const claimDay = day(cell.claimedDay);
    if (cell.ours) {
      claimDay.collected += 1;
      claimDay.collectedPoints += cell.points;
      if (cell.points >= 1000) claimDay.thousands += 1;
    } else if (cell.failed) {
      // Забора не состоялось (вендор не ответил): клетку не забрал никто.
      // Такие клетки НЕ «мимо нас» — очки не ушли потребителю, остаток неизвестен.
      claimDay.failed += 1;
    } else {
      claimDay.consumerClaimed += 1;
      claimDay.consumerClaimedPoints += cell.points;
    }
    const claimed = claimedAccountsByDay.get(cell.claimedDay) ?? new Set<number>();
    if (!cell.failed) {
      claimed.add(cell.accountId);
      claimedAccountsByDay.set(cell.claimedDay, claimed);
    }
    const visited = visitedAccountsByDay.get(cell.claimedDay) ?? new Set<number>();
    visited.add(cell.accountId);
    visitedAccountsByDay.set(cell.claimedDay, visited);

    if (cell.handedDay !== null) {
      const handDay = day(cell.handedDay);
      handDay.handed += 1;
      handDay.handedPoints += cell.handedPoints ?? 0;
    }

    if (cell.spentDay !== null) {
      const spendDay = day(cell.spentDay);
      spendDay.spent += 1;
      spendDay.spentPoints += cell.spentPoints ?? 0;
      const accounts = spentAccountsByDay.get(cell.spentDay) ?? new Set<number>();
      accounts.add(cell.accountId);
      spentAccountsByDay.set(cell.spentDay, accounts);
    } else if (cell.handedDay !== null) {
      // Отдали, а сгорание не зафиксировано — очки «в работе».
      const workDay = day(cell.handedDay);
      workDay.inWork += 1;
      const accounts = inWorkAccountsByDay.get(cell.handedDay) ?? new Set<number>();
      accounts.add(cell.accountId);
      inWorkAccountsByDay.set(cell.handedDay, accounts);
    }
  }

  for (const [key, accounts] of claimedAccountsByDay) day(key).claimedAccounts = accounts.size;
  for (const [key, accounts] of visitedAccountsByDay) day(key).visitedAccounts = accounts.size;
  for (const [key, accounts] of spentAccountsByDay) day(key).spentAccounts = accounts.size;
  for (const [key, accounts] of inWorkAccountsByDay) day(key).inWorkAccounts = accounts.size;

  // --- Остаток ------------------------------------------------------------
  const balance: AccountingBalance = {
    points: 0,
    accounts: 0,
    cells: 0,
    freshPoints: 0,
    freshCells: 0,
    freshAccounts: 0,
    freshThousands: 0,
    freshThousandsPoints: 0,
    olderPoints: 0,
    olderCells: 0,
    inWorkPoints: 0,
    inWorkCells: 0,
    inWorkAccounts: 0,
  };
  const balanceAccounts = new Set<number>();
  const freshAccounts = new Set<number>();
  const inWorkAccounts = new Set<number>();
  for (const cell of classified) {
    if (!cell.ours) continue;
    if (cell.burned) continue;
    if (cell.handed) {
      // Отдали, но сгорание не зафиксировано: очки в работе, а не в банке.
      balance.inWorkPoints += cell.handedPoints ?? 0;
      balance.inWorkCells += 1;
      inWorkAccounts.add(cell.accountId);
      continue;
    }
    // Наша клетка, не отдана: очки в банке.
    balance.points += cell.points;
    balance.cells += 1;
    balanceAccounts.add(cell.accountId);
    if (cell.claimedDay === today) {
      balance.freshPoints += cell.points;
      balance.freshCells += 1;
      freshAccounts.add(cell.accountId);
      if (cell.points >= 1000) {
        balance.freshThousands += 1;
        balance.freshThousandsPoints += cell.points;
      }
    } else {
      balance.olderPoints += cell.points;
      balance.olderCells += 1;
    }
  }
  balance.accounts = balanceAccounts.size;
  balance.freshAccounts = freshAccounts.size;
  balance.inWorkAccounts = inWorkAccounts.size;

  // --- Расход по аккаунтам ----------------------------------------------
  const spendRows: SpendRow[] = [];
  for (const cell of classified) {
    if (!cell.burned || cell.spentDay === null) continue;
    spendRows.push({
      accountId: cell.accountId,
      day: cell.spentDay,
      cell: cell.cell,
      points: cell.spentPoints ?? 0,
      projectId: cell.projectId,
      at: cell.spentAt as string,
      by: cell.spentBy,
    });
  }
  spendRows.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));

  // --- Ряд суток ----------------------------------------------------------
  // Самый ранний день с данными — МИНИМУМ по ключу суток. Раньше здесь стояло
  // `classified.map((cell) => cell.claimedDay).sort()[0]`: копия массива и
  // сортировка ВСЕХ строк леджера ради одного значения. Минимум считается за
  // один проход, а результат тот же самый: ключи суток — строки 'YYYY-MM-DD',
  // порядок сравнения строк совпадает с порядком календаря.
  let firstDay: string | null = null;
  for (const cell of classified) {
    if (firstDay === null || cell.claimedDay < firstDay) firstDay = cell.claimedDay;
  }
  const from = options.from ?? firstDay ?? today;
  const to = options.to ?? today;
  const days = fillDaySeries([...byDay.values()], from, to);

  // --- Итоги --------------------------------------------------------------
  const totals: AccountingTotals = {
    spent: 0,
    spentPoints: 0,
    spentAccounts: 0,
    handed: 0,
    handedPoints: 0,
  };
  const totalSpentAccounts = new Set<number>();
  for (const row of spendRows) {
    totals.spent += 1;
    totals.spentPoints += row.points;
    totalSpentAccounts.add(row.accountId);
  }
  totals.spentAccounts = totalSpentAccounts.size;
  for (const cell of classified) {
    if (!cell.handed) continue;
    totals.handed += 1;
    totals.handedPoints += cell.handedPoints ?? 0;
  }

  // --- Текущая клетка вендора и целостность нити --------------------------
  const currentCell = new Map<number, { cell: number; points: number }>();
  const lastCell = new Map<number, number>();
  const broken = new Set<number>();
  const ordered = [...classified].sort((a, b) => (a.claimedAt < b.claimedAt ? -1 : 1));
  for (const cell of ordered) {
    if (cell.cell <= 0) continue;
    const previous = lastCell.get(cell.accountId);
    if (previous !== undefined && cell.cell !== (previous % 7) + 1) broken.add(cell.accountId);
    lastCell.set(cell.accountId, cell.cell);
    currentCell.set(cell.accountId, { cell: cell.cell, points: cell.points });
  }
  const cellMap = new Map<number, CurrentCell>();
  for (const { cell, points } of currentCell.values()) {
    const item = cellMap.get(cell) ?? { cell, points, accounts: 0 };
    item.accounts += 1;
    cellMap.set(cell, item);
  }
  const cellsOut = [...cellMap.values()].sort((a, b) => a.cell - b.cell);

  // --- Темп отдачи -------------------------------------------------------
  // По суткам, где выдачи БЫЛИ: сутки без выдач не считаем (нулевой расход ≠
  // отсутствие спроса). Так темп остаётся честным и не делится на пустые дни.
  //
  // Текущие сутки в срез НЕ входят: они ещё не кончились, и их неполная выдача
  // занизила бы темп (заказ владельца 21.11 — темп считается по полным суткам).
  const paceDays = days.filter((d) => d.handed > 0 && d.day !== today);
  const pointsPerDay =
    paceDays.length > 0
      ? paceDays.reduce((sum, d) => sum + d.handedPoints, 0) / paceDays.length
      : null;
  const sliceFrom = paceDays.length > 0 ? (paceDays[0]?.day ?? today) : today;
  const sliceTo = paceDays.length > 0 ? (paceDays[paceDays.length - 1]?.day ?? today) : today;

  return {
    today,
    firstDay,
    days,
    balance,
    spendRows,
    totals,
    cells: cellsOut,
    seriesBroken: broken.size,
    pointsPerDay,
    sliceDays: paceDays.length,
    sliceFrom,
    sliceTo,
  };
}

/**
 * Строки расхода по проектам — из того же отчёта.
 *
 * Группировка проектов (синонимы, общие очки, продсервер) — **не своя копия**:
 * она живёт в `lib/accounts/project-groups.ts` и покрыта гейтом. Здесь только
 * перевод клеток леджера в строки того же формата.
 *
 * @param rows строки расхода (из `report.spendRows`)
 * @param projectName название проекта по его id (комнаты)
 * @param options `shareCommon` — делить ли общие очки между проектами
 */
export function spendProjectRows(
  rows: readonly SpendRow[],
  projectName: (id: number) => string | null,
): JournalUsageRow[] {
  return rows.map((row) => ({
    usedOn: row.day,
    projectId: row.projectId,
    projectName: row.projectId === null ? null : projectName(row.projectId),
    activations: 1,
    tokens: row.points,
  }));
}

/**
 * Строки ВЫДАЧИ по проектам — из клеток леджера.
 *
 * То же, что `spendProjectRows`, но про выдачу: кому и сколько очков отдали.
 * Сутки — по моменту выдачи, а не по календарной дате строки.
 */
export function handedProjectRows(
  cells: readonly ClassifiedCell[],
  projectName: (id: number) => string | null,
): JournalUsageRow[] {
  const rows: JournalUsageRow[] = [];
  for (const cell of cells) {
    if (!cell.handed || cell.handedDay === null) continue;
    rows.push({
      usedOn: cell.handedDay,
      projectId: cell.projectId,
      projectName: cell.projectId === null ? null : projectName(cell.projectId),
      activations: 1,
      tokens: cell.handedPoints ?? 0,
    });
  }
  return rows;
}

/**
 * Расход по запросам проектов по дням — форма блока «Расход по запросам».
 *
 * Только то, что ушло на задачи проектов; расход Мозга (общие очки) в блок не
 * попадает — так же, как и раньше (заказ владельца 21.11).
 */
export type ApiUsageDay = {
  /** Ключ операционных суток ('YYYY-MM-DD'). */
  usedOn: string;
  /** Сколько аккаунтов ушло по запросам проектов в эти сутки. */
  activations: number;
  /** Сколько очков на них ушло. */
  tokens: number;
  /** Группы проектов, чьи запросы привели к этим выдачам. */
  projects: {
    /** Название группы проекта (после сведения синонимов). */
    group: string;
    activations: number;
    tokens: number;
  }[];
};

/**
 * Свернуть строки «проект × сутки» в форму блока «Расход по запросам».
 *
 * Внутри суток — группы проектов (по сколько аккаунтов и очков от каждой).
 */
export function foldApiUsageByDay(rows: readonly GroupDayUsage[]): ApiUsageDay[] {
  const byDay = new Map<string, ApiUsageDay>();
  for (const row of rows) {
    const day = byDay.get(row.usedOn) ?? {
      usedOn: row.usedOn,
      activations: 0,
      tokens: 0,
      projects: [],
    };
    day.activations += row.activations;
    day.tokens += row.tokens;
    day.projects.push({
      group: row.group,
      activations: row.activations,
      tokens: row.tokens,
    });
    byDay.set(row.usedOn, day);
  }
  return [...byDay.values()].sort((a, b) => b.usedOn.localeCompare(a.usedOn));
}

/**
 * Строки «сутки × активация» для свода по дням.
 *
 * Общие очки (комната Мозга, «без проекта») проектом НЕ считаются — так же,
 * как в журнале: их счёт размазан по проектам программирования, но «Мозг» не
 * проект.
 */
export function dailyUsageRows(
  cells: readonly ClassifiedCell[],
  projectName: (id: number) => string | null,
): UsageRecord[] {
  const rows: UsageRecord[] = [];
  for (const cell of cells) {
    if (!cell.handed || cell.handedDay === null) continue;
    const name = cell.projectId === null ? null : projectName(cell.projectId);
    rows.push({
      usedOn: cell.handedDay,
      group: isCommonProject(name) ? null : (canonicalProjectName(name) ?? null),
      tokens: cell.handedPoints ?? 0,
    });
  }
  return rows;
}
