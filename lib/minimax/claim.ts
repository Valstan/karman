/**
 * Забор суточного бонуса MiniMax (`POST /signin/claim`).
 *
 * ## Что это
 *
 * У каждого аккаунта — недельный круг из семи клеток; сегодняшняя клетка даёт
 * 400 или 1000 очков, и **забрать его можно один раз в сутки**. Забором называется
 * именно `claim`: он переводит сегодняшнюю клетку в состояние «забрано» и начисляет
 * очки на аккаунт.
 *
 * ## Ключевые свойства (проверено живой пробой 18.11)
 *
 * 1. **Забор идемпотентен в сутки.** Первый `claim` → `claim_result = 1` («забрали»),
 *    повтор в те же сутки → `claim_result = 2` («уже получено») с тем же `claim_id`.
 *    Значит обход аккаунтов можно гонять хоть каждые пять минут — лишнего не возьмётся.
 * 2. **Забор очки НЕ ТРАТИТ — он их начисляет.** Сразу после забора клетка имеет
 *    `status = 3` (забрано), но `points = 400`: очки целы, они ждут потребителя.
 *    Тратит их работа рантайма под аккаунтом. Именно поэтому забор можно делать
 *    заранее (ночью/утром), а потребитель потом заберёт те же очки: повторный `claim`
 *    отдаёт `points = 400`, и рантайм получает полную порцию.
 * 3. **Повтор отдаёт НОМИНАЛ клетки, а не остаток.** Это важно: `points` в ответе —
 *    сколько даёт клетка (400 или 1000), а НЕ сколько осталось на аккаунте. Остатка
 *    вендор не показывает ни здесь, ни в `signin/status` (живая проверка 18.11: у
 *    аккаунта с давно потраченными очками панель отвечает `points: 1000,
 *    bonus_points: 0`). Поэтому «очки ещё есть» по ответу вендора НЕ определить:
 *    определяет это `claim_result` — забрали мы клетку (1) или потребитель (2).
 *
 * ## Зачем нам это (заказ владельца 18.11)
 *
 * «Каждые сутки пройтись по всем аккаунтам и активировать на них бонусы, записывать у
 * себя, у кого сколько очков сегодня активировалось, а потом в течение дня раздавать эти
 * аккаунты по запросам, зная, по сколько очков отдаётся». Побочная выгода — серия дней
 * подряд у аккаунта не рвётся: клетка сдвигается у всех, даже если аккаунт никто не взял.
 *
 * ## Часовой пояс
 *
 * Сутки MiniMax считаются по поясу ЗАПРОСА, поэтому в запрос забора пояс тоже
 * обязателен (без него вендор отвечает «invalid timezone_id»). Мы забираем по
 * московскому поясу — так «сегодня» совпадает с московскими сутками владельца.
 */

import type { SigninDay } from './oauth';

/** Ответ вендора на забор бонуса. */
export type ClaimResult = {
  /** 1 — забрали сейчас, 2 — уже получено сегодня (идемпотентный повтор). */
  claim_result: number;
  /** Идентификатор забора (один на сутки). */
  claim_id: string | null;
  /** Номер клетки в недельном круге (1..7). */
  day_no: number | null;
  /** Сколько очков даёт сегодняшняя клетка (400 / 1000). */
  points: number | null;
  /** До какого момента бонус жив (мс). */
  expire_at_ms: number | null;
  /** Снимок панели после забора — клетки недельного круга. */
  panel: {
    days: SigninDay[];
  } | null;
};

/**
 * Коды ответа вендора на неудачный забор.
 *
 * `vendor_unavailable` — вендор не ответил по существу (5xx). Это «НЕ ЗНАЕМ», а
 * не «очков нет»: аккаунт остаётся в пуле, и выдача не должна выглядеть так,
 * будто пул пуст (живой случай 11.12: вендор отдавал 500 на `claim`).
 *
 * `network_error` — сеть не дошла (таймаут, разрыв, Connection error, 50113).
 * Это **отдельный класс отказа**: ни «аккаунт потрачен», ни «аккаунт занят», ни
 * «вендор недоступен из-за аккаунта». Кандидата из оборота сетевая ошибка
 * выбивать не должна (решение владельца 11.12.2026: запросы — только напрямую,
 * без системного прокси и VPN; значит, сетевой сбой — наш, а не вендорский).
 */
export type ClaimError =
  | 'invalid_token'
  | 'http_error'
  | 'vendor_unavailable'
  | 'network_error'
  | 'rate_limited'
  | 'bad_response';

/**
 * Код вендора «слишком много бесплатных аккаунтов активно из вашей сети».
 *
 * Живая находка 15.12.2026: `HTTP 429`, `base_resp.status_code = 1400011431`,
 * `entitlement_key = ip_free_account_fanout` — «Too many free accounts are active
 * from your current network».
 *
 * Это НЕ «мёртвый аккаунт» и НЕ «очков нет». Это лимит на СЕГОДНЯШНИЕ заборы по
 * сети: пока сеть перебирает аккаунты подряд, каждый следующий запрос — ещё один
 * 429. Отличать этот класс надо, чтобы (а) не долбить вендор подряд, а ждать с
 * backoff, и (б) не выдавать это за «пула нет».
 */
export const CLAIM_RATE_LIMIT_CODE = 1400011431;

/** Итог забора: успех или честный отказ. */
export type ClaimOutcome =
  | { ok: true; data: ClaimResult }
  | {
      ok: false;
      error: ClaimError;
      message?: string;
      /** HTTP-статус ответа вендора — в аудит и в разбор причин. */
      status?: number;
      /** Код вендора из `base_resp.status_code` (например 1406011050). */
      vendorCode?: number;
    };

