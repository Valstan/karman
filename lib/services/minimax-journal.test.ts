import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import {
  accountsAccount,
  accountsProject,
  accountsUsage,
  secretsProject,
  secretsToken,
} from '@/lib/db/schema';
import { activateAccount, createAccount } from '@/lib/services/accounts';
import { recordObservation } from '@/lib/services/minimax';
import { hashToken } from '@/lib/secrets/token';
import { accountActivateSchema } from '@/lib/validation/account';
import type { SessionUser } from '@/lib/auth/rbac';

/**
 * Безопасное обслуживание: журнальный проект и наблюдение потребителя
 * (промт КАРМАНА #1197).
 *
 * Две находки — обе про «один факт, а не два»:
 *
 * 1. **Журнальный проект по имени** (`ensureJournalProject`): «найти → завести»
 *    было двумя запросами без блокировки, а уникального ограничения на
 *    `accounts_project (user_id, name)` в базе нет. Два параллельных запроса
 *    заводили по ДВА проекта с одинаковым именем, и выбор между ними был
 *    произвольным (`limit(1)` без порядка): очки потребителя делились между
 *    двумя строками и уезжали то в одну, то в другую.
 *
 * 2. **Наблюдение потребителя** (`recordObservation`): «id не нашёлся → берём
 *    по почте» означало, что запрос про ОДИН аккаунт мог обслужить ДРУГОЙ: факт
 *    вендора (очки и клетка) писался в строку журнала чужого аккаунта, а
 *    `lastTokens` чужого аккаунта затирался.
 *
 * Отдельный файл от `lib/services/minimax.test.ts` (гейт машинного доступа к
 * пулу): там проверяется ВЫДАЧА аккаунта целиком — с подменой вендора, — а
 * здесь то, что выдача не трогает: журнальный проект и наблюдение.
 *
 * Изоляция: своя БД на файл (pglite), свой мок `@/lib/db/client` — прод-код не
 * тронут. Даты фиксированы: «сегодня» здесь — московские сутки момента NOW.
 */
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

let pg: PGlite | undefined;

beforeAll(async () => {
  const t = await createTestDb();
  pg = t.pg;
  refs.current = t.db;
});

afterAll(async () => {
  refs.current = undefined;
  await pg?.close();
});

const NOW = new Date('2026-11-03T12:00:00Z');

/**
 * Комната с пишущим токеном: без него сервис потребителя не признаёт.
 * Идемпотентно: комната одна на файл, токен в ней один.
 */
