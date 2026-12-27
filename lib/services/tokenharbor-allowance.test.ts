import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import type { SessionUser } from '@/lib/auth/rbac';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import { tokenHarborAccount } from '@/lib/db/schema';
import {
  checkTokenHarborAllowanceForOwner,
  copyTokenHarborKey,
  createTokenHarborAccount,
  fetchTokenHarborAllowance,
  listTokenHarborAccounts,
  parseTokenHarborAllowance,
  runTokenHarborAllowanceSweep,
  TOKENHARBOR_ALLOWANCE_URL,
} from './tokenharbor';

const refs = vi.hoisted(() => ({ current: undefined as TestDb | undefined }));
vi.mock('@/lib/db/client', () => ({
  get db() {
    return refs.current;
  },
}));

process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 11).toString('base64');

const owner: SessionUser = {
  id: 1,
  username: 'admin',
  email: '',
  firstName: '',
  lastName: '',
  isSuperuser: true,
};

const NOW = new Date('2026-12-23T12:00:00.000Z');

let pg: PGlite | undefined;

beforeAll(async () => {
  const t = await createTestDb();
  pg = t.pg;
  refs.current = t.db;
});

beforeEach(async () => {
  await refs.current!.delete(tokenHarborAccount);
});

afterAll(async () => {
  refs.current = undefined;
  await pg?.close();
});

