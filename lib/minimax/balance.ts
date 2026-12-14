/**
 * Настоящий остаток очков аккаунта MiniMax — `GET /credit/details`.
 *
 * ## Зачем это
 *
 * У вендора два разных числа про очки, и их постоянно путают:
 *
 * 1. **Номинал сегодняшней клетки** (`signin/status`, `signin/claim`): 400 или 1000 —
 *    это сколько даёт клетка, а НЕ сколько осталось на аккаунте. Живая проверка
 *    18.11: у аккаунта с давно потраченными очками панель отвечает `points: 1000,
 *    bonus_points: 0`.
 * 2. **Остаток** (`credit/details`) — единственное число, которое отвечает на вопрос
 *    «сколько очков на аккаунте ещё можно потратить».
 *
 * Значит решение «сменять ли аккаунт» принимается по остатку, а не по номиналу
 * (решение владельца 11.12.2026).
 *
 * ## Что означает сумма остатков
 *
 * `details` — список грантов (начислений). У каждого гранта есть `granted_amount`
 * (выдано), `consumed_amount` (потрачено), `remaining_amount` (осталось) и
 * `expire_at_ms` (до какого момента грант жив).
 *
 * - **Сумма `remaining_amount` по непросроченным грантам = доступный расходный
 *   баланс**, а НЕ накопительная история. Живая проба 10.12: за 95 секунд баланс упал
 *   на 32.28 очка — списалось из гранта от 09.12, сегодняшний грант не тронут.
 * - **Траты идут FIFO** — с самых старых грантов.
 * - **Грант живёт ~30 суток** (`expire_at_ms`): у аккаунта, который месяц не трогали,
 *   хвост молча исчезает.
 *
 * ## Три состояния — и только три
 *
 * - `has` — остаток известен и больше нуля: очки есть;
 * - `empty` — панель ответила, остаток 0: очек нет;
 * - `unknown` — панель НЕ ответила (5xx, сеть, таймаут): остаток НЕИЗВЕСТЕН.
 *
 * `unknown` — это НЕ «очки кончились». Живой случай 11.12: вендор отдавал HTTP 500 на
 * все панельные эндпоинты, и аккаунты с тысячами очков выглядели «мёртвыми». Поэтому
 * `unknown` ⇒ аккаунт пропускается в этом проходе, но остаётся в пуле.
 *
 * ## Про HTTP 402
 *
 * 402 у рантайма (`insufficient balance (1008)`) — это НЕ исчерпание суточных очков:
 * это лимит плана/квоты модели. У боевого аккаунта в леджере при этом оставалось 4096
 * очков. Поэтому 402 и «очки кончились» — разные вещи, и смешивать их нельзя.
 *
 * Модуль чистый — без БД и без `server-only`, поэтому его берут и серверные сервисы,
 * и тесты.
 */

/**
 * Остаток по панели.
 *
 * `page_size=100` обязателен: без него панель отдаёт 20 строк при `total_count` 28,
 * и часть грантов в сумму просто не попадает (живая проба: 11 000 против 13 600).
 */
export const BALANCE_URL =
  'https://agent.minimax.io/minimax-cloud/api/v1/credit/details?page_size=100';

/** Состояние остатка — ровно ТРИ. */
export type BalanceState = 'has' | 'empty' | 'unknown';

/** Что сказала панель про остаток. */
export type BalanceInfo = {
  /** `has` — очки есть; `empty` — очек нет; `unknown` — не знаем. */
  state: BalanceState;
  /** Доступный баланс (сумма по непросроченным грантам); null ⇔ `unknown`. */
  remaining: number | null;
  /** Сколько грантов пришло в ответе. */
  grants: number;
  /** Когда истекает ближайший непустой грант (мс); null — непросроченных грантов нет. */
  expires_at_ms: number | null;
  /** Всего выдано по панели (сумма `granted_amount`). */
  total_granted: number;
  /** Всего потрачено по панели (сумма `consumed_amount`). */
  total_consumed: number;
};

/** Почему остаток не удалось узнать. */
export type BalanceError =
  /** Вендор не ответил (5xx) — это «не знаем», а не «очки кончились». */
  | 'vendor_unavailable'
  /**
   * Сеть не дошла (таймаут, разрыв, Connection error) — отдельный класс отказа
   * (решение владельца 11.12.2026: запросы только напрямую, без прокси и VPN).
   * Аккаунт из оборота такая ошибка выбивать не должна.
   */
  | 'network_error'
  /** Access-токен недействителен (401 / 1004) — пара обрублена, нужен новый вход. */
  | 'unauthorized'
  /** Вендор ответил 402 «insufficient balance» — лимит плана, а не суточные очки. */
  | 'no_balance'
  /** Ответ есть, а остатка в нём нет — ответ вендора не разобрали. */
  | 'bad_response';

