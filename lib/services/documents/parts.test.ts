import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import { authUser, documentField, documentFile, documentsDocument } from '@/lib/db/schema';
import {
  groupFieldsByDocument,
  groupFilesByDocument,
  loadDocumentParts,
} from '@/lib/services/documents/parts';

/**
 * Гейт чтения полей и файлов документа (промт КАРМАНА #931).
 *
 * ## Что было сломано
 *
 * Правило «загрузить поля и файлы документов и сгруппировать по документу» было
 * написано дважды — в `lib/services/circle.ts` и в `lib/services/documents.ts`.
 * Копии разъезжаются молча: пока обе дают один результат, код «правильный», а
 * правка одной копии не трогает вторую. И копии уже писались по-разному: в круге
 * порядок был `orderBy(колонка)`, в документах — `orderBy(asc(колонка))`. В SQL
 * это одно и то же, но читающий человек видит два написания одного правила и не
 * может решить, какое правильное.
 *
 * ## Что теперь
 *
 * Чтение и группировка живут в одном месте (`lib/services/documents/parts.ts`).
 * Гейт проверяет ПОВЕДЕНИЕ общего места: поля и файлы разложены по документам,
 * порядок строк прежний (по `position`, затем по `id` — это порядок в
 * распечатке), признак картинки считается по пути, а чужой документ в выдачу
 * не попадает.
 *
 * Гейт на «правило живёт в одном месте» (копия не вернулась) — отдельный,
 * структурный: `lib/security/one-source.test.ts`.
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

async function makeUser(username: string): Promise<number> {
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
  return row!.id;
}

/** Категория 8 — «Прочее» (сид `scripts/bootstrap.sql`). */
const CATEGORY_ID = 8;

async function makeDocument(userId: number, title: string): Promise<number> {
  const [row] = await refs.current!
    .insert(documentsDocument)
    .values({ title, userId, categoryId: CATEGORY_ID })
    .returning({ id: documentsDocument.id });
  return row!.id;
}

async function addField(
  documentId: number,
  name: string,
  value: string,
  position: number,
): Promise<number> {
  const [row] = await refs.current!
    .insert(documentField)
    .values({ documentId, name, value, position })
    .returning({ id: documentField.id });
  return row!.id;
}

async function addFile(
  documentId: number,
  originalName: string,
  ext: string,
  position: number,
): Promise<void> {
  await refs.current!
    .insert(documentFile)
    .values({
      documentId,
      originalName,
      path: `documents/1/${documentId}/${position}.${ext}`,
      mime: ext === 'pdf' ? 'application/pdf' : 'image/jpeg',
      sizeBytes: 10,
      position,
    });
}

describe('поля и файлы документов читаются одним правилом', () => {
  it('поля и файлы разложены по документам', async () => {
    const userId = await makeUser('owner');
    const first = await makeDocument(userId, 'Паспорт');
    const second = await makeDocument(userId, 'СНИЛС');

    await addField(first, 'Серия', '1234', 0);
    await addField(second, 'Номер', '555', 0);
    await addFile(first, 'разворот.jpg', 'jpg', 0);
    await addFile(second, 'скан.pdf', 'pdf', 0);

    const { fields, files } = await loadDocumentParts([first, second]);
    const fieldsByDocument = groupFieldsByDocument(fields);
    const filesByDocument = groupFilesByDocument(files);

    expect(fieldsByDocument.get(first)).toEqual([{ name: 'Серия', value: '1234' }]);
    expect(fieldsByDocument.get(second)).toEqual([{ name: 'Номер', value: '555' }]);
    expect(filesByDocument.get(first)).toHaveLength(1);
    expect(filesByDocument.get(second)).toHaveLength(1);
  });

  it('порядок строк — по position, затем по id (порядок в распечатке)', async () => {
    const userId = await makeUser('owner');
    const docId = await makeDocument(userId, 'Паспорт');

    // Две строки с одной позицией (их порядок решает id) и две с разными —
    // вставлены «вразнобой», чтобы порядок вставки не совпал с порядком
    // в распечатке.
    const first = await addField(docId, 'Первая', 'a', 0);
    const second = await addField(docId, 'Вторая', 'b', 0);
    await addField(docId, 'Третья', 'c', 3);
    await addField(docId, 'Поздняя', 'x', 5);
    expect(first).toBeLessThan(second);

    const { fields } = await loadDocumentParts([docId]);
    const fieldsByDocument = groupFieldsByDocument(fields);

    expect(fieldsByDocument.get(docId)?.map((f) => f.name)).toEqual([
      'Первая',
      'Вторая',
      'Третья',
      'Поздняя',
    ]);
  });

  it('признак картинки считается по расширению пути', async () => {
    const userId = await makeUser('owner');
    const docId = await makeDocument(userId, 'Паспорт');

    await addFile(docId, 'разворот.jpg', 'jpg', 0);
    await addFile(docId, 'скан.pdf', 'pdf', 1);

    const { files } = await loadDocumentParts([docId]);
    const filesByDocument = groupFilesByDocument(files);

    expect(filesByDocument.get(docId)?.map((f) => f.isImage)).toEqual([true, false]);
    expect(filesByDocument.get(docId)?.map((f) => f.originalName)).toEqual([
      'разворот.jpg',
      'скан.pdf',
    ]);
  });

  it('путь файла наружу не отдаётся', async () => {
    const userId = await makeUser('owner');
    const docId = await makeDocument(userId, 'Паспорт');

    await addFile(docId, 'разворот.jpg', 'jpg', 0);

    const { files } = await loadDocumentParts([docId]);

    expect(Object.keys(files[0]!)).not.toContain('path');
  });

  it('чужой документ в выдачу не попадает', async () => {
    const userId = await makeUser('owner');
    const mine = await makeDocument(userId, 'Мой');
    const other = await makeDocument(userId, 'Чужой');

    await addField(mine, 'Серия', '1234', 0);
    await addField(other, 'Номер', '555', 0);
    await addFile(other, 'скан.pdf', 'pdf', 0);

    const { fields, files } = await loadDocumentParts([mine]);
    const fieldsByDocument = groupFieldsByDocument(fields);
    const filesByDocument = groupFilesByDocument(files);

    expect(fieldsByDocument.get(other)).toBeUndefined();
    expect(filesByDocument.get(other)).toBeUndefined();
    expect(fieldsByDocument.get(mine)).toEqual([{ name: 'Серия', value: '1234' }]);
  });

  it('пустой список документов не ходит в базу', async () => {
    const { fields, files } = await loadDocumentParts([]);

    expect(fields).toEqual([]);
    expect(files).toEqual([]);
  });
});
