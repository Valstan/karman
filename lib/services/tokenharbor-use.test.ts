import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import type { SessionUser } from '@/lib/auth/rbac';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import {
  tokenHarborAccount,
  tokenHarborActivation,
  tokenHarborSetting,
} from '@/lib/db/schema';
import {
  copyTokenHarborKey,
  createTokenHarborAccount,
  getTokenHarborKey,
  getTokenHarborPassword,
  hasTokenHarborPassword,
  isTokenHarborAvailable,
  listTokenHarborAccounts,
  listTokenHarborProjectStats,
  releaseTokenHarborAccount,
  setTokenHarborPassword,
  tokenHarborAvailableAt,
  updateTokenHarborAccount,
} from './tokenharbor';

const refs = vi.hoisted(() => ({ current: undefined as TestDb | undefined }));
vi.mock('@/lib/db/client', () => ({
  get db() {
    return refs.current;
  },
}));

// Фикстура мастер-ключа: crypto читает env при каждом вызове.
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 9).toString('base64');

const owner: SessionUser = {
  id: 1,
  username: 'admin',
  email: '',
  firstName: '',
  lastName: '',
  isSuperuser: true,
};

const NOW = new Date('2026-12-23T10:00:00.000Z');
const WINDOW_END = '2026-12-30T11:00:00.000Z';

let pg: PGlite | undefined;

beforeAll(async () => {
  const t = await createTestDb();
  pg = t.pg;
  refs.current = t.db;
});

