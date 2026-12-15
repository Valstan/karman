import { afterEach, describe, expect, it, vi } from 'vitest';
import { claimDailyBonus } from './claim';

/**
 * Забор суточного бонуса MiniMax (промт КАРМАНА #1123).
 *
 * ## Зачем этот файл
 *
 * Модуля `lib/minimax/claim.ts` не покрывал ни один тест, а в нём жила мёртвая
 * строка: `let payload: ClaimPayload | null = null;` — значение `null` тут же
 * затиралось либо разобранным ответом, либо тем же `null` в `catch`. Состояние
 * «ответа нет» было записано в двух местах.
 *
 * Тест ниже закрепляет ПОВЕДЕНИЕ веток, которые эта строка дублировала:
 * разобранный ответ, ответ без разбора (не-JSON) и ответ вендора с ошибкой.
 * На старом коде тест зелёный — мёртвое значение на поведение не влияло, —
 * и в этом его честная роль: доказать, что уборка ничего не сломала.
 */

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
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

describe('забор суточного бонуса', () => {
  it('забрали — данные вендора доезжают', async () => {
    mockFetch(
      jsonResponse({
        data: {
          claim_result: 1,
          claim_id: 42,
          day_no: 3,
          points: 1000,
          expire_at_ms: 1767225600000,
          panel: { days: [{ day_no: 3, status: 3, points: 1000 }] },
        },
      }),
    );

    const result = await claimDailyBonus('tok', 'Europe/Moscow');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.claim_result).toBe(1);
    expect(result.data.claim_id).toBe('42');
    expect(result.data.day_no).toBe(3);
    expect(result.data.points).toBe(1000);
    expect(result.data.expire_at_ms).toBe(1767225600000);
    expect(result.data.panel?.days.length).toBe(1);
  });

  it('вендор ответил не-JSON — это внятный отказ, а не падение', async () => {
    mockFetch(new Response('<html>502</html>', { status: 200 }));

    const result = await claimDailyBonus('tok', 'Europe/Moscow');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // Ответ без разбора = «ответа нет» → claim_result не приехал.
    expect(result.error).toBe('bad_response');
  });

  it('лимит вендора по сети (429 / 1400011431) — отдельный класс отказа', async () => {
    // Живой случай 15.12.2026: «Too many free accounts are active from your current
    // network. Please try again later or upgrade your plan.»
    mockFetch(
      jsonResponse(
        {
          base_resp: {
            status_code: 1400011431,
            status_msg:
              'Too many free accounts are active from your current network. Please try again later or upgrade your plan.',
          },
          entitlement_denial: {
            entitlement_key: 'ip_free_account_fanout',
            error_code: 'LIMIT_EXCEEDED',
          },
        },
        429,
      ),
    );

    const result = await claimDailyBonus('tok', 'Europe/Moscow');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('rate_limited');
    expect(result.status).toBe(429);
    expect(result.vendorCode).toBe(1400011431);
    expect(result.message).toContain('Too many free accounts');
  });

  it('лимит по сети распознаётся и по коду вендора без 429', async () => {
    mockFetch(
      jsonResponse({
        base_resp: { status_code: 1400011431, status_msg: 'Too many free accounts' },
      }),
    );

    const result = await claimDailyBonus('tok', 'Europe/Moscow');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('rate_limited');
  });

  it('вендор ответил ошибкой с кодом — отказ с его собственным текстом', async () => {
    mockFetch(jsonResponse({ base_resp: { status_code: 401, status_msg: 'token invalid' } }, 401));

    const result = await claimDailyBonus('tok', 'Europe/Moscow');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('invalid_token');
    expect(result.message).toBe('token invalid');
  });

  it('вендор ответил ошибкой без разбора — 5xx это «вендор недоступен», а не «очков нет»', async () => {
    mockFetch(new Response('boom', { status: 500 }));

    const result = await claimDailyBonus('tok', 'Europe/Moscow');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // 5xx — сбой вендора: аккаунт остаётся в пуле, выдача повторяется позже.
    expect(result.error).toBe('vendor_unavailable');
    expect(result.message).toContain('500');
    expect(result.status).toBe(500);
  });

  it('вендор ответил 402 — это ответ по существу, а не сбой вендора', async () => {
    mockFetch(
      jsonResponse({ base_resp: { status_code: 1008, status_msg: 'insufficient balance' } }, 402),
    );

    const result = await claimDailyBonus('tok', 'Europe/Moscow');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('http_error');
    expect(result.status).toBe(402);
    expect(result.vendorCode).toBe(1008);
  });

  it('сеть недоступна — отдельный класс отказа, а не «очков нет»', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;

    const result = await claimDailyBonus('tok', 'Europe/Moscow');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // Сетевой сбой — ОТДЕЛЬНЫЙ класс (решение владельца 11.12.2026): не
    // «очки кончились», не «вендор сломался из-за аккаунта».
    expect(result.error).toBe('network_error');
    expect(result.message).toBe('сеть не дошла до вендора');
  });
});
