import 'server-only';
import { mkdir, writeFile, rm, stat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import {
  absolutePathFor,
  buildRelPath,
  extForMime,
  MAX_FILE_BYTES,
  type FileValidationError,
} from './media-paths';

export * from './media-paths';

/**
 * Сохраняет файл на диск, возвращает относительный путь для записи в БД.
 * Бросает Error со строковым кодом валидации ('type' | 'size' | 'empty').
 */
export async function saveDocumentFile(
  userId: number,
  docId: number,
  file: File,
): Promise<string> {
  if (!file || file.size === 0) throw new Error('empty' satisfies FileValidationError);
  if (file.size > MAX_FILE_BYTES) throw new Error('size' satisfies FileValidationError);
  const ext = extForMime(file.type);
  if (!ext) throw new Error('type' satisfies FileValidationError);

  // 8 байт, а не 4: файлов на документе теперь до двадцати, и при 4 байтах
  // (32 бита) совпадение внутри одного каталога перестаёт быть невероятным.
  const token = randomBytes(8).toString('hex');
  const relPath = buildRelPath(userId, docId, ext, token);
  const abs = absolutePathFor(relPath);
  await mkdir(path.dirname(abs), { recursive: true });
  const buffer = Buffer.from(await file.arrayBuffer());
  await writeFile(abs, buffer);
  return relPath;
}

/**
 * Удаляет файл по относительному пути. Отсутствие файла — не ошибка; ошибка
 * удаления — ошибка, и она НЕ молчит.
 *
 * ## Что было сломано
 *
 * `rm(path, { force: true })` НЕ бросает исключение, если файла нет, — ровно
 * для этого `force` и нужен. Значит `catch` ниже ловил не «файла может не
 * быть», а настоящую неудачу удаления: нет прав, файл занят, каталог не тот.
 * Она проглатывалась молча, и исход был ровно тот, от которого модуль и
 * защищает: строка документа удалена из БД, а файл остался на диске навсегда —
 * сирота, на которую никто не ссылается, и убрать её потом нечем (ровно это
 * описано в `app/api/documents/[id]/files/route.ts` про откат загрузки).
 *
 * ## Почему не бросаем наружу
 *
 * Запись в БД к этому моменту уже сделана, и отменять её из-за ошибки
 * удаления нельзя: файл всё равно осиротел бы. Поэтому операция остаётся
 * «best-effort» (поведение прежнее) — но неудача теперь ВИДНА в журнале.
 *
 * В журнал идёт ОТНОСИТЕЛЬНЫЙ путь: абсолютный содержит прод-координаты
 * (D-038), а `message` ошибки Node — тоже (в нём печатается абсолютный путь),
 * поэтому пишется только код ошибки.
 */
export async function deleteFileByRelPath(relPath: string | null | undefined): Promise<void> {
  if (!relPath) return;
  try {
    await rm(absolutePathFor(relPath), { force: true });
  } catch (error) {
    console.warn(`[media] файл не удалён: ${relPath} (${errorCode(error)})`);
  }
}

/**
 * Удаляет весь каталог документа (при удалении самого документа).
 *
 * Как и `deleteFileByRelPath`: отсутствие каталога — не ошибка (`force`), а
 * настоящая неудача удаления — не молчит.
 */
export async function deleteDocumentDir(userId: number, docId: number): Promise<void> {
  const relPath = path.posix.join('documents', String(userId), String(docId));
  try {
    const abs = absolutePathFor(relPath);
    await rm(abs, { recursive: true, force: true });
  } catch (error) {
    console.warn(`[media] каталог документа не удалён: ${relPath} (${errorCode(error)})`);
  }
}

/** Код ошибки Node (`EPERM`, `EACCES`, …) — без сообщения, там абсолютный путь. */
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'ошибка';
}

/** Проверяет существование файла (для отдачи 404 без чтения). */
export async function fileExists(relPath: string): Promise<boolean> {
  try {
    const s = await stat(absolutePathFor(relPath));
    return s.isFile();
  } catch {
    return false;
  }
}
