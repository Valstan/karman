import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import {
  secretsAudit,
  secretsProject,
  secretsToken,
  tokenHarborAccount,
} from '@/lib/db/schema';
import { hashToken } from '@/lib/secrets/token';
import { decryptSecret, encryptSecret } from '@/lib/secrets/crypto';
import {
  TOKENHARBOR_ALLOWANCE_URL,
  TOKENHARBOR_BASE_URL,
  TOKENHARBOR_LEASE_MS,
  TOKENHARBOR_MODEL_HINT,
  TokenHarborDuplicateError,
  checkTokenHarborAccount,
  createTokenHarborAccount,
  issueTokenHarborKey,
  listTokenHarborAccounts,
  reportTokenHarborKey,
  tokenHarborKeyAad,
  tokenHarborKeyHint,
} from '@/lib/services/tokenharbor';

/**
 * Пул API-ключей TokenHarbor (заказ владельца 22.12.2026).
 *
 * Проверяется на настоящей схеме (pglite + миграции) и с подменённым global
 * fetch: наружу не ходим, к официальному allowance-эндпоинту — только мок.
 * Что обязано быть верно: ключ шифруется и расшифровывается, почта уникальна,
 * список не отдаёт ключ, проверка лимита обновляет снимок/состояния, аренда
 * идемпотентна для того же потребителя и не отдаётся другому, доклад снимает
 * аренду, read-only токен получает 403, в аудите нет ключа.
 */

const refs = vi.hoisted(() => ({ current: undefined as TestDb | undefined }));
vi.mock('@/lib/db/client', () => ({
  get db() {
    return refs.current;
  },
}));

let pg: PGlite | undefined;

process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 7).toString('base64');

const OWNER_ID = 1;
const ROOM_TOKEN = 'skm_th_test_room_token_0123456789abcdef';
const RO_TOKEN = 'skm_th_test_readonly_token_0123456789';
const NOW = new Date('2026-12-15T06:00:00Z');
const KEY_A = 'thk_live_account_A_secret_0000aaaa';
const KEY_B = 'thk_live_account_B_secret_0000bbbb';
const OWNER = {
  id: OWNER_ID,
  username: 'admin',
  email: 'admin@local',
  firstName: 'Админ',
  lastName: '',
  isSuperuser: true,
};

const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>();

