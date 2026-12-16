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
 * - **пароль НЕ обязателен** (поломка вендора 15.12.2026: `1200058` — вендор наш
 *   пароль не принимает; перепроверка 16.12: `1200058` — пять отказов подряд на ИХ ЖЕ
 *   пароле, `1200063` — запрос кода режет антибот НЕСТАБИЛЬНО, `1200056` — новому
 *   аккаунту пароль выставить обязательно): учётные данные нового аккаунта — его пара,
 *   а карточка с полной парой и без пароля принимается (прежде отбрасывалась, и пул
 *   не мог расти);
 * - повтор той же карточки НЕ создаёт второй аккаунт и вторую пару (идемпотентно
 *   по почте) — иначе повтор после обрыва связи задвоил бы пул;
 * - **пара — это access и refresh вместе**: половина пары (в том числе пустая
 *   строка) — брак карточки, а не «пара без токена»: такую карточку отвергаем с
 *   внятной причиной, ничего не пишем в базу, порция не падает;
 * - протухшая пара с refresh НЕ выбрасывается: цепочку оживляем сами при выдаче
 *   (`ensureLiveAccessToken`), поэтому пара лежит, а access протух;
 * - чужой учёт (`used_on`, `used_at`) при обновлении не затирается;
 * - аккаунт с пометкой «занят» встаёт ЗАНЯТЫМ, а не свободным;
 * - токен комнаты без права записи → 403, несуществующий → 401;
 * - одна битая запись (половинчатая пара) не роняет порцию: остальные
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
        // половинчатая пара — брак карточки;
        { email: '005@id45d.myjino.ru', access_token: 'ACCESS-5', refresh_token: '' },
        {
          email: '006@id45d.myjino.ru',
          password: PASSWORD,
          access_token: 'ACCESS-6',
          refresh_token: 'REFRESH-6',
        },
      ],
      NOW,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.created).toBe(1);
    expect(result.outcome.failed).toHaveLength(1);
    expect(result.outcome.failed[0]!.email).toBe('005@id45d.myjino.ru');
    expect(result.outcome.failed[0]!.reason).toContain('пара неполная');
  });

  it('новый аккаунт с полной парой и БЕЗ пароля: принят (пароль — не гейт)', async () => {
    // Поломка вендора 15.12.2026: `1200058` (наш пароль не принимают — и на ИХ ЖЕ
    // пароле тоже, перепроверка 16.12) и `1200063` (запрос кода подтверждения режет
    // антибот — но нестабильно). Карточка, у которой есть пара токенов (добыта
    // device-flow'ом), но нет пароля, — полноценная карточка.
    // Прежнее правило отбрасывало её, и пул не мог расти именно тогда, когда
    // вендор сломал регистрацию.
    await makeRoom('pool-feed', 'Подача пула', ROOM_TOKEN, true);

    const result = await intakeAccounts(
      ROOM_TOKEN,
      '127.0.0.1',
      [
        {
          email: '020@id45d.myjino.ru',
          title: '020',
          access_token: 'ACCESS-20',
          refresh_token: 'REFRESH-20',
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
      .where(eq(accountsAccount.email, '020@id45d.myjino.ru'))
      .limit(1);
    expect(account).toBeTruthy();
    // Пароля нет — значит, и шифротекста нет: «Укажите пароль» тут не проходит.
    expect(account!.passwordCt).toBe('');
    // Пара легла: аккаунт сразу «годен к выдаче».
    expect(await readTokenPair(account!.id)).toEqual({
      access: 'ACCESS-20',
      refresh: 'REFRESH-20',
    });
    // И ответ говорит производителю: пароля у этого аккаунта нет.
    expect(result.outcome.accounts[0]!.password).toBe(false);
    expect(result.outcome.accounts[0]!.token).toBe(true);
  });

  it('новый аккаунт вообще без пароля и без пары: принят (пара — потом, device-flow)', async () => {
    // Учётные данные нового аккаунта добывает device-flow владельца: сначала
    // аккаунт в пуле («Без токена»), потом пара. Отбрасывать такой аккаунт нечем.
    await makeRoom('pool-feed', 'Подача пула', ROOM_TOKEN, true);

    const result = await intakeAccounts(
      ROOM_TOKEN,
      '127.0.0.1',
      [{ email: '021@id45d.myjino.ru' }],
      NOW,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.created).toBe(1);
    expect(result.outcome.failed).toEqual([]);

    const [account] = await refs.current!
      .select()
      .from(accountsAccount)
      .where(eq(accountsAccount.email, '021@id45d.myjino.ru'))
      .limit(1);
    expect(account).toBeTruthy();
    expect(account!.passwordCt).toBe('');
    expect(await readTokenPair(account!.id)).toBeNull();
    expect(result.outcome.accounts[0]!.token).toBe(false);
    expect(result.outcome.accounts[0]!.password).toBe(false);
  });

  it('присланный пароль шифруется и сохраняется', async () => {
    await makeRoom('pool-feed', 'Подача пула', ROOM_TOKEN, true);

    const result = await intakeAccounts(
      ROOM_TOKEN,
      '127.0.0.1',
      [
        {
          email: '022@id45d.myjino.ru',
          password: PASSWORD,
          access_token: 'ACCESS-22',
          refresh_token: 'REFRESH-22',
        },
      ],
      NOW,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.created).toBe(1);
    expect(result.outcome.accounts[0]!.password).toBe(true);

    const [account] = await refs.current!
      .select()
      .from(accountsAccount)
      .where(eq(accountsAccount.email, '022@id45d.myjino.ru'))
      .limit(1);
    expect(account!.passwordCt).not.toBe('');
    expect(account!.passwordCt).not.toContain(PASSWORD);
  });

  it('половина пары — брак карточки: ничего не пишем, порция не падает', async () => {
    await makeRoom('pool-feed', 'Подача пула', ROOM_TOKEN, true);

    const result = await intakeAccounts(
      ROOM_TOKEN,
      '127.0.0.1',
      [
        // access прислали пустым — пара неполная;
        { email: '010@id45d.myjino.ru', password: PASSWORD, access_token: '', refresh_token: 'REFRESH-10' },
        // refresh не прислали вовсе — пара неполная;
        { email: '011@id45d.myjino.ru', password: PASSWORD, access_token: 'ACCESS-11' },
        // refresh прислали пустым — пара неполная;
        { email: '012@id45d.myjino.ru', password: PASSWORD, access_token: 'ACCESS-12', refresh_token: '' },
        // хорошая карточка — принимается.
        {
          email: '013@id45d.myjino.ru',
          password: PASSWORD,
          access_token: 'ACCESS-13',
          refresh_token: 'REFRESH-13',
        },
      ],
      NOW,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.created).toBe(1);
    expect(result.outcome.failed).toHaveLength(3);
    for (const failed of result.outcome.failed) {
      expect(failed.reason).toContain('пара неполная');
    }

    // Брак карточки не оставил полузаписи: в базе один аккаунт и одна пара.
    const rows = await refs.current!.select().from(accountsAccount);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.email).toBe('013@id45d.myjino.ru');
    const pairs = await refs.current!.select().from(accountToken);
    expect(pairs).toHaveLength(1);
  });

  it('карточка без пароля и без пары для несуществующего аккаунта — принимается', async () => {
    // Прежде здесь был отказ «аккаунт не найден в пуле: пришлите пароль, чтобы
    // завести новый вход». Правило ушло: пароль не даёт пару (у MiniMax нет
    // гранта «пароль»), а новую пару добывает device-flow владельца. Аккаунт
    // заводим, пару принесём позже.
    await makeRoom('pool-feed', 'Подача пула', ROOM_TOKEN, true);

    const result = await intakeAccounts(
      ROOM_TOKEN,
      '127.0.0.1',
      [{ email: '014@id45d.myjino.ru', access_token: 'ACCESS-14', refresh_token: 'REFRESH-14' }],
      NOW,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.failed).toEqual([]);
    expect(result.outcome.created).toBe(1);

    const rows = await refs.current!.select().from(accountsAccount);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.email).toBe('014@id45d.myjino.ru');
  });

  it('протухшая пара ложится: в выдаче она не годна, refresh не тратится', async () => {
    await makeRoom('pool-feed', 'Подача пула', ROOM_TOKEN, true);
    const id = await makeAccount('015@id45d.myjino.ru', null, null);
    const expiredAt = NOW.getTime() - 60_000;

    const result = await intakeAccounts(
      ROOM_TOKEN,
      '127.0.0.1',
      [
        {
          email: '015@id45d.myjino.ru',
          access_token: 'ACCESS-15',
          refresh_token: 'REFRESH-15',
          expires_at_ms: expiredAt,
        },
      ],
      NOW,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.updated).toBe(1);
    expect(result.outcome.failed).toEqual([]);

    const pair = await readTokenPair(id);
    expect(pair).toEqual({ access: 'ACCESS-15', refresh: 'REFRESH-15' });

    // Пара лежит, а срок access — в прошлом: в выдаче такой аккаунт не берут
    // (потребитель получил бы 401), refresh не тратится (решение владельца
    // 15.12.2026) — нужна свежая пара, а её приносит приём.
    const [row] = await refs.current!
      .select({ expiresAt: accountToken.expiresAt })
      .from(accountToken)
      .where(eq(accountToken.accountId, id))
      .limit(1);
    expect(new Date(row!.expiresAt).getTime()).toBe(expiredAt);
  });

  it('свежая пара снимает отметку «отдано»: аккаунт снова готов к выдаче', async () => {
    // Решение владельца 15.12.2026: свежая пара может прийти только вместе со
    // своей выдачей — локальная сторона входит по паролю и в том же цикле
    // отдаёт новую пару в пул. Приём кладёт пару и снимает отметку «отдано»:
    // иначе тот же access ушёл бы второму потребителю.
    await makeRoom('pool-feed', 'Подача пула', ROOM_TOKEN, true);
    const id = await makeAccount('017@id45d.myjino.ru', null, null);
    await refs.current!.insert(accountToken).values({
      userId: OWNER_ID,
      accountId: id,
      ciphertext: 'x',
      iv: 'y',
      authTag: 'z',
      expiresAt: new Date(NOW.getTime() - 60_000).toISOString(),
      handedOverAt: new Date(NOW.getTime() - 3_600_000).toISOString(),
    });

    const result = await intakeAccounts(
      ROOM_TOKEN,
      '127.0.0.1',
      [
        {
          email: '017@id45d.myjino.ru',
          access_token: 'ACCESS-17',
          refresh_token: 'REFRESH-17',
          expires_in: 43_200,
        },
      ],
      NOW,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.updated).toBe(1);

    const [row] = await refs.current!
      .select({ expiresAt: accountToken.expiresAt, handedOverAt: accountToken.handedOverAt })
      .from(accountToken)
      .where(eq(accountToken.accountId, id))
      .limit(1);
    // Срок — 12 часов от сейчас (вендорские `expires_in = 43 200`), и «отдано» снято.
    expect(new Date(row!.expiresAt).getTime()).toBe(NOW.getTime() + 43_200_000);
    expect(row!.handedOverAt).toBeNull();
  });

  it('новая пара перезаписывает прежнюю: одна строка на аккаунт, новое значение', async () => {
    await makeRoom('pool-feed', 'Подача пула', ROOM_TOKEN, true);
    const id = await makeAccount('016@id45d.myjino.ru', null, null);

    const first = await intakeAccounts(
      ROOM_TOKEN,
      '127.0.0.1',
      [{ email: '016@id45d.myjino.ru', access_token: 'ACCESS-16-A', refresh_token: 'REFRESH-16-A' }],
      NOW,
    );
    const second = await intakeAccounts(
      ROOM_TOKEN,
      '127.0.0.1',
      [{ email: '016@id45d.myjino.ru', access_token: 'ACCESS-16-B', refresh_token: 'REFRESH-16-B' }],
      NOW,
    );
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.outcome.updated).toBe(1);

    const pairs = await refs.current!.select().from(accountToken);
    expect(pairs).toHaveLength(1);
    expect(await readTokenPair(id)).toEqual({ access: 'ACCESS-16-B', refresh: 'REFRESH-16-B' });
  });

  it('битая карточка не затирает прежнюю пару', async () => {
    await makeRoom('pool-feed', 'Подача пула', ROOM_TOKEN, true);
    const id = await makeAccount('017@id45d.myjino.ru', null, null);
    await intakeAccounts(
      ROOM_TOKEN,
      '127.0.0.1',
      [{ email: '017@id45d.myjino.ru', access_token: 'ACCESS-17', refresh_token: 'REFRESH-17' }],
      NOW,
    );

    const broken = await intakeAccounts(
      ROOM_TOKEN,
      '127.0.0.1',
      [{ email: '017@id45d.myjino.ru', access_token: 'ACCESS-17-NEW' }],
      NOW,
    );
    expect(broken.ok).toBe(true);
    if (!broken.ok) return;
    expect(broken.outcome.failed).toHaveLength(1);
    expect(broken.outcome.failed[0]!.reason).toContain('пара неполная');

    // Прежняя пара на месте: битая карточка ничего не затирает.
    expect(await readTokenPair(id)).toEqual({ access: 'ACCESS-17', refresh: 'REFRESH-17' });
  });

  it('срок жизни: expires_in в секундах считается от сейчас, а без срока — 12 часов', async () => {
    await makeRoom('pool-feed', 'Подача пула', ROOM_TOKEN, true);
    const withExpiry = await makeAccount('018@id45d.myjino.ru', null, null);
    const withoutExpiry = await makeAccount('019@id45d.myjino.ru', null, null);

    const result = await intakeAccounts(
      ROOM_TOKEN,
      '127.0.0.1',
      [
        {
          email: '018@id45d.myjino.ru',
          access_token: 'ACCESS-18',
          refresh_token: 'REFRESH-18',
          expires_in: 3_600,
        },
        {
          email: '019@id45d.myjino.ru',
          access_token: 'ACCESS-19',
          refresh_token: 'REFRESH-19',
        },
      ],
      NOW,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.failed).toEqual([]);

    const expiryOf = async (accountId: number): Promise<number> => {
      const [row] = await refs.current!
        .select({ expiresAt: accountToken.expiresAt })
        .from(accountToken)
        .where(eq(accountToken.accountId, accountId))
        .limit(1);
      return new Date(row!.expiresAt).getTime();
    };

    // Прислали `expires_in` (секунды) — срок считается от сейчас, а не 12 часов.
    expect(await expiryOf(withExpiry)).toBe(NOW.getTime() + 3_600_000);
    // Срока не прислали — запасные 12 часов.
    expect(await expiryOf(withoutExpiry)).toBe(NOW.getTime() + 12 * 60 * 60 * 1000);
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
    // Пустое значение токена — НЕ «сломано тело»: карточка уходит в сервис, и он
    // отвергает её отдельной строкой (порция не падает).
    const blank = { accounts: [{ email: 'x@id45d.myjino.ru', access_token: '', refresh_token: '' }] };
    expect(minimaxIntakeSchema.safeParse(blank).success).toBe(true);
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
