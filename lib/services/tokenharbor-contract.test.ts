import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import { secretsProject, secretsToken, tokenHarborAccount } from '@/lib/db/schema';
import { hashToken } from '@/lib/secrets/token';
import { createTokenHarborAccount } from './tokenharbor';
import { GET as availableRoute } from '@/app/api/tokenharbor/keys/available/route';
import { POST as reportRoute } from '@/app/api/tokenharbor/keys/report/route';
import { GET as catalogRoute } from '@/app/api/tokenharbor/keys/catalog/route';

/**
 * G54 — живой round-trip контракта TokenHarbor (тип → клиент → валидатор → сервис →
 * хранилище → обратное чтение).
 *
 * Зачем отдельным файлом, а не в `tokenharbor-machine.test.ts`: тот бьёт по сервисам
 * напрямую и минует слой роута, а именно роут режет провод — Zod-схема принимает
 * optional-поле, а до сервиса оно не доходит, и юнит-зелёный этого НЕ видит.
 * Поэтому здесь идут НАСТОЯЩИЕ обработчики (роуты машинного API TokenHarbor):
 * запрос клиента → разбор тела → сервис → БД → обратное чтение ответа.
 *
 * Правило G54 срабатывает по событию «контракт расширился optional-полем»: каждый раз,
 * когда в контракте машинного API появляется новое поле, здесь добавляется проверка,
 * что оно доезжает до БД и читается обратно.
 *
 * Изоляция: своя БД на файл, не на тест (pglite поднимает всю схему заново — холодный
 * бут 10–25 с). Утверждения привязаны к своим id, а не к «первому в списке».
 */
const refs = vi.hoisted(() => ({ current: undefined as TestDb | undefined }));
vi.mock('@/lib/db/client', () => ({
  get db() {
    return refs.current;
  },
}));

// Фикстура мастер-ключа: crypto читает env при каждом вызове.
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 11).toString('base64');

const owner = {
  id: 1,
  username: 'admin',
  email: '',
  firstName: '',
  lastName: '',
  isSuperuser: true,
};

const ROOM_TOKEN = 'skm_tokenharbor_contract_room_0123456789';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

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

