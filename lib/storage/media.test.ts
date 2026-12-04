import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deleteDocumentDir, deleteFileByRelPath } from './media';

/**
 * Ошибка удаления файла не глотается молча (промт КАРМАНА #1166).
 *
 * ## Что было сломано
 *
 * `rm(path, { force: true })` НЕ бросает исключение, если файла нет, — ровно
 * для этого `force` и нужен. Значит `catch` в `deleteFileByRelPath` ловил не
 * «файла может не быть», а настоящую неудачу удаления (нет прав, файл занят,
 * каталог вместо файла) — и проглатывал её молча.
 *
 * Исход был ровно тот, от которого модуль и защищает: строка документа удалена
 * из БД, а файл остался на диске навсегда — сирота, на которую никто не
 * ссылается, и убрать её потом нечем.
 *
 * ## Почему операция остаётся «best-effort»
 *
 * Запись в БД к этому моменту уже сделана, и отменять её из-за ошибки удаления
 * нельзя: файл всё равно осиротел бы. Поэтому поведение прежнее — не бросаем
 * наружу, — но неудача теперь ВИДНА в журнале.
 *
 * ## Как устроена проверка
 *
 * Настоящая ошибка удаления воспроизводится надёжно: `rm` каталога без
 * `recursive` бросает `ERR_FS_EISDIR`. Отсутствующий файл, наоборот, ошибкой
 * НЕ является (`force`) — и шума быть не должно.
 */
describe('удаление файлов документов: ошибка удаления не молчит', () => {
  let root: string;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'karman-media-'));
    process.env.MEDIA_ROOT = root;
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
    rmSync(root, { recursive: true, force: true });
    delete process.env.MEDIA_ROOT;
  });

  it('существующий файл удаляется, и в журнале тихо', async () => {
    const dir = join(root, 'documents', '1', '2');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.pdf'), 'скан');

    await deleteFileByRelPath('documents/1/2/a.pdf');

    expect(existsSync(join(dir, 'a.pdf'))).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('отсутствующий файл — не ошибка (force) и не шум', async () => {
    await expect(deleteFileByRelPath('documents/1/2/nope.pdf')).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it('неудача удаления попадает в журнал — и путь в нём относительный', async () => {
    // Каталог вместо файла: rm без recursive бросает — это настоящая ошибка.
    mkdirSync(join(root, 'documents', '1', '3'), { recursive: true });

    await expect(deleteFileByRelPath('documents/1/3')).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0]?.[0] ?? '');
    expect(message).toContain('documents/1/3');
    // Абсолютный путь в журнал не попадает: там прод-координаты (D-038).
    expect(message).not.toContain(root);
  });

  it('каталог документа удаляется целиком и тихо', async () => {
    const dir = join(root, 'documents', '1', '4');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.pdf'), 'скан');

    await deleteDocumentDir(1, 4);

    expect(existsSync(dir)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });
});
