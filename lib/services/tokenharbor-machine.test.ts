import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import type { SessionUser } from '@/lib/auth/rbac';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import {
  secretsAudit,
  secretsProject,
  secretsToken,
  tokenHarborAccount,
  tokenHarborActivation,
} from '@/lib/db/schema';
import { hashToken } from '@/lib/secrets/token';
import {
  copyTokenHarborKey,
  createTokenHarborAccount,
  issueTokenHarborKeyForConsumer,
  issueTokenHarborKeyForOwner,
  listTokenHarborAccounts,
  listTokenHarborKeyCatalogForOwner,
  releaseTokenHarborAccount,
  reportTokenHarborKeyForOwner,
  reportTokenHarborKeyForConsumer,
} from './tokenharbor';

const refs = vi.hoisted(() => ({ current: undefined as TestDb | undefined }));
vi.mock('@/lib/db/client', () => ({
  get db() {
    return refs.current;
  },
}));

process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 7).toString('base64');

const owner: SessionUser = {
  id: 1,
  username: 'admin',
  email: '',
  firstName: '',
  lastName: '',
  isSuperuser: true,
};

const NOW = new Date('2026-12-23T10:00:00.000Z');
const ROOM_TOKEN = 'skm_tokenharbor_test_room_0123456789abcdef';
const COD = 7 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000;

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

async function makeRoom(slug: string, token: string): Promise<number> {
  const [room] = await refs.current!
    .insert(secretsProject)
    .values({ userId: owner.id, name: slug, slug })
    .returning({ id: secretsProject.id });
  await refs.current!.insert(secretsToken).values({
    projectId: room!.id,
    name: 'rw',
    tokenPrefix: token.slice(0, 12),
    tokenHash: hashToken(token),
    canWrite: true,
  });
  return room!.id;
}

