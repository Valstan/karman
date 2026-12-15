import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import {
  accountsAccount,
  accountsDailyBonus,
  accountsProject,
  accountToken,
} from '@/lib/db/schema';
import { encryptSecret } from '@/lib/secrets/crypto';
import { accountTokenAad } from '@/lib/services/account-tokens';
import { releaseUnspentAccount } from '@/lib/services/minimax-release';

/**
 * Освобождение аккаунта, чья сессия сорвалась (живой случай 11.12.2026).
 *
 * ## Что было сломано
 *
 * КАРМАН помечает аккаунт занятым при ВЫДАЧЕ (`accounts_account.used_at`), и снимать
 * эту метку было некому: ни один код в проекте `used_at` не обнулял — снимался он
 * только суточным окном, то есть через 24 часа. Аккаунт, который отдали и сразу
 * бросили (вендор лежал HTTP 500, сессия рвалась), числился занятым сутки.
 *
 * Итог на бою: 180 аккаунтов из 181 — «заняты», `spent_at` — ноль у всех (очки никто
 * не потратил), и взять было нечего.
 *
 * ## Что проверяем
 *
 * - очки ЦЕЛЫ (остаток ≥ номинала клетки) ⇒ сессия сорвалась ⇒ аккаунт возвращается
 *   в оборот, а отметка «отдано» снимается (клетку можно отдать снова);
 * - остаток 0 ⇒ аккаунт реально исчерпан ⇒ метка занятости снимается, а расход
 *   записывается: аккаунт «пустой», а не «занятый» (иначе пул остаётся занятым);
 * - остаток НЕИЗВЕСТЕН (вендор не ответил) ⇒ «не знаем» ⇒ ничего не трогаем;
 * - выдан недавно ⇒ рано освобождать (защита от гонки с живой сессией).
 */

const refs = vi.hoisted(() => ({ current: undefined as TestDb | undefined }));
vi.mock('@/lib/db/client', () => ({
  get db() {
    return refs.current;
  },
}));

// Панель остатка — единственный судья «очки целы или потрачены».
const balance = vi.hoisted(() => ({ readBalance: vi.fn() }));
vi.mock('@/lib/minimax/balance', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/minimax/balance')>();
  return { ...actual, readBalance: balance.readBalance };
});

let pg: PGlite | undefined;

const OWNER_ID = 1;
const NOW = new Date('2026-12-11T12:00:00Z'); // 15:00 МСК
const TODAY = '2026-12-11';
const ISSUED_AT = new Date('2026-12-11T09:00:00Z'); // три часа назад — пауза прошла

/** Аккаунт с парой токенов: отдан, но не отменён. */
async function makeBusyAccount(title: string, email: string) {
  const [row] = await refs.current!
    .insert(accountsAccount)
    .values({
      userId: OWNER_ID,
      title,
      email,
      passwordCt: '',
      passwordIv: '',
      passwordTag: '',
      usedOn: TODAY,
      usedAt: ISSUED_AT.toISOString(),
    })
    .returning({ id: accountsAccount.id });
  const enc = encryptSecret(
    JSON.stringify({ access: `ACCESS-${row!.id}`, refresh: `REFRESH-${row!.id}` }),
    accountTokenAad(row!.id),
  );
  await refs.current!.insert(accountToken).values({
    userId: OWNER_ID,
    accountId: row!.id,
    ciphertext: enc.ciphertext,
    iv: enc.iv,
    authTag: enc.authTag,
    expiresAt: new Date(NOW.getTime() + 43_200_000).toISOString(),
  });
  return row!.id;
}

/** Строка леджера: клетку забрали мы, очки отдали комнате. */
async function makeCellRow(
  accountId: number,
  over: { points?: number; handed?: boolean; projectId?: number | null } = {},
) {
  const [project] = await refs.current!
    .insert(accountsProject)
    .values({ userId: OWNER_ID, name: 'SARAFAN' })
    .returning({ id: accountsProject.id });
  const [row] = await refs.current!
    .insert(accountsDailyBonus)
    .values({
      userId: OWNER_ID,
      accountId,
      usedOn: TODAY,
      dayNo: 2,
      points: over.points ?? 400,
      remaining: over.points ?? 400,
      status: 3,
      claimResult: 1,
      claimId: 'claim-1',
      expireAt: new Date(NOW.getTime() + 30 * 86_400_000).toISOString(),
      claimedAt: ISSUED_AT.toISOString(),
      checkedAt: ISSUED_AT.toISOString(),
      handedAt: over.handed === false ? null : ISSUED_AT.toISOString(),
      handedToProjectId:
        over.handed === false ? null : (over.projectId ?? project!.id),
      handedPoints: over.handed === false ? null : (over.points ?? 400),
    })
    .returning({ id: accountsDailyBonus.id });
  return row!.id;
}

