import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { eq, sql } from 'drizzle-orm';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import { authOidcIdentity, authUser } from '@/lib/db/schema';
import { resolveOidcLogin } from '@/lib/services/oidc-login';

/**
 * Гейт правила «почта → одна живая учётка» (промт КАРМАНА #557).
 *
 * ## Что было сломано
 *
 * `resolveOidcLogin` отбирал учётки по почте **без фильтра «живая»**, а лимит
 * `LIMIT 2` стоял на нефильтрованной выборке. То есть лимит резал список ДО
 * того, как из него выбирали живых, а это и есть тот случай, ради которого
 * правило и было написано:
 *
 * - при двух живых учётках с одной почтой и одной отключённой лимит мог
 *   отрезать одну живую — и личность привязывалась к одной из двух, вместо
 *   честного отказа «почта неоднозначна»;
 * - при одной живой и двух отключённых лимит мог отрезать обе отключённые —
 *   и живая учётка, которой человек и хотел войти, получала отказ.
 *
 * ## Что теперь
 *
 * Отбор живых — В ЗАПРОСЕ, лимит — по живым. Правило читается целиком:
 * «привязка по подтверждённой почте тогда и только тогда, когда живая учётка
 * с такой почтой ровно одна».
 */

const refs = vi.hoisted(() => ({ current: undefined as TestDb | undefined }));
vi.mock('@/lib/db/client', () => ({
  get db() {
    return refs.current;
  },
}));

let pg: PGlite | undefined;

const ISSUER = 'https://id.example.test';
const EMAIL = 'person@example.test';
const SUBJECT = 'sub-1';

/** Учётка с почтой; активность задаётся явно. */
async function makeUser(username: string, isActive: boolean, email = EMAIL): Promise<number> {
  const [row] = await refs.current!
    .insert(authUser)
    .values({
      username,
      email,
      password: 'x',
      isActive,
      isSuperuser: false,
      isStaff: false,
    })
    .returning({ id: authUser.id });
  return row!.id;
}

/** Уже заведённая (или отозванная) личность ЕСА. */
async function makeIdentity(userId: number, revokedAt: string | null): Promise<void> {
  await refs.current!.insert(authOidcIdentity).values({
    issuer: ISSUER,
    subject: SUBJECT,
    userId,
    email: EMAIL,
    origin: 'linked_by_email',
    revokedAt,
  });
}

const CLAIMS = {
  subject: SUBJECT,
  email: EMAIL,
  emailVerified: true,
  name: 'Человек',
};

beforeEach(async () => {
  const t = await createTestDb();
  pg = t.pg;
  refs.current = t.db;
});

afterEach(async () => {
  await pg?.close();
  refs.current = undefined;
});

describe('почта → живая учётка: правило применяется целиком', () => {
  it('ровно одна живая учётка — привязка', async () => {
    const userId = await makeUser('one', true);
    const result = await resolveOidcLogin(ISSUER, CLAIMS);
    expect(result).toEqual({
      ok: true,
      login: { userId, username: 'one', outcome: 'linked_by_email' },
    });
    const rows = await refs.current!.select().from(authOidcIdentity);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.userId).toBe(userId);
  });

  it('две живые учётки с одной почтой — честный отказ, а не выбор одной', async () => {
    await makeUser('first', true);
    await makeUser('second', true);
    const result = await resolveOidcLogin(ISSUER, CLAIMS);
    expect(result).toEqual({ ok: false, reason: 'ambiguous_email' });
    const rows = await refs.current!.select().from(authOidcIdentity);
    expect(rows).toHaveLength(0);
  });

  it('живая и отключённая — привязка к живой', async () => {
    await makeUser('dead', false);
    const userId = await makeUser('alive', true);
    const result = await resolveOidcLogin(ISSUER, CLAIMS);
    expect(result).toEqual({
      ok: true,
      login: { userId, username: 'alive', outcome: 'linked_by_email' },
    });
  });

  it('две отключённые и одна живая — живая не отвергается', async () => {
    // Порядок вставки — как в бою: отключённые заведены раньше. Старая схема
    // резала выборку ЛИМИТОМ ДО фильтра «живая», и эти две отключённые
    // занимали оба места — живая учётка получала отказ.
    await makeUser('dead-1', false);
    await makeUser('dead-2', false);
    const userId = await makeUser('alive', true);
    const result = await resolveOidcLogin(ISSUER, CLAIMS);
    expect(result).toEqual({
      ok: true,
      login: { userId, username: 'alive', outcome: 'linked_by_email' },
    });
  });

  it('две живые и одна отключённая — отказ, а не выбор одной из живых', async () => {
    // Тот же класс с другой стороны: лимит отрезал отключённую, и «живых»
    // оставалось две — одна из них выбиралась, вместо честного отказа.
    await makeUser('dead', false);
    await makeUser('alive-1', true);
    await makeUser('alive-2', true);
    const result = await resolveOidcLogin(ISSUER, CLAIMS);
    expect(result).toEqual({ ok: false, reason: 'ambiguous_email' });
    const rows = await refs.current!.select().from(authOidcIdentity);
    expect(rows).toHaveLength(0);
  });

  it('только отключённые — учётки нет', async () => {
    await makeUser('dead', false);
    const result = await resolveOidcLogin(ISSUER, CLAIMS);
    expect(result).toEqual({ ok: false, reason: 'not_invited' });
  });

  it('почта не подтверждена — учётки нет', async () => {
    await makeUser('one', true);
    const result = await resolveOidcLogin(ISSUER, { ...CLAIMS, emailVerified: false });
    expect(result).toEqual({ ok: false, reason: 'not_invited' });
  });
});

describe('уже заведённая личность', () => {
  it('живая связь — вход по ней', async () => {
    const userId = await makeUser('one', true);
    await makeIdentity(userId, null);
    const result = await resolveOidcLogin(ISSUER, CLAIMS);
    expect(result).toEqual({
      ok: true,
      login: { userId, username: 'one', outcome: 'existing_identity' },
    });
  });

  it('отозванная связь — вход по почте не возобновляет её', async () => {
    const userId = await makeUser('one', true);
    await makeIdentity(userId, '2026-01-01T00:00:00.000Z');
    const result = await resolveOidcLogin(ISSUER, CLAIMS);
    expect(result).toEqual({ ok: false, reason: 'unlinked' });
    const rows = await refs.current!.select().from(authOidcIdentity);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.revokedAt).not.toBeNull();
  });

  it('отключённый пользователь не пускается даже по живой связи', async () => {
    const userId = await makeUser('one', false);
    await makeIdentity(userId, null);
    const result = await resolveOidcLogin(ISSUER, CLAIMS);
    expect(result).toEqual({ ok: false, reason: 'user_inactive' });
  });
});

describe('последний вход помечается', () => {
  it('у живой связи обновляется last_login_at', async () => {
    const userId = await makeUser('one', true);
    await makeIdentity(userId, null);
    await resolveOidcLogin(ISSUER, CLAIMS, '2026-12-02T10:00:00.000Z');
    // Метку времени сверяем В UTC прямо в БД: текст, который отдаёт драйвер,
    // зависит от пояса машины (на CI — UTC, на машине владельца — МСК), а
    // проверять надо МОМЕНТ, а не его местную запись.
    const [row] = await refs.current!
      .select({
        at: sql<string>`to_char(${authOidcIdentity.lastLoginAt} at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS')`,
      })
      .from(authOidcIdentity)
      .where(eq(authOidcIdentity.userId, userId));
    expect(row?.at).toBe('2026-12-02 10:00:00');
  });
});
