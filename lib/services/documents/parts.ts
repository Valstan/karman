import 'server-only';
import { asc, inArray } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { documentField, documentFile } from '@/lib/db/schema';
import { isImagePath } from '@/lib/storage/media-paths';

/**
 * Поля и файлы документов — ОДНО место чтения (промт КАРМАНА #931).
 *
 * ## Что было
 *
 * Чтение полей и файлов документов было написано в трёх местах:
 *
 * - `lib/services/circle.ts` — документы круга (выгрузка семьи);
 * - `lib/services/documents.ts`, `listOwnExportDocuments` — свои документы
 *   (кнопка «Поделиться»);
 * - `lib/services/documents.ts`, `getDocumentDetail` — карточка документа.
 *
 * Первые двое — одна и та же копия почти байт в байт, и она разъезжалась
 * молча: пока обе дают один результат, код «правильный», а правка одной копии
 * не трогает вторую. И это не теория — копии уже писались по-разному: в круге
 * порядок был задан как `orderBy(колонка)`, в документах как
 * `orderBy(asc(колонка))`. В SQL это одно и то же (`order by "position"` по
 * умолчанию — возрастание), но читающий человек видит два написания одного
 * правила и не может решить, какое из них правильное.
 *
 * ## Что стало
 *
 * Читает здесь — `loadDocumentParts`. Порядок строк прежний: по `position`,
 * затем по `id` — это порядок в распечатке. Разложение по документам — здесь
 * же, в `groupFieldsByDocument` и `groupFilesByDocument`.
 *
 * Правило «у файла есть признак „это картинка“» (`isImagePath`) — тоже отсюда:
 * раньше его повторяли все три потребителя.
 *
 * ## Почему у карточки документа и у выгрузки разные проекции
 *
 * Карточке нужны `mime` и `sizeBytes` (файл показывается списком с размером),
 * а выгрузке — только имя и признак картинки. Поэтому проекция — на стороне
 * потребителя, а чтение — одно.
 */

/** Поле документа — как лежит в базе, с id документа (чтобы разложить по документам). */
export type DocumentFieldPart = {
  documentId: number;
  id: number;
  name: string;
  value: string;
};

/** Файл документа — как лежит в базе, без пути на диске (путь наружу не отдаётся). */
export type DocumentFilePart = {
  documentId: number;
  id: number;
  originalName: string;
  mime: string;
  sizeBytes: number;
  /** Файл — картинка (по расширению пути): так его рисует интерфейс. */
  isImage: boolean;
};

/** Прочитанные поля и файлы документов. */
export type LoadedDocumentParts = {
  fields: DocumentFieldPart[];
  files: DocumentFilePart[];
};

/**
 * Поля и файлы указанных документов.
 *
 * Пустой список id не ходит в базу: ни одного документа — ни одной строки.
 */
export async function loadDocumentParts(docIds: number[]): Promise<LoadedDocumentParts> {
  if (docIds.length === 0) return { fields: [], files: [] };

  const [fields, files] = await Promise.all([
    db
      .select({
        documentId: documentField.documentId,
        id: documentField.id,
        name: documentField.name,
        value: documentField.value,
      })
      .from(documentField)
      .where(inArray(documentField.documentId, docIds))
      .orderBy(asc(documentField.position), asc(documentField.id)),
    db
      .select({
        documentId: documentFile.documentId,
        id: documentFile.id,
        originalName: documentFile.originalName,
        mime: documentFile.mime,
        sizeBytes: documentFile.sizeBytes,
        path: documentFile.path,
      })
      .from(documentFile)
      .where(inArray(documentFile.documentId, docIds))
      .orderBy(asc(documentFile.position), asc(documentFile.id)),
  ]);

  return {
    fields,
    files: files.map((file) => ({
      documentId: file.documentId,
      id: file.id,
      originalName: file.originalName,
      mime: file.mime,
      sizeBytes: file.sizeBytes,
      isImage: isImagePath(file.path),
    })),
  };
}

/** Поля по документам — для выгрузки (только то, что в ней печатают). */
export function groupFieldsByDocument(
  rows: DocumentFieldPart[],
): Map<number, { name: string; value: string }[]> {
  const grouped = new Map<number, { name: string; value: string }[]>();
  for (const row of rows) {
    const list = grouped.get(row.documentId) ?? [];
    list.push({ name: row.name, value: row.value });
    grouped.set(row.documentId, list);
  }
  return grouped;
}

/** Файлы по документам — для выгрузки (без пути на диске). */
export function groupFilesByDocument(
  rows: DocumentFilePart[],
): Map<number, { id: number; originalName: string; isImage: boolean }[]> {
  const grouped = new Map<number, { id: number; originalName: string; isImage: boolean }[]>();
  for (const row of rows) {
    const list = grouped.get(row.documentId) ?? [];
    list.push({ id: row.id, originalName: row.originalName, isImage: row.isImage });
    grouped.set(row.documentId, list);
  }
  return grouped;
}