async function makeKey(name: string, apiKey: string): Promise<number> {
  const created = await createTokenHarborAccount(owner, { name, apiKey });
  if (!created.ok) throw new Error(created.error);
  return created.data.id;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const freeTier = {
  on_plan: false,
  activated: true,
  models_enabled: true,
  used_pct: 48,
  exhausted: false,
  reset_at: '2026-12-30T10:00:00.000Z',
  models: ['deepseek-v4.1-flash:free'],
};

describe('TokenHarbor: разбор ответа free-tier', () => {
  it('бесплатное окно: процент, исчерпание и сброс', () => {
    expect(parseTokenHarborAllowance(freeTier)).toEqual({
      ok: true,
      data: {
        plan: 'Free tier',
        usedPct: 48,
        exhausted: false,
        resetAt: '2026-12-30T10:00:00.000Z',
        source: 'free',
        activated: true,
        modelsEnabled: true,
        onPlan: false,
        planName: null,
      },
    });
  });

  it('если бесплатные модели выключены, остаток пустой, но статус виден', () => {
    const result = parseTokenHarborAllowance({
      on_plan: false,
      activated: true,
      models_enabled: false,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.plan).toBe('Free models disabled');
    expect(result.data.usedPct).toBeNull();
    expect(result.data.source).toBe('none');
  });

  it('платный Pass берётся, когда бесплатного окна нет', () => {
    const result = parseTokenHarborAllowance({
      on_plan: true,
      plan_name: 'Pro',
      plan_used_pct: 30,
      plan_exhausted: false,
      activated: false,
      models_enabled: false,
      reset_at: '2026-12-30T10:00:00.000Z',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.plan).toBe('Pro');
    expect(result.data.usedPct).toBe(30);
    expect(result.data.source).toBe('plan');
  });

  it('нет плана — статус «No active plan», а не выдуманный ноль', () => {
    const result = parseTokenHarborAllowance({
      on_plan: false,
      activated: false,
      models_enabled: false,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.plan).toBe('No active plan');
    expect(result.data.usedPct).toBeNull();
  });

  it('неполный и мусорный ответ — ошибка', () => {
    expect(parseTokenHarborAllowance(null)).toEqual({
      ok: false,
      error: 'TokenHarbor вернул некорректный ответ',
    });
    expect(parseTokenHarborAllowance({ activated: true })).toEqual({
      ok: false,
      error: 'TokenHarbor вернул неполные данные',
    });
    expect(
      parseTokenHarborAllowance({
        on_plan: false,
        activated: true,
        models_enabled: true,
      }),
    ).toEqual({ ok: false, error: 'TokenHarbor вернул неполные данные' });
  });
});

describe('TokenHarbor: запрос free-tier', () => {
  it('идёт на /api/cli/free-tier с Bearer-ключом', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe(TOKENHARBOR_ALLOWANCE_URL);
      expect(init?.headers).toMatchObject({ Authorization: 'Bearer thk_live_allow' });
      return jsonResponse(freeTier);
    }) as unknown as typeof fetch;

    const result = await fetchTokenHarborAllowance('thk_live_allow', fetchImpl);
    expect(result.ok).toBe(true);
  });

  it('401 и 429 дают понятную ошибку и статус', async () => {
    const unauthorized = await fetchTokenHarborAllowance(
      'bad',
      (async () => new Response('no', { status: 401 })) as unknown as typeof fetch,
    );
    expect(unauthorized).toEqual({
      ok: false,
      error: 'Ключ отклонён TokenHarbor (HTTP 401)',
      status: 401,
    });

    const limited = await fetchTokenHarborAllowance(
      'key',
      (async () => new Response('slow down', { status: 429 })) as unknown as typeof fetch,
    );
    expect(limited).toEqual({
      ok: false,
      error: 'TokenHarbor ограничил частоту запросов (HTTP 429)',
      status: 429,
    });
  });

  it('сеть и некорректный JSON не роняют обход', async () => {
    const network = await fetchTokenHarborAllowance(
      'key',
      (async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
    );
    expect(network).toEqual({ ok: false, error: 'TokenHarbor не ответил (сеть или таймаут)' });

    const broken = await fetchTokenHarborAllowance(
      'key',
      (async () => new Response('not json', { status: 200 })) as unknown as typeof fetch,
    );
    expect(broken).toEqual({ ok: false, error: 'TokenHarbor вернул некорректный ответ' });
  });
});

describe('TokenHarbor: фоновый обход остатков', () => {
  it('не проверяет аккаунт без идущего окна', async () => {
    await makeKey('без окна', 'thk_live_allow_no_window');
    const fetchImpl = vi.fn(async () => jsonResponse(freeTier)) as unknown as typeof fetch;
    const result = await runTokenHarborAllowanceSweep({
      now: NOW,
      fetchImpl,
      delayMs: 0,
    });
    expect(result).toMatchObject({ total: 0, checked: 0, updated: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('записывает процент, исчерпание, сброс, план и время периода с сайта', async () => {
    const alphaId = await makeKey('альфа', 'thk_live_allow_alpha');
    const betaId = await makeKey('бета', 'thk_live_allow_beta');
    await copyTokenHarborKey(owner, alphaId, NOW);
    await copyTokenHarborKey(owner, betaId, NOW);

    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const authorization = String((init?.headers as Record<string, string>).Authorization ?? '');
      if (authorization.includes('alpha')) {
        return jsonResponse(freeTier);
      }
      return jsonResponse({
        ...freeTier,
        used_pct: 100,
        exhausted: true,
        reset_at: '2026-12-29T10:00:00.000Z',
      });
    }) as unknown as typeof fetch;

    const result = await runTokenHarborAllowanceSweep({
      now: NOW,
      fetchImpl,
      delayMs: 0,
    });
    expect(result).toMatchObject({ total: 2, checked: 2, updated: 2, failed: 0, locked: false });

    const accounts = await listTokenHarborAccounts(owner, NOW);
    const alpha = accounts.find((account) => account.id === alphaId);
    const beta = accounts.find((account) => account.id === betaId);
    expect(alpha).toMatchObject({
      allowanceUsedPct: 48,
      allowanceExhausted: false,
      allowanceResetAt: '2026-12-30T10:00:00.000Z',
      allowancePlan: 'Free tier',
      allowanceCheckedAt: NOW.toISOString(),
      allowanceError: null,
      allowanceInvalid: false,
      // Конец периода взят с сайта: reset_at + час буфера; начало — reset_at - 7 суток.
      windowStartedAt: '2026-12-23T10:00:00.000Z',
      windowEndsAt: '2026-12-30T11:00:00.000Z',
    });
    expect(beta).toMatchObject({
      allowanceUsedPct: 100,
      allowanceExhausted: true,
      allowanceResetAt: '2026-12-29T10:00:00.000Z',
      allowanceCheckedAt: NOW.toISOString(),
      windowEndsAt: '2026-12-29T11:00:00.000Z',
    });
  });

  it('за один тик проверяет один аккаунт и в следующий тик берёт другой', async () => {
    const firstId = await makeKey('первый тик', 'tick-first');
    const secondId = await makeKey('второй тик', 'tick-second');
    await copyTokenHarborKey(owner, firstId, NOW);
    await copyTokenHarborKey(owner, secondId, NOW);

    const fetchImpl = vi.fn(async () => jsonResponse(freeTier)) as unknown as typeof fetch;
    const firstTick = await runTokenHarborAllowanceSweep({
      now: NOW,
      fetchImpl,
      delayMs: 0,
      limit: 1,
    });
    expect(firstTick).toMatchObject({ total: 1, checked: 1, updated: 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const afterFirst = await listTokenHarborAccounts(owner, NOW);
    expect(afterFirst.find((account) => account.id === firstId)?.allowanceCheckedAt).toBe(
      NOW.toISOString(),
    );
    expect(afterFirst.find((account) => account.id === secondId)?.allowanceCheckedAt).toBeNull();

    const secondNow = new Date(NOW.getTime() + 60_000);
    const secondTick = await runTokenHarborAllowanceSweep({
      now: secondNow,
      fetchImpl,
      delayMs: 0,
      limit: 1,
    });
    expect(secondTick).toMatchObject({ total: 1, checked: 1, updated: 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const afterSecond = await listTokenHarborAccounts(owner, secondNow);
    expect(afterSecond.find((account) => account.id === secondId)?.allowanceCheckedAt).toBe(
      secondNow.toISOString(),
    );
  });

  it('не проверяет исчерпанный аккаунт до сброса; после сброса — только вручную', async () => {
    const id = await makeKey('исчерпан', 'thk_live_allow_exhausted');
    await copyTokenHarborKey(owner, id, NOW);
    await runTokenHarborAllowanceSweep({
      now: NOW,
      fetchImpl: (async () =>
        jsonResponse({
          ...freeTier,
          used_pct: 100,
          exhausted: true,
          reset_at: '2026-12-29T10:00:00.000Z',
        })) as unknown as typeof fetch,
      delayMs: 0,
    });

    const skipped = vi.fn(async () => jsonResponse(freeTier)) as unknown as typeof fetch;
    const beforeReset = await runTokenHarborAllowanceSweep({
      now: new Date('2026-12-23T12:05:00.000Z'),
      fetchImpl: skipped,
      delayMs: 0,
    });
    expect(beforeReset).toMatchObject({ total: 0, checked: 0 });
    expect(skipped).not.toHaveBeenCalled();

    const afterResetAt = new Date('2026-12-29T10:01:00.000Z');
    const afterResetFetch = vi.fn(async () =>
      jsonResponse({
        ...freeTier,
        used_pct: 0,
        exhausted: false,
        reset_at: '2027-01-05T10:00:00.000Z',
      }),
    ) as unknown as typeof fetch;
    const afterReset = await runTokenHarborAllowanceSweep({
      now: afterResetAt,
      fetchImpl: afterResetFetch,
      delayMs: 0,
    });
    // Автопроверка уже остановлена: с момента копирования прошло больше 2 часов.
    expect(afterReset).toMatchObject({ total: 0, checked: 0 });
    expect(afterResetFetch).not.toHaveBeenCalled();

    const manual = await checkTokenHarborAllowanceForOwner(
      owner,
      id,
      afterResetAt,
      afterResetFetch,
    );
    expect(manual.ok).toBe(true);
    if (!manual.ok) return;
    expect(manual.data.usedPct).toBe(0);
    expect(manual.data.exhausted).toBe(false);
    expect(manual.data.error).toBeNull();

    const row = (await listTokenHarborAccounts(owner, afterResetAt)).find(
      (item) => item.id === id,
    );
    expect(row?.allowanceUsedPct).toBe(0);
    expect(row?.allowanceExhausted).toBe(false);
    // Разовая проверка не продлевает автопроверку.
    expect(row?.allowanceTrackedUntil).toBe('2026-12-23T14:00:00.000Z');
  });

  it('автопроверка останавливается через 2 часа после активации', async () => {
    const id = await makeKey('окно проверки', 'thk_live_allow_tracking');
    await copyTokenHarborKey(owner, id, NOW);

    const before = await runTokenHarborAllowanceSweep({
      now: new Date('2026-12-23T13:59:00.000Z'),
      fetchImpl: (async () => jsonResponse(freeTier)) as unknown as typeof fetch,
      delayMs: 0,
    });
    expect(before).toMatchObject({ total: 1, checked: 1 });

    const after = vi.fn(async () => jsonResponse(freeTier)) as unknown as typeof fetch;
    const expired = await runTokenHarborAllowanceSweep({
      now: new Date('2026-12-23T14:01:00.000Z'),
      fetchImpl: after,
      delayMs: 0,
    });
    expect(expired).toMatchObject({ total: 0, checked: 0 });
    expect(after).not.toHaveBeenCalled();
  });

  it('ручная проверка при ошибке вендора пишет ошибку и не продлевает автопроверку', async () => {
    const id = await makeKey('ручная ошибка', 'thk_live_allow_manual_error');
    await copyTokenHarborKey(owner, id, NOW);
    const checkedAt = new Date('2026-12-23T13:00:00.000Z');

    const result = await checkTokenHarborAllowanceForOwner(
      owner,
      id,
      checkedAt,
      (async () => new Response('no', { status: 401 })) as unknown as typeof fetch,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.error).toBe('Ключ отклонён TokenHarbor (HTTP 401)');
    expect(result.data.invalid).toBe(true);

    const row = (await listTokenHarborAccounts(owner, checkedAt)).find(
      (item) => item.id === id,
    );
    expect(row?.allowanceInvalid).toBe(true);
    expect(row?.allowanceError).toContain('HTTP 401');
    expect(row?.allowanceCheckedAt).toBe(checkedAt.toISOString());
    expect(row?.allowanceTrackedUntil).toBe('2026-12-23T14:00:00.000Z');
  });

  it('исчерпанный аккаунт после повторного копирования не идёт в автообход, но проверяется вручную', async () => {
    const id = await makeKey('повтор', 'thk_live_allow_recopy');
    await copyTokenHarborKey(owner, id, NOW);
    await runTokenHarborAllowanceSweep({
      now: NOW,
      fetchImpl: (async () =>
        jsonResponse({
          ...freeTier,
          used_pct: 100,
          exhausted: true,
          reset_at: '2026-12-29T10:00:00.000Z',
        })) as unknown as typeof fetch,
      delayMs: 0,
    });

    const skipped = await runTokenHarborAllowanceSweep({
      now: new Date('2026-12-23T12:05:00.000Z'),
      fetchImpl: (async () => jsonResponse(freeTier)) as unknown as typeof fetch,
      delayMs: 0,
    });
    expect(skipped).toMatchObject({ total: 0, checked: 0 });

    const recopiedAt = new Date('2026-12-23T12:10:00.000Z');
    await copyTokenHarborKey(owner, id, recopiedAt);
    const forced = await runTokenHarborAllowanceSweep({
      now: recopiedAt,
      fetchImpl: (async () => jsonResponse(freeTier)) as unknown as typeof fetch,
      delayMs: 0,
    });
    expect(forced).toMatchObject({ total: 0, checked: 0 });

    const manual = await checkTokenHarborAllowanceForOwner(
      owner,
      id,
      recopiedAt,
      (async () => jsonResponse(freeTier)) as unknown as typeof fetch,
    );
    expect(manual.ok).toBe(true);
    const row = (await listTokenHarborAccounts(owner, recopiedAt)).find(
      (item) => item.id === id,
    );
    expect(row?.allowanceUsedPct).toBe(48);
    expect(row?.allowanceExhausted).toBe(false);
  });

  it('временная ошибка не стирает прошлые данные, 401 помечает ключ отклонённым', async () => {
    const id = await makeKey('ошибки', 'thk_live_allow_error');
    await copyTokenHarborKey(owner, id, new Date('2026-12-23T12:00:00.000Z'));
    await runTokenHarborAllowanceSweep({
      now: new Date('2026-12-23T12:00:00.000Z'),
      fetchImpl: (async () => jsonResponse(freeTier)) as unknown as typeof fetch,
      delayMs: 0,
    });

    const failedAt = new Date('2026-12-23T12:05:00.000Z');
    await runTokenHarborAllowanceSweep({
      now: failedAt,
      fetchImpl: (async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
      delayMs: 0,
    });
    let row = (await listTokenHarborAccounts(owner, failedAt)).find((item) => item.id === id);
    expect(row?.allowanceUsedPct).toBe(48);
    expect(row?.allowanceCheckedAt).toBe(failedAt.toISOString());
    expect(row?.allowanceError).toBe('TokenHarbor не ответил (сеть или таймаут)');
    expect(row?.allowanceErrorAt).toBe(failedAt.toISOString());
    expect(row?.allowanceInvalid).toBe(false);

    const backoff = await runTokenHarborAllowanceSweep({
      now: new Date('2026-12-23T12:10:00.000Z'),
      fetchImpl: (async () => new Response('no', { status: 401 })) as unknown as typeof fetch,
      delayMs: 0,
    });
    expect(backoff).toMatchObject({ total: 0, checked: 0 });

    const rejectedAt = new Date('2026-12-23T12:25:00.000Z');
    await runTokenHarborAllowanceSweep({
      now: rejectedAt,
      fetchImpl: (async () => new Response('no', { status: 401 })) as unknown as typeof fetch,
      delayMs: 0,
    });
    row = (await listTokenHarborAccounts(owner, rejectedAt)).find((item) => item.id === id);
    expect(row?.allowanceInvalid).toBe(true);
    expect(row?.allowanceError).toBe('Ключ отклонён TokenHarbor (HTTP 401)');

    const fixedAt = new Date('2026-12-23T12:30:00.000Z');
    await copyTokenHarborKey(owner, id, fixedAt);
    await runTokenHarborAllowanceSweep({
      now: fixedAt,
      fetchImpl: (async () =>
        jsonResponse({ ...freeTier, used_pct: 60, exhausted: false })) as unknown as typeof fetch,
      delayMs: 0,
    });
    row = (await listTokenHarborAccounts(owner, fixedAt)).find((item) => item.id === id);
    expect(row?.allowanceUsedPct).toBe(60);
    expect(row?.allowanceInvalid).toBe(false);
    expect(row?.allowanceError).toBeNull();
  });

  it('ручная проверка ходит только в выбранный аккаунт и не трогает остальные', async () => {
    const firstId = await makeKey('первый ручной', 'manual-first');
    const secondId = await makeKey('второй ручной', 'manual-second');
    await copyTokenHarborKey(owner, firstId, NOW);
    await copyTokenHarborKey(owner, secondId, NOW);

    const fetchImpl = vi.fn(async () =>
      jsonResponse({ ...freeTier, used_pct: 77, exhausted: false }),
    ) as unknown as typeof fetch;
    const checkedAt = new Date('2026-12-23T13:00:00.000Z');
    const result = await checkTokenHarborAllowanceForOwner(
      owner,
      firstId,
      checkedAt,
      fetchImpl,
    );
    expect(result.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const accounts = await listTokenHarborAccounts(owner, checkedAt);
    const first = accounts.find((item) => item.id === firstId);
    const second = accounts.find((item) => item.id === secondId);
    expect(first?.allowanceUsedPct).toBe(77);
    expect(first?.allowanceCheckedAt).toBe(checkedAt.toISOString());
    expect(second?.allowanceUsedPct).toBeNull();
    expect(second?.allowanceCheckedAt).toBeNull();
  });
});