/** Итог чтения остатка: факт или честная причина, почему факта нет. */
export type BalanceOutcome =
  | { ok: true; balance: BalanceInfo }
  | {
      ok: false;
      error: BalanceError;
      /** Текст вендора (если он что-то сказал). */
      message?: string;
      /** HTTP-статус ответа вендора. */
      status?: number;
      /** Код вендора из `base_resp.status_code` (например 1406011050). */
      vendorCode?: number;
    };

/** Грант в ответе панели — те поля, которые мы читаем. */
type GrantRow = {
  granted_amount?: number | null;
  consumed_amount?: number | null;
  remaining_amount?: number | null;
  expire_at_ms?: number | null;
};

/** Тело ответа панели — те поля, которые мы читаем. */
type BalancePayload = {
  details?: unknown;
  base_resp?: { status_code?: number; status_msg?: string };
};

/** Состояние по величине остатка. */
export function balanceState(remaining: number | null | undefined): BalanceState {
  if (remaining === null || remaining === undefined || !Number.isFinite(remaining)) {
    return 'unknown';
  }
  return remaining > 0 ? 'has' : 'empty';
}

function num(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Сумма остатков по грантам — доступный баланс.
 *
 * Просроченные гранты не считаются: их хвост уже сгорел по времени, и в баланс он
 * не входит. `now` — текущий момент (мс).
 */
export function sumGrants(
  details: unknown,
  now: number = Date.now(),
): {
  remaining: number;
  grants: number;
  expires_at_ms: number | null;
  total_granted: number;
  total_consumed: number;
} {
  const rows = Array.isArray(details) ? (details as GrantRow[]) : [];
  let remaining = 0;
  let total_granted = 0;
  let total_consumed = 0;
  let expires_at_ms: number | null = null;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const granted = num(row.granted_amount);
    const consumed = num(row.consumed_amount);
    const left = num(row.remaining_amount);
    total_granted += granted;
    total_consumed += consumed;
    const expire = num(row.expire_at_ms);
    if (expire <= 0 || expire <= now) continue; // грант уже неживой
    remaining += left;
    if (left > 0 && (expires_at_ms === null || expire < expires_at_ms)) {
      expires_at_ms = expire;
    }
  }
  return {
    remaining,
    grants: rows.length,
    expires_at_ms,
    total_granted,
    total_consumed,
  };
}

/**
 * Прочитать настоящий остаток очков аккаунта.
 *
 * Только чтение: очки не начисляются и не тратятся.
 */
export async function readBalance(
  accessToken: string,
  signal?: AbortSignal,
): Promise<BalanceOutcome> {
  if (!accessToken) {
    return { ok: false, error: 'unauthorized', message: 'нет access-токена' };
  }
  let response: Response;
  try {
    response = await fetch(BALANCE_URL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      signal,
    });
  } catch {
    // Сеть не дошла — отдельный класс отказа (решение владельца 11.12.2026:
    // запросы только напрямую, без системного прокси и VPN). Остаток НЕИЗВЕСТЕН,
    // и это не «очки кончились»: аккаунт из оборота не выбивается.
    return { ok: false, error: 'network_error', message: 'сеть не дошла до вендора' };
  }

  // Значение не инициализируется заранее: `payload` присваивается либо разобранным
  // ответом, либо `null` в `catch` — оба пути покрывают чтение.
  let payload: BalancePayload | null;
  try {
    payload = (await response.json()) as BalancePayload;
  } catch {
    payload = null;
  }

  const vendorCode = typeof payload?.base_resp?.status_code === 'number'
    ? payload.base_resp.status_code
    : undefined;
  const vendorMessage = payload?.base_resp?.status_msg;

  if (!response.ok) {
    const status = response.status;
    // 401 (и код вендора 1004) — access недействителен: пара обрублена, нужен новый вход.
    if (status === 401 || vendorCode === 1004) {
      return {
        ok: false,
        error: 'unauthorized',
        message: vendorMessage ?? `HTTP ${status}`,
        status,
        vendorCode,
      };
    }
    // 402 — лимит плана/квоты модели, а НЕ исчерпание суточных очков.
    if (status === 402) {
      return {
        ok: false,
        error: 'no_balance',
        message: vendorMessage ?? `HTTP ${status}`,
        status,
        vendorCode,
      };
    }
    // 5xx и всё прочее — вендор не ответил по существу: «не знаем».
    return {
      ok: false,
      error: 'vendor_unavailable',
      message: vendorMessage ?? `HTTP ${status}`,
      status,
      vendorCode,
    };
  }

  if (!payload || !Array.isArray(payload.details)) {
    return {
      ok: false,
      error: 'bad_response',
      message: 'вендор ответил без списка грантов',
      status: response.status,
      vendorCode,
    };
  }

  const sum = sumGrants(payload.details);
  return {
    ok: true,
    balance: {
      state: balanceState(sum.remaining),
      remaining: sum.remaining,
      grants: sum.grants,
      expires_at_ms: sum.expires_at_ms,
      total_granted: sum.total_granted,
      total_consumed: sum.total_consumed,
    },
  };
}