/** Ответ панели остатка. */
function balanceAnswer(remaining: number | null) {
  if (remaining === null) {
    return { ok: false as const, error: 'network_error' as const, message: 'сеть не дошла' };
  }
  return {
    ok: true as const,
    balance: {
      state: (remaining > 0 ? 'has' : 'empty') as 'has' | 'empty',
      remaining,
      grants: 3,
      expires_at_ms: NOW.getTime() + 30 * 86_400_000,
      total_granted: 1200,
      total_consumed: 1200 - remaining,
    },
  };
}

beforeEach(async () => {
  process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 7).toString('base64');
  const t = await createTestDb();
  pg = t.pg;
  refs.current = t.db;
  balance.readBalance.mockReset();
});

afterEach(async () => {
  refs.current = undefined;
  await pg?.close();
  pg = undefined;
});

describe('освобождение аккаунта с сорванной сессией', () => {
  it('очки целы — аккаунт возвращается в оборот, отметка «отдано» снимается', async () => {
    const accountId = await makeBusyAccount('Сорванный', 'broken@example.test');
    const cellId = await makeCellRow(accountId);
    balance.readBalance.mockResolvedValue(balanceAnswer(400));

    const outcome = await releaseUnspentAccount(accountId, { now: NOW });

    expect(outcome.released).toBe(true);
    expect(outcome.remaining).toBe(400);
    const [account] = await refs.current!
      .select({ releasedAt: accountsAccount.releasedAt })
      .from(accountsAccount)
      .where(eq(accountsAccount.id, accountId));
    expect(account!.releasedAt).not.toBeNull();
    const [cell] = await refs.current!
      .select({
        handedAt: accountsDailyBonus.handedAt,
        handedToProjectId: accountsDailyBonus.handedToProjectId,
        spentAt: accountsDailyBonus.spentAt,
      })
      .from(accountsDailyBonus)
      .where(eq(accountsDailyBonus.id, cellId));
    // Очки целы ⇒ клетку можно отдать снова.
    expect(cell!.handedAt).toBeNull();
    expect(cell!.handedToProjectId).toBeNull();
    // Очки не тронуты ⇒ расхода нет.
    expect(cell!.spentAt).toBeNull();
  });

  it('остаток 0 — аккаунт реально исчерпан: освобождаем и записываем расход', async () => {
    const accountId = await makeBusyAccount('Исчерпанный', 'empty@example.test');
    const cellId = await makeCellRow(accountId);
    balance.readBalance.mockResolvedValue(balanceAnswer(0));

    const outcome = await releaseUnspentAccount(accountId, { now: NOW });

    expect(outcome.released).toBe(true);
    expect(outcome.remaining).toBe(0);
    const [account] = await refs.current!
      .select({ releasedAt: accountsAccount.releasedAt })
      .from(accountsAccount)
      .where(eq(accountsAccount.id, accountId));
    expect(account!.releasedAt).not.toBeNull();
    const [cell] = await refs.current!
      .select({ spentAt: accountsDailyBonus.spentAt })
      .from(accountsDailyBonus)
      .where(eq(accountsDailyBonus.id, cellId));
    expect(cell!.spentAt).not.toBeNull();
  });

  it('остаток неизвестен — «не знаем»: ничего не трогаем', async () => {
    const accountId = await makeBusyAccount('Непонятный', 'unknown@example.test');
    const cellId = await makeCellRow(accountId);
    balance.readBalance.mockResolvedValue(balanceAnswer(null));

    const outcome = await releaseUnspentAccount(accountId, { now: NOW });

    expect(outcome.released).toBe(false);
    expect(outcome.why).toContain('неизвестен');
    const [account] = await refs.current!
      .select({ releasedAt: accountsAccount.releasedAt })
      .from(accountsAccount)
      .where(eq(accountsAccount.id, accountId));
    expect(account!.releasedAt).toBeNull();
    const [cell] = await refs.current!
      .select({ handedAt: accountsDailyBonus.handedAt, spentAt: accountsDailyBonus.spentAt })
      .from(accountsDailyBonus)
      .where(eq(accountsDailyBonus.id, cellId));
    expect(cell!.handedAt).not.toBeNull();
    expect(cell!.spentAt).toBeNull();
  });

  it('выдан недавно — рано освобождать (живая сессия могла не начаться', async () => {
    const accountId = await makeBusyAccount('Свежий', 'fresh@example.test');
    await makeCellRow(accountId);
    balance.readBalance.mockResolvedValue(balanceAnswer(400));

    const outcome = await releaseUnspentAccount(accountId, {
      now: new Date(ISSUED_AT.getTime() + 5 * 60_000),
    });

    expect(outcome.released).toBe(false);
    expect(outcome.why).toContain('рано');
    const [account] = await refs.current!
      .select({ releasedAt: accountsAccount.releasedAt })
      .from(accountsAccount)
      .where(eq(accountsAccount.id, accountId));
    expect(account!.releasedAt).toBeNull();
  });
});
