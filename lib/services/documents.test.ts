import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import { authUser, documentsDocument } from '@/lib/db/schema';
import { listDocuments, updateDocument } from '@/lib/services/documents';
import type { SessionUser } from '@/lib/auth/rbac';

/**
 * Гейт правки документа (промт КАРМАНА #931).
 *
 * ## Что было сломано
 *
 * `updateDocument` на ПУСТОМ патче возвращал `false`, и действие
 * (`updateDocumentAction`) по этому `false` говорило человеку «Документ не
 * найден». Но пустой патч — это не «документа нет»: это «менять нечего».
 * Документ в базе есть, он мой, и правка просто ничего не меняет. То есть
 * действие сообщало ложь, и ложь была о ПОЛЕ, а не о документе.
 *
 * Пустой патч с формы не приходит — форма шлёт все поля, — но вызов действия
 * может прийти и напрямую (Server Action зовут POST'ом из чужого браузера).
 *
 * ## Что теперь
 *
 * Два разных факта разведены: `false` — это «документа нет или он чужой»,
 * `true` — «документ мой, и он сохранён (пустой патч — тоже мой: менять было
 * нечего)».
 *
 * Гейт проверяет все четыре исхода: свой документ / чужой / несуществующий,
 * с пустым патчем и с настоящим.
 */

const refs = vi.hoisted(() => ({ current: undefined as TestDb | undefined }));
vi.mock('@/lib/db/client', () => ({
  get db() {
    return refs.current;
  },
}));

let pg: PGlite | undefined;

beforeEach(async () => {
  const t = await createTestDb();
  pg = t.pg;
  refs.current = t.db;
});

afterEach(async () => {
  await pg?.close();
  refs.current = undefined;
});

async function makeUser(username: string): Promise<SessionUser> {
  const [row] = await refs.current!
    .insert(authUser)
    .values({
      username,
      email: `${username}@example.test`,
      password: 'x',
      isActive: true,
      isSuperuser: false,
      isStaff: false,
    })
    .returning({ id: authUser.id });
  return {
    id: row!.id,
    username,
    email: `${username}@example.test`,
    firstName: '',
    lastName: '',
    isSuperuser: false,
  };
}

/** Категория 8 — «Прочее» (сид `scripts/bootstrap.sql`). */
const CATEGORY_ID = 8;

async function makeDocument(userId: number, title: string, description = ''): Promise<number> {
  const [row] = await refs.current!
    .insert(documentsDocument)
    .values({ title, description, userId, categoryId: CATEGORY_ID })
    .returning({ id: documentsDocument.id });
  return row!.id;
}

async function titleOf(docId: number): Promise<string | undefined> {
  const [row] = await refs.current!
    .select({ title: documentsDocument.title })
    .from(documentsDocument)
    .where(eq(documentsDocument.id, docId));
  return row?.title;
}

describe('правка документа различает «нет документа» и «нечего менять»', () => {
  it('пустой патч по своему документу — документ есть, значит и правда', async () => {
    const owner = await makeUser('owner');
    const docId = await makeDocument(owner.id, 'Паспорт');

    await expect(updateDocument(owner, { id: docId })).resolves.toBe(true);
  });

  it('пустой патч по чужому документу — false', async () => {
    const owner = await makeUser('owner');
    const stranger = await makeUser('stranger');
    const docId = await makeDocument(stranger.id, 'Чужой паспорт');

    await expect(updateDocument(owner, { id: docId })).resolves.toBe(false);
  });

  it('пустой патч по несуществующему документу — false', async () => {
    const owner = await makeUser('owner');

    await expect(updateDocument(owner, { id: 999999 })).resolves.toBe(false);
  });

  it('правка своего документа меняет строку', async () => {
    const owner = await makeUser('owner');
    const docId = await makeDocument(owner.id, 'Паспорт');

    await expect(updateDocument(owner, { id: docId, title: 'Паспорт РФ' })).resolves.toBe(true);
    expect(await titleOf(docId)).toBe('Паспорт РФ');
  });

  it('правка чужого документа не меняет строку и возвращает false', async () => {
    const owner = await makeUser('owner');
    const stranger = await makeUser('stranger');
    const docId = await makeDocument(stranger.id, 'Чужой паспорт');

    await expect(updateDocument(owner, { id: docId, title: 'Мой заголовок' })).resolves.toBe(false);
    expect(await titleOf(docId)).toBe('Чужой паспорт');
  });

  it('listDocuments отдаёт description, чтобы форма правки его не потеряла', async () => {
    const owner = await makeUser('owner');
    const docId = await makeDocument(owner.id, 'Паспорт', 'старое описание');

    const list = await listDocuments(owner);
    expect(list.find((document) => document.id === docId)?.description).toBe('старое описание');
  });
});
