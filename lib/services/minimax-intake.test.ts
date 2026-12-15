import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { and, eq } from 'drizzle-orm';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import { accountsAccount, accountToken, authUser, secretsProject, secretsToken } from '@/lib/db/schema';
import { hashToken } from '@/lib/secrets/token';
import { decryptSecret, encryptSecret } from '@/lib/secrets/crypto';
import { accountPasswordAad } from '@/lib/services/accounts';
import { accountTokenAad } from '@/lib/services/account-tokens';
import { intakeAccounts } from '@/lib/services/minimax-intake';
import { minimaxIntakeSchema } from '@/lib/validation/account';

/**
 * Приём аккаунта в пул КАРМАНА (заказ владельца 15.12.2026).
 *
 * Проверяется на настоящей схеме (pglite + наши миграции), без ручек вендора:
 * ручка — это про БД, шифротексты и правила занятости.
 *
 * Что обязано быть верно:
 *
 * - новый аккаунт создаётся, пароль шифруется мастер-ключом, пара токенов
 *   кладётся в `account_token` — с ней аккаунт «годен к выдаче»;
 * - повтор той же карточки НЕ создаёт второй аккаунт и вторую пару (идемпотентно
 *   по почте) — иначе повтор после обрыва связи задвоил бы пул;
 * - чужой учёт (`used_on`, `used_at`) при обновлении не затирается;
 * - аккаунт с пометкой «занят» встаёт ЗАНЯТЫМ, а не свободным;
 * - токен комнаты без права записи → 403, несуществующий → 401;
 * - одна битая запись (новый аккаунт без пароля) не роняет порцию: остальные
 *   принимаются, битая приходит отдельной строкой `failed`.
 */

const refs = vi.hoisted(() => ({ current: undefined as TestDb | undefined }));
vi.mock('@/lib/db/client', () => ({
  get db() {
    return refs.current;
  },
}));

let pg: PGlite | undefined;

// Мастер-ключ vault — тестовый: им шифруются пароль и пара токенов.
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 9).toString('base64');

const OWNER_ID = 1;
const OTHER_OWNER_ID = 29;
const ROOM_TOKEN = 'skm_test_room_token_0123456789abcdef';
const RO_TOKEN = 'skm_test_readonly_token_0123456789ab';
const NOW = new Date('2026-12-15T06:00:00Z');
const PASSWORD = 'Metro@2000';