describe('TokenHarbor: машинная выдача ключей', () => {
  it('выбирает только свободный аккаунт и закрывает его на 7 суток + 1 час', async () => {
    const busyId = await makeKey('занятый', 'thk_live_machine_busy');
    const freeId = await makeKey('свободный', 'thk_live_machine_free');
    await copyTokenHarborKey(owner, busyId, NOW);

    const offer = await issueTokenHarborKeyForOwner(owner, {
      consumer: 'MiniGen-DSH',
      now: new Date(NOW.getTime() + 60_000),
    });
    expect('error' in offer).toBe(false);
    if ('error' in offer) return;
    expect(offer.key).toBe('thk_live_machine_free');
    expect(offer.account?.id).toBe(freeId);
    expect(offer.lease?.consumer).toBe('MiniGen-DSH');
    expect(offer.lease?.leased_until).toBe(new Date(NOW.getTime() + 60_000 + COD).toISOString());

    const rows = await listTokenHarborAccounts(owner, new Date(NOW.getTime() + 120_000));
    expect(new Date(rows.find((row) => row.id === busyId)!.availableAt!).getTime()).toBe(
      NOW.getTime() + COD,
    );
    expect(new Date(rows.find((row) => row.id === freeId)!.availableAt!).getTime()).toBe(
      NOW.getTime() + 60_000 + COD,
    );
  });

  it('повторный запрос с current_account_id возвращает тот же ключ и не тратит второй', async () => {
    const firstId = await makeKey('первый', 'thk_live_machine_first');
    const secondId = await makeKey('второй', 'thk_live_machine_second');

    const first = await issueTokenHarborKeyForOwner(owner, {
      consumer: 'MiniGen-DSH',
      now: NOW,
    });
    if ('error' in first) throw new Error(first.error.error);
    // Второй аккаунт тоже свободен, но сторож уже держит первый.
    const again = await issueTokenHarborKeyForOwner(owner, {
      consumer: 'MiniGen-DSH',
      currentAccountId: first.account?.id,
      now: new Date(NOW.getTime() + 6 * 60 * 60 * 1000),
    });
    if ('error' in again) throw new Error(again.error.error);
    expect(again.key).toBe(first.key);
    expect(again.account?.id).toBe(first.account?.id);

    const rows = await listTokenHarborAccounts(owner, NOW);
    const used = rows.filter((row) => row.availableAt !== null).map((row) => row.id);
    expect(used).toHaveLength(1);
    expect(used[0]).toBe(first.account?.id);
    expect(rows.find((row) => row.id === secondId)?.availableAt).toBeNull();
    expect(firstId).not.toBe(secondId);
  });

  it('все заняты → all_busy; пул пуст → no_accounts', async () => {
    const empty = await issueTokenHarborKeyForOwner(owner, { consumer: 'MiniGen-DSH', now: NOW });
    if ('error' in empty) throw new Error(empty.error.error);
    expect(empty.key).toBeNull();
    expect(empty.reason).toBe('no_accounts');

    const id = await makeKey('единственный', 'thk_live_machine_only');
    await copyTokenHarborKey(owner, id, NOW);
    const busy = await issueTokenHarborKeyForOwner(owner, {
      consumer: 'MiniGen-DSH',
      now: new Date(NOW.getTime() + 1000),
    });
    if ('error' in busy) throw new Error(busy.error.error);
    expect(busy.key).toBeNull();
    expect(busy.reason).toBe('all_busy');
  });

  it('доклад exhausted держит ключ занятым, released освобождает, invalid не отдаёт сразу', async () => {
    const id = await makeKey('доклад', 'thk_live_machine_report');
    await issueTokenHarborKeyForOwner(owner, { consumer: 'MiniGen-DSH', now: NOW });

    const afterReset = new Date(NOW.getTime() + COD + 1000);
    const exhausted = await reportTokenHarborKeyForOwner(owner, {
      accountId: id,
      outcome: 'exhausted',
      consumer: 'MiniGen-DSH',
      now: afterReset,
    });
    expect('error' in exhausted).toBe(false);
    if ('error' in exhausted) return;
    expect(exhausted.state).toBe('busy');
    expect(new Date(exhausted.reset_at!).getTime()).toBe(afterReset.getTime() + COD);

    const released = await reportTokenHarborKeyForOwner(owner, {
      accountId: id,
      outcome: 'released',
      consumer: 'MiniGen-DSH',
      now: afterReset,
    });
    if ('error' in released) throw new Error(released.error.error);
    expect(released.state).toBe('active');
    expect(released.reset_at).toBeNull();

    const invalid = await reportTokenHarborKeyForOwner(owner, {
      accountId: id,
      outcome: 'invalid',
      consumer: 'MiniGen-DSH',
      now: afterReset,
    });
    if ('error' in invalid) throw new Error(invalid.error.error);
    expect(invalid.state).toBe('busy');
  });

  it('машинный токен комнаты выдаёт ключ и пишет аудит', async () => {
    const roomId = await makeRoom('tokenharbor-room', ROOM_TOKEN);
    const id = await makeKey('комнатный', 'thk_live_machine_room');

    const result = await issueTokenHarborKeyForConsumer(ROOM_TOKEN, '127.0.0.1', {
      project: 'MiniGen-DSH',
      now: NOW,
    });
    if ('error' in result) throw new Error(result.error.error);
    expect(result.key).toBe('thk_live_machine_room');
    expect(result.account?.id).toBe(id);

    const audits = await refs.current!
      .select({ action: secretsAudit.action })
      .from(secretsAudit)
      .where(eq(secretsAudit.projectId, roomId));
    expect(audits.some((row) => row.action === 'tokenharbor_key_issued')).toBe(true);

    const reported = await reportTokenHarborKeyForConsumer(ROOM_TOKEN, '127.0.0.1', {
      accountId: id,
      outcome: 'released',
      project: 'MiniGen-DSH',
      now: new Date(NOW.getTime() + 1000),
    });
    if ('error' in reported) throw new Error(reported.error.error);
    expect(reported.state).toBe('active');

    const denied = await issueTokenHarborKeyForConsumer('skm_bad_token', '127.0.0.1', {});
    expect('error' in denied).toBe(true);
    if (!('error' in denied)) return;
    expect(denied.error.status).toBe(401);
  });

  it('current_account_id после освобождения возвращает тот же ключ и не сбрасывает окно', async () => {
    const id = await makeKey('текущий', 'thk_live_machine_current');
    const first = await issueTokenHarborKeyForOwner(owner, {
      consumer: 'MiniGen-DSH',
      now: NOW,
    });
    if ('error' in first) throw new Error(first.error.error);
    const windowEnd = first.account?.window_ends_at;
    expect(windowEnd).toBe(new Date(NOW.getTime() + COD).toISOString());

    await releaseTokenHarborAccount(owner, id, new Date(NOW.getTime() + 1000));
    const again = await issueTokenHarborKeyForOwner(owner, {
      consumer: 'MiniGen-DSH',
      currentAccountId: id,
      now: new Date(NOW.getTime() + 2000),
    });
    if ('error' in again) throw new Error(again.error.error);
    expect(again.key).toBe(first.key);
    expect(again.account?.id).toBe(id);
    expect(again.account?.window_ends_at).toBe(windowEnd);
    expect(again.lease?.leased_until).toBe(windowEnd);

    const activations = await refs.current!
      .select({ project: tokenHarborActivation.project })
      .from(tokenHarborActivation)
      .where(eq(tokenHarborActivation.accountId, id));
    expect(activations.map((row) => row.project)).toEqual(['MiniGen-DSH']);
  });

  it('исчерпанный аккаунт не выдаётся до reset_at, а после — снова', async () => {
    const id = await makeKey('исчерпанный', 'thk_live_machine_exhausted');
    const resetAt = new Date(NOW.getTime() + COD + 60_000);
    await refs.current!
      .update(tokenHarborAccount)
      .set({
        usedAt: NOW.toISOString(),
        windowStartedAt: NOW.toISOString(),
        windowEndsAt: new Date(NOW.getTime() + COD).toISOString(),
        allowanceUsedPct: 100,
        allowanceExhausted: true,
        allowanceResetAt: resetAt.toISOString(),
        availableAt: null,
      })
      .where(eq(tokenHarborAccount.id, id));

    const blocked = await issueTokenHarborKeyForOwner(owner, {
      consumer: 'MiniGen-DSH',
      now: new Date(NOW.getTime() + COD + 1000),
    });
    if ('error' in blocked) throw new Error(blocked.error.error);
    expect(blocked.key).toBeNull();
    expect(blocked.reason).toBe('all_busy');

    const afterReset = await issueTokenHarborKeyForOwner(owner, {
      consumer: 'MiniGen-DSH',
      now: new Date(resetAt.getTime() + 1000),
    });
    if ('error' in afterReset) throw new Error(afterReset.error.error);
    expect(afterReset.key).toBe('thk_live_machine_exhausted');
    expect(afterReset.account?.id).toBe(id);
    expect(afterReset.account?.window_ends_at).toBe(
      new Date(resetAt.getTime() + 1000 + COD).toISOString(),
    );
  });

  it('доклад по ключу находит аккаунт, rate_limited отпускает и остывает 2 часа', async () => {
    const id = await makeKey('по ключу', 'thk_live_machine_by_key');
    await issueTokenHarborKeyForOwner(owner, { consumer: 'MiniGen-DSH', now: NOW });

    const unknown = await reportTokenHarborKeyForOwner(owner, {
      key: 'thk_live_machine_unknown',
      outcome: 'released',
      consumer: 'MiniGen-DSH',
      now: new Date(NOW.getTime() + 1000),
    });
    expect('error' in unknown).toBe(true);
    if (!('error' in unknown)) return;
    expect(unknown.error.status).toBe(404);

    const reported = await reportTokenHarborKeyForOwner(owner, {
      key: 'thk_live_machine_by_key',
      outcome: 'rate_limited',
      consumer: 'MiniGen-DSH',
      now: new Date(NOW.getTime() + 1000),
    });
    if ('error' in reported) throw new Error(reported.error.error);
    expect(reported.account_id).toBe(id);
    expect(reported.state).toBe('active');

    const hot = await issueTokenHarborKeyForOwner(owner, {
      consumer: 'MiniGen-DSH',
      minIdleMs: 2 * 60 * 60 * 1000,
      now: new Date(NOW.getTime() + 2 * 60 * 1000),
    });
    if ('error' in hot) throw new Error(hot.error.error);
    expect(hot.key).toBeNull();

    const cold = await issueTokenHarborKeyForOwner(owner, {
      consumer: 'MiniGen-DSH',
      minIdleMs: 2 * 60 * 60 * 1000,
      now: new Date(NOW.getTime() + 2 * 60 * 60 * 1000 + 5000),
    });
    if ('error' in cold) throw new Error(cold.error.error);
    expect(cold.key).toBe('thk_live_machine_by_key');
  });

  it('каталог отдаёт аккаунты с остатком и хэшем ключа, без открытых ключей', async () => {
    const first = await makeKey('каталог-1', 'thk_catalog_first');
    await makeKey('каталог-2', 'thk_catalog_second');
    await issueTokenHarborKeyForOwner(owner, { consumer: 'MiniGen-DSH', now: NOW });

    const entries = await listTokenHarborKeyCatalogForOwner(owner, NOW);
    expect(entries).toHaveLength(2);
    const firstEntry = entries.find((entry) => entry.id === first)!;
    expect(firstEntry.key_hash).toBe(
      createHash('sha256').update('thk_catalog_first').digest('hex'),
    );
    expect(firstEntry.exhausted).toBe(false);
    expect(entries.some((entry) => 'key' in entry)).toBe(false);
  });

  it('exclude_account_ids не даёт выдать аккаунт, занятый другим провайдером', async () => {
    const first = await makeKey('первый', 'thk_exclude_first');
    const second = await makeKey('второй', 'thk_exclude_second');
    const offer = await issueTokenHarborKeyForOwner(owner, {
      consumer: 'MiniGen-DSH',
      excludeAccountIds: [first],
      now: NOW,
    });
    if ('error' in offer) throw new Error(offer.error.error);
    expect(offer.account?.id).toBe(second);
  });

  it('сначала докармливает аккаунт с идущим окном, потом берёт свободный', async () => {
    const activeId = await makeKey('в окне', 'thk_live_machine_active');
    const freeId = await makeKey('свободный', 'thk_live_machine_free_2');
    await copyTokenHarborKey(owner, activeId, NOW, 'сарафан');
    await releaseTokenHarborAccount(owner, activeId, new Date(NOW.getTime() + 1000));

    const offer = await issueTokenHarborKeyForOwner(owner, {
      consumer: 'MiniGen-DSH',
      now: new Date(NOW.getTime() + 2000),
    });
    if ('error' in offer) throw new Error(offer.error.error);
    expect(offer.account?.id).toBe(activeId);
    expect(offer.key).toBe('thk_live_machine_active');

    const rows = await listTokenHarborAccounts(owner, NOW);
    expect(rows.find((row) => row.id === freeId)?.availableAt).toBeNull();
  });
});