/** Тело ответа вендора на забор. */
type ClaimPayload = {
  data?: {
    claim_result?: number;
    claim_id?: string | number;
    day_no?: number;
    points?: number;
    expire_at_ms?: number;
    panel?: { days?: SigninDay[] };
  };
  base_resp?: { status_code?: number; status_msg?: string };
};

const CLAIM_URL = 'https://agent.minimax.io/minimax-cloud/api/v1/signin/claim';

/**
 * Забрать суточный бонус аккаунта.
 *
 * ok: false — вендор не ответил или ответил ошибкой: это «не знаю», а не «очков нет»
 * (разница та же, что у панели: отказ по сети не должен выглядеть как пустой пул).
 */
export async function claimDailyBonus(
  accessToken: string,
  timezoneId: string,
  signal?: AbortSignal,
): Promise<ClaimOutcome> {
  const url = `${CLAIM_URL}?timezone_id=${encodeURIComponent(timezoneId)}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ timezone_id: timezoneId }),
      signal,
    });
  } catch {
    // Сеть не дошла — отдельный класс отказа (решение владельца 11.12): не
    // «очков нет» и не «аккаунт занят». Кандидат остаётся в обороте.
    return { ok: false, error: 'network_error', message: 'сеть не дошла до вендора' };
  }

  // Значение не инициализируется заранее: `payload` присваивается либо
  // разобранным ответом, либо `null` в `catch` — оба пути покрывают чтение.
  // Мёртвый `= null` рядом с `catch { payload = null }` был второй записью
  // одного и того же состояния («ответа нет») в двух местах.
  let payload: ClaimPayload | null;
  try {
    payload = (await response.json()) as ClaimPayload;
  } catch {
    payload = null;
  }

  // Лимит вендора по сети (`HTTP 429`, код 1400011431 — «Too many free accounts are
  // active from your current network»). Проверяем ПЕРВЫМИ: вендор по этому поводу
  // отвечает и статусом 429, и кодом в `base_resp` (иногда — HTTP 200 с кодом
  // ошибки, как на панели). Отдельный класс: по нему вызывающий ждёт с backoff, а не
  // идёт к следующему аккаунту (живой случай 15.12: 25 заборов подряд → 25 ответов
  // 429 и ноль очков).
  const bodyCode = payload?.base_resp?.status_code;
  const bodyVendorCode = typeof bodyCode === 'number' ? bodyCode : undefined;
  if (response.status === 429 || bodyVendorCode === CLAIM_RATE_LIMIT_CODE) {
    return {
      ok: false,
      error: 'rate_limited',
      message: payload?.base_resp?.status_msg ?? `HTTP ${response.status}`,
      status: response.status,
      vendorCode: bodyVendorCode,
    };
  }

  if (!response.ok) {
    const code = payload?.base_resp?.status_code;
    const vendorCode = typeof code === 'number' ? code : undefined;
    const vendorMessage = payload?.base_resp?.status_msg;
    if (code === 401 || code === 1004 || response.status === 401) {
      return {
        ok: false,
        error: 'invalid_token',
        message: vendorMessage ?? `HTTP ${response.status}`,
        status: response.status,
        vendorCode,
      };
    }
    // 5xx — вендор сломался (живой случай 11.12: HTTP 500 и код 1406011050).
    // Это НЕ «очков нет»: аккаунт остаётся в пуле, выдача повторяется позже.
    if (response.status >= 500) {
      return {
        ok: false,
        error: 'vendor_unavailable',
        message: vendorMessage ?? `HTTP ${response.status}`,
        status: response.status,
        vendorCode,
      };
    }
    return {
      ok: false,
      error: 'http_error',
      message: vendorMessage ?? `HTTP ${response.status}`,
      status: response.status,
      vendorCode,
    };
  }

  const data = payload?.data;
  if (!data || typeof data.claim_result !== 'number') {
    return { ok: false, error: 'bad_response', message: 'вендор ответил без claim_result' };
  }

  return {
    ok: true,
    data: {
      claim_result: data.claim_result,
      claim_id: data.claim_id === undefined || data.claim_id === null ? null : String(data.claim_id),
      day_no: typeof data.day_no === 'number' ? data.day_no : null,
      points: typeof data.points === 'number' ? data.points : null,
      expire_at_ms: typeof data.expire_at_ms === 'number' ? data.expire_at_ms : null,
      panel: Array.isArray(data.panel?.days)
        ? { days: data.panel!.days as SigninDay[] }
        : null,
    },
  };
}

/** Ответ вендора: `claim_result` = 1 (забрали) или 2 (уже было сегодня). */
export const CLAIM_RESULT_CLAIMED = 1;
export const CLAIM_RESULT_ALREADY = 2;

/**
 * `claim_result` = 0 — забора НЕ БЫЛО: вендор не ответил (сбой или сеть).
 *
 * Третье состояние, а не «потребитель забрал»:
 *
 * - 1 — забрали мы;
 * - 2 — клетку забрали ДО нас (потребитель);
 * - 0 — забора не состоялось, остаток неизвестен.
 *
 * Раньше 0 трактовали как «не мы» (= «забрал потребитель»), и сбой вендора
 * помечал аккаунт потраченным — вопреки правилу владельца от 11.12.2026
 * («сбой вендора ≠ сгоревшие очки»). Пишет такую строку
 * `markBonusVendorFailure` (`lib/services/minimax-daily-bonus.ts`).
 */
export const CLAIM_RESULT_FAILED = 0;