function iso(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

/** Комната потребителя с токеном на запись — им клиент ходит в машинный API. */
async function makeRoom(): Promise<void> {
  const [room] = await refs.current!
    .insert(secretsProject)
    .values({ userId: owner.id, name: 'dsh-room', slug: 'dsh-room' })
    .returning({ id: secretsProject.id });
  await refs.current!.insert(secretsToken).values({
    projectId: room!.id,
    name: 'rw',
    tokenPrefix: ROOM_TOKEN.slice(0, 12),
    tokenHash: hashToken(ROOM_TOKEN),
    canWrite: true,
  });
}

async function makeKey(name: string, apiKey: string): Promise<number> {
  const created = await createTokenHarborAccount(owner, { name, apiKey });
  if (!created.ok) throw new Error(created.error);
  return created.data.id;
}

type AccountPatch = {
  windowStartedAt?: string | null;
  windowEndsAt?: string | null;
  usedAt?: string | null;
  availableAt?: string | null;
  allowanceExhausted?: boolean | null;
  allowanceUsedPct?: number | null;
  allowanceResetAt?: string | null;
};

async function patch(id: number, values: AccountPatch): Promise<void> {
  await refs.current!.update(tokenHarborAccount).set(values).where(eq(tokenHarborAccount.id, id));
}

async function rowOf(id: number) {
  const [row] = await refs.current!
    .select()
    .from(tokenHarborAccount)
    .where(eq(tokenHarborAccount.id, id));
  if (!row) throw new Error(`аккаунт #${id} не найден`);
  return row;
}

function machineRequest(url: string, init?: RequestInit): Request {
  return new Request(`http://karman.local${url}`, {
    ...init,
    headers: {
      authorization: `Bearer ${ROOM_TOKEN}`,
      'x-tokenharbor-project': 'dsh-watch',
      ...(init?.headers ?? {}),
    },
  });
}

async function available(query: string) {
  const res = await availableRoute(
    machineRequest(`/api/tokenharbor/keys/available${query}`),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function report(body: unknown) {
  const res = await reportRoute(
    machineRequest('/api/tokenharbor/keys/report', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

beforeAll(async () => {
  await makeRoom();
});

describe('G54: контракт TokenHarbor проходит все слои целиком', () => {
  it('available: без min_idle_minutes отдаётся аккаунт с идущим окном', async () => {
    const active = await makeKey('с окном', 'thk_contract_window_01');
    await patch(active, {
      windowStartedAt: iso(-DAY),
      windowEndsAt: iso(7 * DAY),
      usedAt: iso(-60_000),
      availableAt: null,
    });
    const free = await makeKey('без окна', 'thk_contract_window_02');

    const { status, body } = await available('');
    expect(status).toBe(200);
    expect((body.account as { id: number }).id).toBe(active);
    expect(free).not.toBe(active);
  });

  it('available: min_idle_minutes отсекает недавно использованный аккаунт', async () => {
    const active = await makeKey('с окном', 'thk_contract_idle_01');
    await patch(active, {
      windowStartedAt: iso(-DAY),
      windowEndsAt: iso(7 * DAY),
      usedAt: iso(-60_000),
      availableAt: null,
    });
    const free = await makeKey('без окна', 'thk_contract_idle_02');

    const { status, body } = await available('?min_idle_minutes=5');
    expect(status).toBe(200);
    // Аккаунт с идущим окном использован минуту назад — фильтр его отвёл,
    // и выдался другой (тот, что без окна).
    expect((body.account as { id: number }).id).toBe(free);
  });

  it('available: exclude убирает переданный аккаунт и не занимает его', async () => {
    const excluded = await makeKey('исключённый', 'thk_contract_exclude_01');
    await patch(excluded, {
      windowStartedAt: iso(-DAY),
      windowEndsAt: iso(7 * DAY),
      usedAt: iso(-20 * 60_000),
      availableAt: null,
    });
    const other = await makeKey('другой', 'thk_contract_exclude_02');
    await patch(other, {
      windowStartedAt: iso(-DAY),
      windowEndsAt: iso(7 * DAY),
      usedAt: iso(-30 * 60_000),
      availableAt: null,
    });

    const { status, body } = await available(`?exclude=${excluded}`);
    expect(status).toBe(200);
    expect((body.account as { id: number }).id).toBe(other);
    // Исключённый аккаунт не только не выдан — он и не занят.
    expect((await rowOf(excluded)).availableAt).toBeNull();
  });

  it('available: current_account_id возвращает тот же ключ и не сбрасывает окно', async () => {
    const windowEndsAt = iso(7 * DAY);
    const current = await makeKey('текущий', 'thk_contract_current_01');
    await patch(current, {
      windowStartedAt: iso(-DAY),
      windowEndsAt,
      usedAt: iso(-20 * 60_000),
      availableAt: null,
    });
    await makeKey('другой', 'thk_contract_current_02');

    const first = await available('');
    expect((first.body.account as { id: number }).id).toBe(current);

    const again = await available(`?current_account_id=${current}`);
    expect(again.status).toBe(200);
    expect((again.body.account as { id: number }).id).toBe(current);
    expect(again.body.key).toBe(first.body.key);
    // Окно не сдвинулось: прежний конец окна на месте.
    const row = await rowOf(current);
    expect(new Date(row.windowEndsAt!).toISOString()).toBe(windowEndsAt);
  });

  it('report: доклад по самому ключу (сторож знает ключ, а не id) доезжает до БД', async () => {
    const id = await makeKey('по ключу', 'thk_contract_report_key_01');

    const { status, body } = await report({
      key: 'thk_contract_report_key_01',
      outcome: 'exhausted',
    });
    expect(status).toBe(200);
    expect(body.account_id).toBe(id);

    const row = await rowOf(id);
    expect(row.allowanceExhausted).toBe(true);
    expect(row.allowanceUsedPct).toBe(100);
    expect(row.availableAt).not.toBeNull();
  });

  it('report: rate_limited отпускает аккаунт и не помечает лимит исчерпанным', async () => {
    const id = await makeKey('rate limited', 'thk_contract_rate_01');

    const { status, body } = await report({ account_id: id, outcome: 'rate_limited' });
    expect(status).toBe(200);
    expect(body.exhausted).toBe(false);

    const row = await rowOf(id);
    expect(row.availableAt).toBeNull();
    expect(row.usedAt).not.toBeNull();
    expect(row.allowanceExhausted).not.toBe(true);
  });

  it('report: reset_at потребителя доезжает до БД (время сброса лимита)', async () => {
    const id = await makeKey('со сбросом', 'thk_contract_reset_01');
    const resetAt = iso(3 * DAY);

    const { status } = await report({
      account_id: id,
      outcome: 'exhausted',
      reset_at: resetAt,
    });
    expect(status).toBe(200);

    const row = await rowOf(id);
    expect(new Date(row.allowanceResetAt!).toISOString()).toBe(resetAt);
  });

  it('catalog: отдаёт только хэши ключей, открытых ключей в ответе нет', async () => {
    await makeKey('в каталоге', 'thk_contract_catalog_01');

    const res = await catalogRoute(machineRequest('/api/tokenharbor/keys/catalog'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { accounts: Array<Record<string, unknown>> };
    expect(body.accounts.length).toBe(1);
    expect(body.accounts[0]!.key_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(body)).not.toContain('thk_contract_catalog_01');
  });
});