/** Комната с токеном (rw — с правом записи, ro — только чтение). */
async function makeRoom(slug: string, name: string, token: string, canWrite: boolean) {
  const [room] = await refs.current!
    .insert(secretsProject)
    .values({ userId: OWNER_ID, name, slug })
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

/** Аккаунт в пуле (как после старого импорта): пароль зашифрован. */
async function makeAccount(email: string, usedOn: string | null, usedAt: Date | null) {
  const [row] = await refs.current!
    .insert(accountsAccount)
    .values({
      userId: OWNER_ID,
      title: email.split('@')[0] ?? '',
      email,
      passwordCt: '',
      passwordIv: '',
      passwordTag: '',
      usedOn,
      usedAt: usedAt ? usedAt.toISOString() : null,
    })
    .returning({ id: accountsAccount.id });
  const enc = encryptSecret(PASSWORD, accountPasswordAad(row!.id));
  await refs.current!
    .update(accountsAccount)
    .set({ passwordCt: enc.ciphertext, passwordIv: enc.iv, passwordTag: enc.authTag })
    .where(eq(accountsAccount.id, row!.id));
  return row!.id;
}

/** Пара токенов в базе (как её кладёт ручка приёма). */
async function readTokenPair(accountId: number): Promise<{ access: string; refresh: string } | null> {
  const [row] = await refs.current!
    .select({ ciphertext: accountToken.ciphertext, iv: accountToken.iv, authTag: accountToken.authTag })
    .from(accountToken)
    .where(eq(accountToken.accountId, accountId))
    .limit(1);
  if (!row) return null;
  const plain = decryptSecret(
    { ciphertext: row.ciphertext, iv: row.iv, authTag: row.authTag },
    accountTokenAad(accountId),
  );
  return JSON.parse(plain) as { access: string; refresh: string };
}

beforeEach(async () => {
  const t = await createTestDb();
  pg = t.pg;
  refs.current = t.db;
});

afterEach(async () => {
  await pg?.close();
  refs.current = undefined;
});

describe('приём аккаунта в пул КАРМАНА', () => {
  it('новый аккаунт: создан, пароль зашифрован, пара токенов легла', async () => {
    await makeRoom('pool-feed', 'Подача пула', ROOM_TOKEN, true);

    const result = await intakeAccounts(
      ROOM_TOKEN,
      '127.0.0.1',
      [
        {
          email: '001@id45d.myjino.ru',
          password: PASSWORD,
          title: '001',
          access_token: 'ACCESS-1',
          refresh_token: 'REFRESH-1',
          expires_at_ms: NOW.getTime() + 43_200_000,
        },
      ],
      NOW,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.created).toBe(1);
    expect(result.outcome.failed).toEqual([]);

    const [account] = await refs.current!
      .select()
      .from(accountsAccount)
      .where(eq(accountsAccount.email, '001@id45d.myjino.ru'))
      .limit(1);
    expect(account).toBeTruthy();
    expect(account!.title).toBe('001');
    expect(account!.passwordCt).not.toBe('');
    expect(account!.passwordCt).not.toContain(PASSWORD);

    const pair = await readTokenPair(account!.id);
    expect(pair).toEqual({ access: 'ACCESS-1', refresh: 'REFRESH-1' });
  });

  it('повтор той же карточки не создаёт второй аккаунт и вторую пару', async () => {
    await makeRoom('pool-feed', 'Подача пула', ROOM_TOKEN, true);
    const item = {
      email: '002@id45d.myjino.ru',
      password: PASSWORD,
      access_token: 'ACCESS-2',
      refresh_token: 'REFRESH-2',
    };

    const first = await intakeAccounts(ROOM_TOKEN, '127.0.0.1', [item], NOW);
    const second = await intakeAccounts(ROOM_TOKEN, '127.0.0.1', [item], NOW);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.outcome.created).toBe(1);
    expect(second.outcome.updated).toBe(1);

    const rows = await refs.current!.select().from(accountsAccount);
    expect(rows).toHaveLength(1);
    const pairs = await refs.current!.select().from(accountToken);
    expect(pairs).toHaveLength(1);
  });

  it('чужой учёт при обновлении не затирается', async () => {
    await makeRoom('pool-feed', 'Подача пула', ROOM_TOKEN, true);
    const id = await makeAccount('003@id45d.myjino.ru', '2026-12-14', new Date('2026-12-14T10:00:00Z'));

    const result = await intakeAccounts(
      ROOM_TOKEN,
      '127.0.0.1',
      [{ email: '003@id45d.myjino.ru', access_token: 'ACCESS-3', refresh_token: 'REFRESH-3' }],
      NOW,
    );
    expect(result.ok).toBe(true);

    const [account] = await refs.current!
      .select()
      .from(accountsAccount)
      .where(eq(accountsAccount.id, id))
      .limit(1);
    expect(account!.usedOn).toBe('2026-12-14');
    expect(new Date(account!.usedAt!).toISOString()).toBe(
      new Date('2026-12-14T10:00:00Z').toISOString(),
    );
  });

  it('аккаунт с пометкой «занят» встаёт занятым, а не свободным', async () => {
    await makeRoom('pool-feed', 'Подача пула', ROOM_TOKEN, true);

    const result = await intakeAccounts(
      ROOM_TOKEN,
      '127.0.0.1',
      [
        {
          email: '004@id45d.myjino.ru',
          password: PASSWORD,
          access_token: 'ACCESS-4',
          refresh_token: 'REFRESH-4',
          busy: true,
        },
      ],
      NOW,
    );
    expect(result.ok).toBe(true);

    const [account] = await refs.current!
      .select()
      .from(accountsAccount)
      .where(eq(accountsAccount.email, '004@id45d.myjino.ru'))
      .limit(1);
    expect(account!.usedAt).not.toBeNull();
    expect(account!.usedOn).toBe('2026-12-15');
  });

  it('токен комнаты без права записи → 403, несуществующий → 401', async () => {
    await makeRoom('pool-ro', 'Комната чтения', RO_TOKEN, false);

    const denied = await intakeAccounts(RO_TOKEN, '127.0.0.1', [], NOW);
    expect(denied.ok).toBe(false);
    if (denied.ok) return;
    expect(denied.error.status).toBe(403);

    const unknown = await intakeAccounts('skm_unknown_token_0123456789abcdef', '127.0.0.1', [], NOW);
    expect(unknown.ok).toBe(false);
    if (unknown.ok) return;
    expect(unknown.error.status).toBe(401);
  });

  it('одна битая запись не роняет порцию: остальные приняты', async () => {
    await makeRoom('pool-feed', 'Подача пула', ROOM_TOKEN, true);

    const result = await intakeAccounts(
      ROOM_TOKEN,
      '127.0.0.1',
      [
        { email: '005@id45d.myjino.ru', access_token: 'ACCESS-5' },
        {
          email: '006@id45d.myjino.ru',
          password: PASSWORD,
          access_token: 'ACCESS-6',
        },
      ],
      NOW,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.created).toBe(1);
    expect(result.outcome.failed).toHaveLength(1);
    expect(result.outcome.failed[0]!.email).toBe('005@id45d.myjino.ru');
    expect(result.outcome.failed[0]!.reason).toContain('пароль');
  });

  it('тело: пустой список и больше 50 аккаунтов — не проходят проверку', () => {
    expect(minimaxIntakeSchema.safeParse({ accounts: [] }).success).toBe(false);
    const many = {
      accounts: Array.from({ length: 51 }, (_, i) => ({
        email: `x${i}@id45d.myjino.ru`,
        password: PASSWORD,
      })),
    };
    expect(minimaxIntakeSchema.safeParse(many).success).toBe(false);
    const ok = { accounts: many.accounts.slice(0, 50) };
    expect(minimaxIntakeSchema.safeParse(ok).success).toBe(true);
  });

  it('приём в чужой пул невозможен: аккаунт принадлежит владельцу комнаты', async () => {
    // Комната другого владельца — её аккаунты лежат в другом пуле.
    await refs.current!
      .insert(authUser)
      .values({
        id: OTHER_OWNER_ID,
        password: 'x',
        isSuperuser: false,
        username: 'other-owner',
        firstName: 'Другой',
        isStaff: false,
        isActive: true,
      });
    const [other] = await refs.current!
      .insert(secretsProject)
      .values({ userId: OTHER_OWNER_ID, name: 'Чужая комната', slug: 'other-room' })
      .returning({ id: secretsProject.id });
    await refs.current!.insert(secretsToken).values({
      projectId: other!.id,
      name: 'rw',
      tokenPrefix: ROOM_TOKEN.slice(0, 12),
      tokenHash: hashToken(ROOM_TOKEN),
      canWrite: true,
    });

    const result = await intakeAccounts(
      ROOM_TOKEN,
      '127.0.0.1',
      [{ email: '007@id45d.myjino.ru', password: PASSWORD }],
      NOW,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const rows = await refs.current!
      .select()
      .from(accountsAccount)
      .where(and(eq(accountsAccount.email, '007@id45d.myjino.ru')));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.userId).toBe(OTHER_OWNER_ID);
  });
});