function allowance(overrides: Record<string, unknown> = {}): Response {
  return new Response(
    JSON.stringify({
      plan_name: null,
      on_plan: false,
      plan_used_pct: 0,
      plan_exhausted: false,
      used_pct: 42,
      exhausted: false,
      activated: true,
      period_started_at: '2026-12-15T00:00:00Z',
      period_ends_at: '2026-12-22T00:00:00Z',
      reset_at: '2026-12-22T00:00:00Z',
      models: ['deepseek-v4.1-flash:free'],
      models_enabled: ['deepseek-v4.1-flash:free'],
      ...overrides,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

async function makeRoom(slug: string, token: string, canWrite: boolean) {
  const [room] = await refs.current!
    .insert(secretsProject)
    .values({ userId: OWNER_ID, name: slug, slug })
    .returning({ id: secretsProject.id });
  await refs.current!.insert(secretsToken).values({
    projectId: room!.id,
    name: canWrite ? 'rw' : 'ro',
    tokenPrefix: token.slice(0, 12),
    tokenHash: hashToken(token),
    canWrite,
  });
  return room!.id;
}

async function makeAccount(options: {
  email: string;
  apiKey?: string;
  state?: 'active' | 'exhausted' | 'invalid' | 'disabled';
  exhausted?: boolean;
  resetAt?: string | null;
  lastIssuedAt?: string | null;
  busyBy?: string | null;
  leaseExpiresAt?: string | null;
  onPlan?: boolean;
  planExhausted?: boolean;
}): Promise<number> {
  const apiKey = options.apiKey ?? KEY_A;
  const [row] = await refs.current!
    .insert(tokenHarborAccount)
    .values({
      userId: OWNER_ID,
      title: options.email.split('@')[0] ?? '',
      email: options.email,
      keyCt: '',
      keyIv: '',
      keyTag: '',
      keyHint: '',
      state: options.state ?? 'active',
      exhausted: options.exhausted ?? false,
      resetAt: options.resetAt ?? null,
      lastIssuedAt: options.lastIssuedAt ?? null,
      busyBy: options.busyBy ?? null,
      leaseExpiresAt: options.leaseExpiresAt ?? null,
      onPlan: options.onPlan ?? false,
      planExhausted: options.planExhausted ?? false,
    })
    .returning({ id: tokenHarborAccount.id });
  const enc = encryptSecret(apiKey, tokenHarborKeyAad(row!.id));
  await refs.current!
    .update(tokenHarborAccount)
    .set({
      keyCt: enc.ciphertext,
      keyIv: enc.iv,
      keyTag: enc.authTag,
      keyHint: tokenHarborKeyHint(apiKey),
    })
    .where(eq(tokenHarborAccount.id, row!.id));
  return row!.id;
}

async function rowOf(id: number) {
  const [row] = await refs.current!
    .select()
    .from(tokenHarborAccount)
    .where(eq(tokenHarborAccount.id, id))
    .limit(1);
  return row!;
}

beforeEach(async () => {
  const t = await createTestDb();
  pg = t.pg;
  refs.current = t.db;
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(allowance());
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await pg?.close();
  refs.current = undefined;
});

describe('TokenHarbor: создание, шифрование, список', () => {
  it('ключ шифруется, расшифровывается обратно, почта нормализуется, title — local part', async () => {
    const id = await createTokenHarborAccount(OWNER, {
      email: '  Owner@Example.COM  ',
      title: '',
      apiKey: KEY_A,
    });
    const row = await rowOf(id);
    expect(row.email).toBe('owner@example.com');
    expect(row.title).toBe('owner');
    expect(row.keyHint).toBe(tokenHarborKeyHint(KEY_A));
    expect(row.keyHint).toBe('••••aaaa');
    expect(row.keyCt).not.toContain(KEY_A);
    expect(JSON.stringify(row)).not.toContain(KEY_A);
    expect(
      decryptSecret(
        { ciphertext: row.keyCt, iv: row.keyIv, authTag: row.keyTag },
        tokenHarborKeyAad(id),
      ),
    ).toBe(KEY_A);

    // Живая проверка после вставки запросила официальный эндпоинт с ключом в заголовке.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe(TOKENHARBOR_ALLOWANCE_URL);
    const init = fetchMock.mock.calls[0]![1];
    expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY_A}`);
    expect(row.state).toBe('active');
    expect(row.usedPct).toBe(42);
    expect(row.lastCheckedAt).not.toBeNull();
    expect(row.lastCheckError).toBeNull();
  });

  it('сбой живой проверки при создании не ломает создание', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('network down'));
    const id = await createTokenHarborAccount(OWNER, {
      email: 'offline@example.com',
      apiKey: KEY_A,
    });
    const row = await rowOf(id);
    expect(row.email).toBe('offline@example.com');
    expect(row.state).toBe('active');
    expect(row.lastCheckError).toContain('TokenHarbor недоступен');
  });

  it('дубль почты (в другом регистре) отклоняется внятной ошибкой', async () => {
    await createTokenHarborAccount(OWNER, { email: 'dup@example.com', apiKey: KEY_A });
    await expect(
      createTokenHarborAccount(OWNER, { email: 'DUP@example.com', apiKey: KEY_B }),
    ).rejects.toBeInstanceOf(TokenHarborDuplicateError);
    await expect(
      createTokenHarborAccount(OWNER, { email: 'dup@example.com', apiKey: KEY_B }),
    ).rejects.toThrow('уже есть');
    const rows = await refs.current!.select().from(tokenHarborAccount);
    expect(rows).toHaveLength(1);
  });

  it('список отдаёт подсказку, но не ключ; истёкший reset_at делает exhausted эффективно active', async () => {
    const activeId = await makeAccount({ email: 'active@example.com', apiKey: KEY_A });
    const exhaustedId = await makeAccount({
      email: 'old@example.com',
      apiKey: KEY_B,
      state: 'exhausted',
      exhausted: true,
      resetAt: '2026-12-14T00:00:00Z',
    });
    const items = await listTokenHarborAccounts(OWNER, NOW);
    expect(items).toHaveLength(2);
    const active = items.find((item) => item.id === activeId)!;
    const old = items.find((item) => item.id === exhaustedId)!;
    expect(active.keyHint).toBe('••••aaaa');
    expect(active.keyHint).not.toContain(KEY_A);
    expect(JSON.stringify(items)).not.toContain(KEY_A);
    expect(JSON.stringify(items)).not.toContain(KEY_B);
    for (const item of items) {
      expect(item).not.toHaveProperty('keyCt');
      expect(item).not.toHaveProperty('keyIv');
      expect(item).not.toHaveProperty('keyTag');
    }
    expect(old.state).toBe('active');
    expect(old.pendingReset).toBe(true);
    // В БД состояние не переписано чтением.
    expect((await rowOf(exhaustedId)).state).toBe('exhausted');
  });
});

describe('TokenHarbor: живая проверка лимита', () => {
  it('200 active обновляет снимок; 200 exhausted переводит в exhausted; план тоже', async () => {
    const id = await makeAccount({ email: 'check@example.com' });
    fetchMock.mockResolvedValueOnce(
      allowance({
        used_pct: 77,
        exhausted: false,
        plan_name: 'Pro',
        on_plan: true,
        plan_used_pct: 33,
        plan_exhausted: false,
        reset_at: '2026-12-20T12:34:56Z',
        period_started_at: '2026-12-13T12:34:56Z',
        period_ends_at: '2026-12-20T12:34:56Z',
      }),
    );
    const active = await checkTokenHarborAccount(OWNER, id, NOW);
    expect(active).not.toBeNull();
    expect(active!.ok).toBe(true);
    expect(active!.state).toBe('active');
    const row = await rowOf(id);
    expect(row.usedPct).toBe(77);
    expect(row.exhausted).toBe(false);
    expect(row.planName).toBe('Pro');
    expect(row.onPlan).toBe(true);
    expect(row.planUsedPct).toBe(33);
    expect(new Date(row.resetAt!).getTime()).toBe(Date.parse('2026-12-20T12:34:56.000Z'));
    expect(new Date(row.periodStartedAt!).getTime()).toBe(Date.parse('2026-12-13T12:34:56.000Z'));
    expect(row.activated).toBe(true);
    expect(row.lastCheckError).toBeNull();

    fetchMock.mockResolvedValueOnce(allowance({ used_pct: 100, exhausted: true }));
    const exhausted = await checkTokenHarborAccount(OWNER, id, NOW);
    expect(exhausted!.state).toBe('exhausted');
    expect((await rowOf(id)).state).toBe('exhausted');
    expect((await rowOf(id)).exhausted).toBe(true);
    expect((await rowOf(id)).usedPct).toBe(100);

    fetchMock.mockResolvedValueOnce(
      allowance({
        exhausted: false,
        on_plan: true,
        plan_name: 'Pro',
        plan_used_pct: 100,
        plan_exhausted: true,
      }),
    );
    const plan = await checkTokenHarborAccount(OWNER, id, NOW);
    expect(plan!.state).toBe('exhausted');
    const planRow = await rowOf(id);
    expect(planRow.state).toBe('exhausted');
    expect(planRow.exhausted).toBe(false);
    expect(planRow.planExhausted).toBe(true);
  });

  it('401/403 → invalid с ошибкой; успешный 200 возвращает invalid в active', async () => {
    const id = await makeAccount({ email: 'bad@example.com' });
    fetchMock.mockResolvedValueOnce(new Response('no', { status: 401 }));
    const denied = await checkTokenHarborAccount(OWNER, id, NOW);
    expect(denied!.ok).toBe(true);
    expect(denied!.state).toBe('invalid');
    let row = await rowOf(id);
    expect(row.state).toBe('invalid');
    expect(row.lastCheckError).toContain('401');

    fetchMock.mockResolvedValueOnce(allowance({ exhausted: false, used_pct: 5 }));
    const revived = await checkTokenHarborAccount(OWNER, id, NOW);
    expect(revived!.state).toBe('active');
    row = await rowOf(id);
    expect(row.state).toBe('active');
    expect(row.lastCheckError).toBeNull();
    expect(row.usedPct).toBe(5);
  });

  it('сетевая ошибка и 5xx сохраняют состояние и пишут last_check_error', async () => {
    const id = await makeAccount({ email: 'net@example.com' });
    fetchMock.mockRejectedValueOnce(new TypeError('network down'));
    const network = await checkTokenHarborAccount(OWNER, id, NOW);
    expect(network!.ok).toBe(false);
    expect(network!.state).toBe('active');
    let row = await rowOf(id);
    expect(row.state).toBe('active');
    expect(row.lastCheckError).toContain('TokenHarbor недоступен');
    expect(new Date(row.lastCheckedAt!).getTime()).toBe(NOW.getTime());

    fetchMock.mockResolvedValueOnce(new Response('boom', { status: 500 }));
    const serverError = await checkTokenHarborAccount(OWNER, id, NOW);
    expect(serverError!.ok).toBe(false);
    expect(serverError!.state).toBe('active');
    row = await rowOf(id);
    expect(row.state).toBe('active');
    expect(row.lastCheckError).toContain('HTTP 500');
  });

  it('битый JSON/схема — ошибка проверки, состояние не меняется', async () => {
    const id = await makeAccount({ email: 'garbage@example.com' });
    fetchMock.mockResolvedValueOnce(new Response('not json', { status: 200 }));
    const badJson = await checkTokenHarborAccount(OWNER, id, NOW);
    expect(badJson!.ok).toBe(false);
    expect(badJson!.state).toBe('active');
    expect((await rowOf(id)).lastCheckError).toContain('не JSON');

    fetchMock.mockResolvedValueOnce(allowance({ used_pct: 150 }));
    const badSchema = await checkTokenHarborAccount(OWNER, id, NOW);
    expect(badSchema!.ok).toBe(false);
    expect((await rowOf(id)).state).toBe('active');
    expect((await rowOf(id)).lastCheckError).toContain('Некорректный ответ');
  });
});

describe('TokenHarbor: машинная выдача и доклады', () => {
  it('выдаёт ключ, тот же потребитель получает ту же аренду, другой — all_busy', async () => {
    await makeRoom('dsh-host', ROOM_TOKEN, true);
    const id = await makeAccount({ email: 'a@example.com', apiKey: KEY_A });

    const first = await issueTokenHarborKey(ROOM_TOKEN, '127.0.0.1', { now: NOW });
    expect('error' in first).toBe(false);
    if ('error' in first) return;
    expect(first.key).toBe(KEY_A);
    expect(first.account?.id).toBe(id);
    expect(first.account?.email).toBe('a@example.com');
    expect(first.base_url).toBe(TOKENHARBOR_BASE_URL);
    expect(first.model_hint).toBe(TOKENHARBOR_MODEL_HINT);
    expect(first.reason).toBeNull();
    expect(first.lease).toEqual({
      consumer: 'dsh-host',
      leased_until: new Date(NOW.getTime() + TOKENHARBOR_LEASE_MS).toISOString(),
    });
    let row = await rowOf(id);
    expect(row.busyBy).toBe('dsh-host');
    expect(new Date(row.lastIssuedAt!).getTime()).toBe(NOW.getTime());

    // Повтор того же потребителя через час: тот же ключ, аренда продлена.
    const later = new Date(NOW.getTime() + 60 * 60 * 1000);
    const second = await issueTokenHarborKey(ROOM_TOKEN, '127.0.0.1', { now: later });
    expect('error' in second).toBe(false);
    if ('error' in second) return;
    expect(second.key).toBe(KEY_A);
    expect(second.account?.id).toBe(id);
    expect(second.lease?.leased_until).toBe(
      new Date(later.getTime() + TOKENHARBOR_LEASE_MS).toISOString(),
    );
    row = await rowOf(id);
    expect(new Date(row.leaseExpiresAt!).getTime()).toBe(
      new Date(second.lease!.leased_until).getTime(),
    );
    expect(new Date(row.lastIssuedAt!).getTime()).toBe(later.getTime());

    // Другой потребитель (заголовок X-TokenHarbor-Project) занятый ключ не получает.
    const busy = await issueTokenHarborKey(ROOM_TOKEN, '127.0.0.1', {
      now: later,
      project: 'other-project',
    });
    expect('error' in busy).toBe(false);
    if ('error' in busy) return;
    expect(busy.key).toBeNull();
    expect(busy.account).toBeNull();
    expect(busy.lease).toBeNull();
    expect(busy.reason).toBe('all_busy');
    expect((await rowOf(id)).busyBy).toBe('dsh-host');

    const audits = await refs.current!
      .select()
      .from(secretsAudit)
      .where(eq(secretsAudit.action, 'tokenharbor_key_issued'));
    expect(audits.length).toBeGreaterThanOrEqual(2);
    expect(audits.some((audit) => audit.detail?.includes(`#${id}`))).toBe(true);
    for (const audit of audits) {
      expect(audit.detail ?? '').not.toContain(KEY_A);
      expect(audit.detail ?? '').not.toContain('thk_live');
    }
  });

  it('занятый ключ не отдаётся другому, даже если он свежий; свободный берётся по кругу', async () => {
    await makeRoom('dsh-host', ROOM_TOKEN, true);
    const idA = await makeAccount({ email: 'a@example.com', apiKey: KEY_A });
    const idB = await makeAccount({ email: 'b@example.com', apiKey: KEY_B });

    const first = await issueTokenHarborKey(ROOM_TOKEN, '127.0.0.1', { now: NOW });
    expect('error' in first).toBe(false);
    if ('error' in first) return;
    expect(first.account?.id).toBe(idA);

    const second = await issueTokenHarborKey(ROOM_TOKEN, '127.0.0.1', {
      now: NOW,
      project: 'second-project',
    });
    expect('error' in second).toBe(false);
    if ('error' in second) return;
    expect(second.account?.id).toBe(idB);
    expect(second.key).toBe(KEY_B);
    expect((await rowOf(idA)).busyBy).toBe('dsh-host');
    expect((await rowOf(idB)).busyBy).toBe('second-project');
  });

  it('пропускает исчерпанный живой проверкой аккаунт и берёт следующий', async () => {
    await makeRoom('dsh-host', ROOM_TOKEN, true);
    const idA = await makeAccount({ email: 'a@example.com', apiKey: KEY_A });
    const idB = await makeAccount({ email: 'b@example.com', apiKey: KEY_B });
    fetchMock
      .mockResolvedValueOnce(allowance({ exhausted: true, used_pct: 100 }))
      .mockResolvedValueOnce(allowance({ exhausted: false, used_pct: 10 }));

    const result = await issueTokenHarborKey(ROOM_TOKEN, '127.0.0.1', { now: NOW });
    expect('error' in result).toBe(false);
    if ('error' in result) return;
    expect(result.account?.id).toBe(idB);
    expect(result.key).toBe(KEY_B);
    expect((await rowOf(idA)).state).toBe('exhausted');
    expect((await rowOf(idA)).exhausted).toBe(true);
    expect((await rowOf(idA)).busyBy).toBeNull();
    expect((await rowOf(idB)).busyBy).toBe('dsh-host');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('пустой пул → no_accounts; только исчерпанные → all_exhausted', async () => {
    await makeRoom('dsh-host', ROOM_TOKEN, true);
    const empty = await issueTokenHarborKey(ROOM_TOKEN, '127.0.0.1', { now: NOW });
    expect('error' in empty).toBe(false);
    if ('error' in empty) return;
    expect(empty.key).toBeNull();
    expect(empty.account).toBeNull();
    expect(empty.lease).toBeNull();
    expect(empty.reason).toBe('no_accounts');
    expect(empty.base_url).toBe(TOKENHARBOR_BASE_URL);
    expect(empty.model_hint).toBe(TOKENHARBOR_MODEL_HINT);

    await makeAccount({
      email: 'spent@example.com',
      state: 'exhausted',
      exhausted: true,
      resetAt: '2026-12-30T00:00:00Z',
    });
    const exhausted = await issueTokenHarborKey(ROOM_TOKEN, '127.0.0.1', { now: NOW });
    expect('error' in exhausted).toBe(false);
    if ('error' in exhausted) return;
    expect(exhausted.key).toBeNull();
    expect(exhausted.reason).toBe('all_exhausted');
  });

  it('живая аренда, ставшая исчерпанной, снимается и ключ берётся другой', async () => {
    await makeRoom('dsh-host', ROOM_TOKEN, true);
    const idA = await makeAccount({
      email: 'a@example.com',
      apiKey: KEY_A,
      busyBy: 'dsh-host',
      leaseExpiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
    });
    const idB = await makeAccount({ email: 'b@example.com', apiKey: KEY_B });
    fetchMock
      .mockResolvedValueOnce(allowance({ exhausted: true, used_pct: 100 }))
      .mockResolvedValueOnce(allowance({ exhausted: false, used_pct: 1 }));

    const result = await issueTokenHarborKey(ROOM_TOKEN, '127.0.0.1', { now: NOW });
    expect('error' in result).toBe(false);
    if ('error' in result) return;
    expect(result.account?.id).toBe(idB);
    const rowA = await rowOf(idA);
    expect(rowA.state).toBe('exhausted');
    expect(rowA.busyBy).toBeNull();
    expect(rowA.leaseExpiresAt).toBeNull();
  });

  it('доклад exhausted снимает аренду, помечает exhausted и пишет reset_at без ключа в аудите', async () => {
    await makeRoom('dsh-host', ROOM_TOKEN, true);
    const id = await makeAccount({ email: 'a@example.com', apiKey: KEY_A });
    const issued = await issueTokenHarborKey(ROOM_TOKEN, '127.0.0.1', {
      now: NOW,
      project: 'dsh',
    });
    expect('error' in issued).toBe(false);
    const resetAt = '2026-12-22T09:00:00Z';
    const reported = await reportTokenHarborKey(ROOM_TOKEN, '127.0.0.1', {
      account_id: id,
      outcome: 'exhausted',
      reset_at: resetAt,
      project: 'dsh',
    });
    expect('error' in reported).toBe(false);
    if ('error' in reported) return;
    expect(reported.state).toBe('exhausted');
    expect(reported.exhausted).toBe(true);
    expect(new Date(reported.reset_at!).getTime()).toBe(Date.parse(resetAt));
    const row = await rowOf(id);
    expect(row.state).toBe('exhausted');
    expect(row.exhausted).toBe(true);
    expect(new Date(row.resetAt!).getTime()).toBe(Date.parse(resetAt));
    expect(row.busyBy).toBeNull();
    expect(row.busyAt).toBeNull();
    expect(row.leaseExpiresAt).toBeNull();

    const audits = await refs.current!
      .select()
      .from(secretsAudit)
      .where(eq(secretsAudit.action, 'tokenharbor_key_reported'));
    expect(audits).toHaveLength(1);
    expect(audits[0]!.detail).toContain(`#${id}`);
    expect(audits[0]!.detail).toContain('exhausted');
    expect(audits[0]!.detail ?? '').not.toContain(KEY_A);
  });

  it('доклад не держателя аренды — 409; released снимает аренду, но состояние не меняет; invalid помечает', async () => {
    await makeRoom('dsh-host', ROOM_TOKEN, true);
    const id = await makeAccount({ email: 'a@example.com', apiKey: KEY_A });
    await issueTokenHarborKey(ROOM_TOKEN, '127.0.0.1', {
      now: NOW,
      project: 'holder',
    });

    const foreign = await reportTokenHarborKey(ROOM_TOKEN, '127.0.0.1', {
      account_id: id,
      outcome: 'invalid',
      project: 'intruder',
    });
    expect('error' in foreign).toBe(true);
    if (!('error' in foreign)) return;
    expect(foreign.error.status).toBe(409);
    let row = await rowOf(id);
    expect(row.busyBy).toBe('holder');
    expect(row.state).toBe('active');

    // Без заголовка (roomSlug = dsh-host) — тоже не держатель.
    const noHeader = await reportTokenHarborKey(ROOM_TOKEN, '127.0.0.1', {
      account_id: id,
      outcome: 'released',
    });
    expect('error' in noHeader).toBe(true);
    if (!('error' in noHeader)) return;
    expect(noHeader.error.status).toBe(409);

    const released = await reportTokenHarborKey(ROOM_TOKEN, '127.0.0.1', {
      account_id: id,
      outcome: 'released',
      project: 'holder',
    });
    expect('error' in released).toBe(false);
    row = await rowOf(id);
    expect(row.busyBy).toBeNull();
    expect(row.leaseExpiresAt).toBeNull();
    expect(row.state).toBe('active');

    // Снова арендуем и докладываем invalid.
    const again = await issueTokenHarborKey(ROOM_TOKEN, '127.0.0.1', {
      now: NOW,
      project: 'holder',
    });
    expect('error' in again).toBe(false);
    const invalid = await reportTokenHarborKey(ROOM_TOKEN, '127.0.0.1', {
      account_id: id,
      outcome: 'invalid',
      project: 'holder',
    });
    expect('error' in invalid).toBe(false);
    row = await rowOf(id);
    expect(row.state).toBe('invalid');
    expect(row.busyBy).toBeNull();
    expect(row.leaseExpiresAt).toBeNull();
  });

  it('read-only токен комнаты — 403, неизвестный — 401; отказ пишется в аудит', async () => {
    await makeRoom('dsh-host', RO_TOKEN, false);
    await makeAccount({ email: 'a@example.com' });

    const readOnly = await issueTokenHarborKey(RO_TOKEN, '127.0.0.1', { now: NOW });
    expect('error' in readOnly).toBe(true);
    if (!('error' in readOnly)) return;
    expect(readOnly.error.status).toBe(403);

    const bad = await issueTokenHarborKey('skm_unknown_token_zzzzzzzzzzzz', '127.0.0.1', {
      now: NOW,
    });
    expect('error' in bad).toBe(true);
    if (!('error' in bad)) return;
    expect(bad.error.status).toBe(401);

    const denied = await refs.current!
      .select()
      .from(secretsAudit)
      .where(eq(secretsAudit.action, 'tokenharbor_denied'));
    expect(denied.length).toBeGreaterThanOrEqual(2);
  });
});