beforeEach(async () => {
  await refs.current!.delete(tokenHarborActivation);
  await refs.current!.delete(tokenHarborSetting);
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

describe('TokenHarbor: окно 7 суток + 1 час не сбрасывается повторным копированием', () => {
  it('первое копирование запускает окно, повторное — продолжает его', async () => {
    const id = await makeKey('копирование', 'thk_live_use_key_1');

    expect(await copyTokenHarborKey(owner, id, NOW, 'сарафан')).toEqual({
      ok: true,
      data: {
        apiKey: 'thk_live_use_key_1',
        usedAt: NOW.toISOString(),
        availableAt: WINDOW_END,
        windowStartedAt: NOW.toISOString(),
        windowEndsAt: WINDOW_END,
        project: 'сарафан',
        windowStarted: true,
      },
    });

    const later = new Date('2026-12-23T12:00:00.000Z');
    expect(await copyTokenHarborKey(owner, id, later, 'сарафан')).toEqual({
      ok: true,
      data: {
        apiKey: 'thk_live_use_key_1',
        usedAt: later.toISOString(),
        availableAt: WINDOW_END,
        windowStartedAt: NOW.toISOString(),
        windowEndsAt: WINDOW_END,
        project: 'сарафан',
        windowStarted: false,
      },
    });

    const activations = await refs.current!
      .select({ id: tokenHarborActivation.id })
      .from(tokenHarborActivation)
      .where(eq(tokenHarborActivation.userId, owner.id));
    expect(activations).toHaveLength(1);
  });

  it('смена проекта пишет отдельную активацию и видна в статистике', async () => {
    const id = await makeKey('проекты', 'thk_live_use_key_2');
    await copyTokenHarborKey(owner, id, NOW, 'сарафан');
    await copyTokenHarborKey(owner, id, new Date('2026-12-23T11:00:00.000Z'), 'матрица РМЗ');

    const activations = await refs.current!
      .select({ project: tokenHarborActivation.project })
      .from(tokenHarborActivation)
      .where(eq(tokenHarborActivation.userId, owner.id));
    expect(activations.map((row) => row.project).sort()).toEqual(
      ['матрица РМЗ', 'сарафан'].sort(),
    );

    const stats = await listTokenHarborProjectStats(owner, new Date('2026-12-23T12:00:00.000Z'));
    expect(stats.find((stat) => stat.project === 'матрица РМЗ')).toEqual({
      project: 'матрица РМЗ',
      activations: 1,
      active: 1,
      lastActivatedAt: '2026-12-23T11:00:00.000Z',
    });
    expect(stats.find((stat) => stat.project === 'сарафан')?.activations).toBe(1);
  });

  it('после окончания окна следующее копирование запускает новое', async () => {
    const id = await makeKey('сброс', 'thk_live_use_key_3');
    const first = await copyTokenHarborKey(owner, id, NOW);
    if (!first.ok) throw new Error(first.error);

    const after = new Date(new Date(first.data.windowEndsAt).getTime() + 1000);
    const second = await copyTokenHarborKey(owner, id, after, 'сарафан');
    if (!second.ok) throw new Error(second.error);
    expect(second.data.windowStarted).toBe(true);
    expect(second.data.windowStartedAt).toBe(after.toISOString());
    expect(second.data.windowEndsAt).toBe(tokenHarborAvailableAt(after));
    expect(second.data.windowEndsAt).not.toBe(first.data.windowEndsAt);
  });

  it('исчерпанный лимит не мешает скопировать ключ', async () => {
    const id = await makeKey('исчерпан', 'thk_live_use_key_4');
    await refs.current!
      .update(tokenHarborAccount)
      .set({ allowanceUsedPct: 100, allowanceExhausted: true, allowanceResetAt: WINDOW_END })
      .where(eq(tokenHarborAccount.id, id));

    const copied = await copyTokenHarborKey(owner, id, NOW);
    expect(copied.ok).toBe(true);
    if (!copied.ok) return;
    expect(copied.data.apiKey).toBe('thk_live_use_key_4');
  });

  it('новое окно очищает прошлый остаток, повторное копирование в том же окне его сохраняет', async () => {
    const id = await makeKey('остаток', 'thk_live_use_key_6');
    await refs.current!
      .update(tokenHarborAccount)
      .set({
        allowanceUsedPct: 48,
        allowanceExhausted: false,
        allowanceResetAt: WINDOW_END,
        allowancePlan: 'Free tier',
        allowanceCheckedAt: NOW.toISOString(),
      })
      .where(eq(tokenHarborAccount.id, id));

    const first = await copyTokenHarborKey(owner, id, NOW);
    if (!first.ok) throw new Error(first.error);
    let row = (await listTokenHarborAccounts(owner, NOW)).find((item) => item.id === id);
    expect(row?.allowanceUsedPct).toBeNull();
    expect(row?.allowanceCheckedAt).toBeNull();
    expect(row?.allowancePlan).toBeNull();

    await refs.current!
      .update(tokenHarborAccount)
      .set({
        allowanceUsedPct: 48,
        allowanceExhausted: false,
        allowanceResetAt: WINDOW_END,
        allowancePlan: 'Free tier',
        allowanceCheckedAt: NOW.toISOString(),
      })
      .where(eq(tokenHarborAccount.id, id));
    const repeat = await copyTokenHarborKey(
      owner,
      id,
      new Date(NOW.getTime() + 1000),
      'сарафан',
    );
    if (!repeat.ok) throw new Error(repeat.error);
    expect(repeat.data.windowStarted).toBe(false);
    row = (await listTokenHarborAccounts(owner, NOW)).find((item) => item.id === id);
    expect(row?.allowanceUsedPct).toBe(48);
    expect(row?.allowanceCheckedAt).toBe(NOW.toISOString());
    expect(row?.allowancePlan).toBe('Free tier');
  });
});

describe('TokenHarbor: «Освободить» снимает занятость, но не сбрасывает окно', () => {
  it('после освобождения ключ доступен, а окно идёт с прежнего момента', async () => {
    const id = await makeKey('освобождение', 'thk_live_use_key_5');
    const first = await copyTokenHarborKey(owner, id, NOW);
    if (!first.ok) throw new Error(first.error);

    const releasedAt = new Date('2026-12-23T11:00:00.000Z');
    expect(await releaseTokenHarborAccount(owner, id, releasedAt)).toEqual({
      ok: true,
      data: { releasedAt: releasedAt.toISOString() },
    });

    const accounts = await listTokenHarborAccounts(owner, releasedAt);
    const row = accounts.find((account) => account.id === id);
    expect(row).toBeDefined();
    expect(row?.usedAt ? new Date(row.usedAt).getTime() : NaN).toBe(NOW.getTime());
    expect(row?.availableAt).toBeNull();
    expect(row?.windowEndsAt).toBe(first.data.windowEndsAt);
    expect(isTokenHarborAvailable(row?.availableAt, releasedAt)).toBe(true);

    expect(await getTokenHarborKey(owner, id)).toEqual({
      ok: true,
      data: { apiKey: 'thk_live_use_key_5' },
    });

    const again = await copyTokenHarborKey(
      owner,
      id,
      new Date('2026-12-23T12:00:00.000Z'),
      'сарафан',
    );
    if (!again.ok) throw new Error(again.error);
    expect(again.data.windowStarted).toBe(false);
    expect(again.data.windowEndsAt).toBe(first.data.windowEndsAt);
  });

  it('освободить несуществующий ключ нельзя', async () => {
    expect(await releaseTokenHarborAccount(owner, 999_999, new Date())).toEqual({
      ok: false,
      error: 'Ключ не найден',
    });
  });
});

describe('TokenHarbor: общий пароль аккаунтов', () => {
  it('сохраняет, читает и не хранит открытым текстом', async () => {
    expect(await hasTokenHarborPassword(owner)).toBe(false);
    expect(await getTokenHarborPassword(owner)).toEqual({
      ok: false,
      error: 'Пароль ещё не задан',
    });

    const saved = await setTokenHarborPassword(owner, 'standard-pass', NOW);
    expect(saved).toEqual({ ok: true, data: { updatedAt: NOW.toISOString() } });
    expect(await hasTokenHarborPassword(owner)).toBe(true);
    expect(await getTokenHarborPassword(owner)).toEqual({
      ok: true,
      data: { password: 'standard-pass' },
    });

    const [row] = await refs.current!
      .select()
      .from(tokenHarborSetting)
      .where(eq(tokenHarborSetting.userId, owner.id));
    expect(row?.passwordCiphertext).not.toBe('standard-pass');
  });
});

describe('TokenHarbor: редактирование аккаунта', () => {
  it('переименование перешифровывает ключ под новое имя и сохраняет остаток', async () => {
    const id = await makeKey('старое имя', 'thk_live_edit_key_1');
    await copyTokenHarborKey(owner, id, NOW);
    await refs.current!
      .update(tokenHarborAccount)
      .set({
        allowanceUsedPct: 48,
        allowanceExhausted: false,
        allowanceResetAt: WINDOW_END,
        allowancePlan: 'Free tier',
        allowanceCheckedAt: NOW.toISOString(),
      })
      .where(eq(tokenHarborAccount.id, id));

    expect(await updateTokenHarborAccount(owner, id, { name: 'новое имя' }, NOW)).toEqual({
      ok: true,
      data: { id, name: 'новое имя', keyChanged: false },
    });
    expect(await getTokenHarborKey(owner, id)).toEqual({
      ok: true,
      data: { apiKey: 'thk_live_edit_key_1' },
    });
    const row = (await listTokenHarborAccounts(owner, NOW)).find((item) => item.id === id);
    expect(row?.name).toBe('новое имя');
    expect(row?.allowanceUsedPct).toBe(48);
    expect(row?.allowanceCheckedAt).toBe(NOW.toISOString());
  });

  it('замена ключа сбрасывает отклонение и старый остаток, но не окно и занятость', async () => {
    const id = await makeKey('битый', 'thk_live_edit_key_2');
    await refs.current!
      .update(tokenHarborAccount)
      .set({
        windowStartedAt: NOW.toISOString(),
        windowEndsAt: WINDOW_END,
        availableAt: WINDOW_END,
        allowanceUsedPct: 100,
        allowanceExhausted: true,
        allowanceResetAt: WINDOW_END,
        allowanceCheckedAt: NOW.toISOString(),
        allowanceError: 'Ключ отклонён TokenHarbor (HTTP 401)',
        allowanceErrorAt: NOW.toISOString(),
        allowanceInvalid: true,
      })
      .where(eq(tokenHarborAccount.id, id));

    expect(
      await updateTokenHarborAccount(
        owner,
        id,
        { name: 'битый', apiKey: 'thk_live_edit_key_2_new' },
        NOW,
      ),
    ).toEqual({ ok: true, data: { id, name: 'битый', keyChanged: true } });
    expect(await getTokenHarborKey(owner, id)).toEqual({
      ok: true,
      data: { apiKey: 'thk_live_edit_key_2_new' },
    });
    const row = (await listTokenHarborAccounts(owner, NOW)).find((item) => item.id === id);
    expect(row?.allowanceUsedPct).toBeNull();
    expect(row?.allowanceExhausted).toBeNull();
    expect(row?.allowanceResetAt).toBeNull();
    expect(row?.allowancePlan).toBeNull();
    expect(row?.allowanceCheckedAt).toBeNull();
    expect(row?.allowanceInvalid).toBe(false);
    expect(row?.allowanceError).toBeNull();
    expect(row?.windowEndsAt).toBe(WINDOW_END);
    expect(row?.availableAt).toBe(WINDOW_END);
  });

  it('не даёт переименовать в существующее название и не находит чужой/несуществующий', async () => {
    const first = await makeKey('первый', 'thk_live_edit_key_3');
    await makeKey('второй', 'thk_live_edit_key_4');
    expect(await updateTokenHarborAccount(owner, first, { name: 'второй' }, NOW)).toEqual({
      ok: false,
      error: 'Ключ с таким названием уже есть в базе',
    });
    expect(await updateTokenHarborAccount(owner, 999_999, { name: 'нет' }, NOW)).toEqual({
      ok: false,
      error: 'Ключ не найден',
    });
  });
});

describe('TokenHarbor: порядок списка', () => {
  it('сверху активированные по свежести, затем свободные, исчерпанные внизу', async () => {
    const oldId = await makeKey('старый активный', 'order-old');
    const freshId = await makeKey('свежий активный', 'order-fresh');
    const freeId = await makeKey('свободный', 'order-free');
    const exhaustedId = await makeKey('исчерпанный активный', 'order-exhausted');

    await copyTokenHarborKey(owner, oldId, new Date('2026-12-23T09:00:00.000Z'));
    await copyTokenHarborKey(owner, freshId, new Date('2026-12-23T11:00:00.000Z'));
    await copyTokenHarborKey(owner, exhaustedId, new Date('2026-12-23T10:30:00.000Z'));
    await refs.current!
      .update(tokenHarborAccount)
      .set({
        allowanceUsedPct: 100,
        allowanceExhausted: true,
        allowanceResetAt: WINDOW_END,
      })
      .where(eq(tokenHarborAccount.id, exhaustedId));

    const accounts = await listTokenHarborAccounts(owner, new Date('2026-12-23T12:00:00.000Z'));
    const order = accounts
      .filter((account) => [oldId, freshId, freeId, exhaustedId].includes(account.id))
      .map((account) => account.id);
    expect(order).toEqual([freshId, oldId, freeId, exhaustedId]);
  });
});