async function makeRoom(slug: string, name: string, token: string): Promise<number> {
  const [existing] = await refs.current!
    .select({ id: secretsProject.id })
    .from(secretsProject)
    .where(eq(secretsProject.slug, slug))
    .limit(1);
  if (existing) return existing.id;
  const [room] = await refs.current!
    .insert(secretsProject)
    .values({ userId: owner.id, name, slug })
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

/** Аккаунт, выданный сегодня: строку дня пишем мы при выдаче. */
async function makeIssuedAccount(email: string): Promise<number> {
  const id = await createAccount(owner, { title: 'Наблюдаемый', email, password: 'пароль' });
  const activated = accountActivateSchema.safeParse({ id, activationIndex: 1 });
  expect(activated.success).toBe(true);
  if (!activated.success) throw new Error('активация не прошла');
  await activateAccount(owner, activated.data, NOW);
  return id;
}

describe('наблюдение потребителя: присланный id — истина, а не подсказка', () => {
  const ROOM_TOKEN = 'skm_test_room_1197_0123456789abcdef';

  it('наблюдение с несуществующим account_id честно отклоняется, а не пишет в другой аккаунт', async () => {
    await makeRoom('setka-1197', 'SARAFAN-1197', ROOM_TOKEN);
    const issued = await makeIssuedAccount('issued-1197@example.test');

    const before = await refs.current!
      .select()
      .from(accountsUsage)
      .where(eq(accountsUsage.accountId, issued));
    const accountBefore = await refs.current!
      .select()
      .from(accountsAccount)
      .where(eq(accountsAccount.id, issued));
    expect(before.length).toBe(1);

    // Потребитель прислал id, которого в пуле нет (аккаунт пересоздали), и почту
    // ДРУГОГО аккаунта, который мы ему выдавали. Раньше такой запрос молча
    // обслуживал почтовый аккаунт: факт вендора (очки и клетка) писался в его
    // строку журнала, а `lastTokens` затирался.
    const result = await recordObservation(
      ROOM_TOKEN,
      '127.0.0.1',
      {
        accountId: 999_999,
        email: 'issued-1197@example.test',
        points: 1000,
        activationIndex: 4,
      },
      NOW,
    );

    expect(result.ok, 'наблюдение с чужим id принято — факт вендора записан не туда').toBe(false);
    if (!result.ok) {
      expect(result.error.status).toBe(404);
    }

    // Строка журнала выданного аккаунта — как была.
    const after = await refs.current!
      .select()
      .from(accountsUsage)
      .where(eq(accountsUsage.accountId, issued));
    expect(after[0]!.tokens).toBe(before[0]!.tokens);
    expect(after[0]!.activationIndex).toBe(before[0]!.activationIndex);
    // И сам аккаунт не тронут.
    const accountAfter = await refs.current!
      .select()
      .from(accountsAccount)
      .where(eq(accountsAccount.id, issued));
    expect(accountAfter[0]!.lastTokens).toBe(accountBefore[0]!.lastTokens);
  });

  it('наблюдение по почте работает, когда id не присылали', async () => {
    await makeRoom('setka-1197', 'SARAFAN-1197', ROOM_TOKEN);
    const issued = await makeIssuedAccount('by-mail-1197@example.test');
    const result = await recordObservation(
      ROOM_TOKEN,
      '127.0.0.1',
      { accountId: null, email: 'by-mail-1197@example.test', points: 400 },
      NOW,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.record.account_id).toBe(issued);
  });
});

describe('журнальный проект по имени — одна строка и один выбор', () => {
  it('журнальный проект по имени комнаты заводится один раз', async () => {
    const token = 'skm_test_room_journal_1197_0123456789';
    await makeRoom('journal-1197', 'ЖУРНАЛ-1197', token);
    const issued = await makeIssuedAccount('journal-acc-1197@example.test');

    await recordObservation(
      token,
      '127.0.0.1',
      { accountId: issued, email: null, points: 400 },
      NOW,
    );
    await recordObservation(
      token,
      '127.0.0.1',
      { accountId: issued, email: null, points: 400 },
      NOW,
    );

    const projects = await refs.current!
      .select()
      .from(accountsProject)
      .where(eq(accountsProject.userId, owner.id));
    const same = projects.filter((p) => p.name.toLowerCase() === 'журнал-1197');
    expect(same.length, 'журнальный проект заведён второй раз').toBe(1);
  });

  it('при одноимённых проектах выбирается самый старый — выбор не произволен', async () => {
    const token = 'skm_test_room_dup_1197_0123456789abcd';
    await makeRoom('dup-1197', 'ДУБЛЬ-1197', token);
    // Два одноимённых проекта одного владельца (их могли оставить и гонка, и
    // ручная правка). Заведены ВРАЗНБОЙ по id — старый по id с id 5000 вставлен
    // вторым: без явного порядка БД отдаёт строку по порядку вставки, то есть
    // проект 5100, и очки уезжали то в один, то в другой.
    await refs.current!
      .insert(accountsProject)
      .values({ id: 5100, userId: owner.id, name: 'Дубль-1197' });
    await refs.current!
      .insert(accountsProject)
      .values({ id: 5000, userId: owner.id, name: 'дубль-1197' });

    const issued = await makeIssuedAccount('dup-acc-1197@example.test');
    const result = await recordObservation(
      token,
      '127.0.0.1',
      { accountId: issued, email: null, points: 400 },
      NOW,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Выбор определён: самый старый проект по id (5000) — он и держит очки.
    expect(result.record.project).toBe('дубль-1197');
  });
});
