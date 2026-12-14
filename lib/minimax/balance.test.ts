import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BALANCE_URL, balanceState, readBalance, sumGrants } from './balance';

/**
 * Настоящий остаток очков MiniMax (`credit/details`) — приёмка (промт КАРМАНА #1409).
 *
 * ## Что здесь закрыто
 *
 * 1. **Сумма остатков = доступный баланс**, а не накопительная история: считаются
 *    только НЕПРОСРОЧЕННЫЕ гранты, срок жизни гранта — ~30 суток.
 * 2. **Три состояния — и только три**: `has` / `empty` / `unknown`. «Не знаем» (вендор
 *    не ответил) — это НЕ «очки кончились»: без этого правила аккаунты с тысячами
 *    очков выглядели мёртвыми, когда вендор лежал (живой случай 10.12 и 11.12).
 * 3. **`page_size=100` обязателен**: без него панель отдаёт 20 строк при
 *    `total_count` 28, и часть грантов в сумму не попадает.
 * 4. **5xx и сеть ⇒ «не знаем»**, а 401 ⇒ «токен недействителен», 402 ⇒ «лимит
 *    плана» (это НЕ исчерпание суточных очков).
 */

const originalFetch = globalThis.fetch;

// Время фиксируем: срок жизни гранта (~30 суток) считается от «сейчас», и без
// подставной даты тестовые гранты оказываются просроченными.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function mockFetch(response: Response) {
  const spy = vi.fn(async () => response);
  globalThis.fetch = spy as unknown as typeof fetch;
  return spy;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Грант: выдано, потрачено, осталось, срок. */
function grant(remaining: number, expireAt: number) {
  return {
    granted_amount: 1000,
    consumed_amount: 1000 - remaining,
    remaining_amount: remaining,
    expire_at_ms: expireAt,
  };
}

const NOW = 1_767_225_600_000; // 01.01.2026 00:00 UTC
const DAY = 24 * 3_600_000;

describe('остаток очков MiniMax (credit/details)', () => {
  it('сумма остатков по непросроченным грантам — доступный баланс', () => {
    const sum = sumGrants(
      [
        grant(400, NOW + 30 * DAY),
        grant(200, NOW + 10 * DAY),
        // Просроченный грант в баланс НЕ входит: его хвост уже сгорел по времени.
        grant(1000, NOW - DAY),
      ],
      NOW,
    );
    expect(sum.remaining).toBe(600);
    expect(sum.grants).toBe(3);
    expect(sum.expires_at_ms).toBe(NOW + 10 * DAY);
    expect(sum.total_granted).toBe(3000);
    expect(sum.total_consumed).toBe(1400);
  });

  it('остаток читается с page_size=100: без него панель отдаёт 20 строк из 28', () => {
    expect(BALANCE_URL).toContain('credit/details');
    expect(BALANCE_URL).toContain('page_size=100');
  });

  it('состояние остатка — ровно три, и «не знаем» не спутать с нулём', () => {
    expect(balanceState(12)).toBe('has');
    expect(balanceState(0)).toBe('empty');
    expect(balanceState(null)).toBe('unknown');
    expect(balanceState(undefined)).toBe('unknown');
    expect(balanceState(Number.NaN)).toBe('unknown');
  });

  it('панель ответила — остаток известен', async () => {
    mockFetch(
      jsonResponse({
        details: [grant(400, NOW + 30 * DAY), grant(12, NOW + 5 * DAY)],
        base_resp: { status_code: 0 },
      }),
    );

    const result = await readBalance('tok');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.balance.state).toBe('has');
    expect(result.balance.remaining).toBe(412);
    expect(result.balance.grants).toBe(2);
  });

  it('панель ответила, остаток 0 — «очек нет», а не «не знаем»', async () => {
    mockFetch(jsonResponse({ details: [grant(0, NOW + 30 * DAY)] }));

    const result = await readBalance('tok');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.balance.state).toBe('empty');
    expect(result.balance.remaining).toBe(0);
  });

  it('вендор 500 — это «не знаем», а не «очки кончились»', async () => {
    mockFetch(
      jsonResponse({ base_resp: { status_code: 1406011050, status_msg: 'internal error' } }, 500),
    );

    const result = await readBalance('tok');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('vendor_unavailable');
    expect(result.status).toBe(500);
    expect(result.vendorCode).toBe(1406011050);
  });

  it('сеть отвалилась — тоже «не знаем», но отдельным классом', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('ECONNRESET');
    }) as unknown as typeof fetch;

    const result = await readBalance('tok');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // Сетевой сбой — ОТДЕЛЬНЫЙ класс (решение владельца 11.12.2026: запросы
    // только напрямую, без прокси и VPN ⇒ сетевой сбой наш, а не вендорский).
    expect(result.error).toBe('network_error');
    expect(result.remaining).toBeUndefined();
  });

  it('401 — токен недействителен (это честная смерть пары, а не «очки кончились»)', async () => {
    mockFetch(jsonResponse({ base_resp: { status_code: 1004, status_msg: 'invalid token' } }, 401));

    const result = await readBalance('tok');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('unauthorized');
    expect(result.status).toBe(401);
  });

  it('402 — лимит плана, а не суточные очки', async () => {
    mockFetch(
      jsonResponse({ base_resp: { status_code: 1008, status_msg: 'insufficient balance' } }, 402),
    );

    const result = await readBalance('tok');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('no_balance');
  });

  it('ответ без списка грантов — внятная причина, а не ноль очков', async () => {
    mockFetch(jsonResponse({ base_resp: { status_code: 0 } }));

    const result = await readBalance('tok');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('bad_response');
  });
});
