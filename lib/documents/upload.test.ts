import { describe, expect, it, vi } from 'vitest';
import { uploadFilesInBatch, type UploadAttempt } from './upload';

/**
 * Гейт «частичный отказ — частичный» на пакетной загрузке файлов документа.
 *
 * ## Что ловит
 *
 * `fetch` бросает исключение при обрыве связи, офлайне и обрыве DNS — а не
 * возвращает «ответ с кодом». Старый обработчик в
 * `components/app/document-files-panel.tsx` ловил только код ответа, поэтому
 * исключение уходило наружу: цикл рвался на этом файле, остальные не
 * загружались, а `setBusy(false)`/`setProgress(null)` не выполнялись — панель
 * оставалась в состоянии «загружаю» навсегда, и человек не видел ни одного
 * сообщения об отказе.
 *
 * Красный прогон на старой семантике цикла — в теле PR.
 */

const files = [{ name: 'a.txt' }, { name: 'b.txt' }, { name: 'c.txt' }];

describe('пакетная загрузка файлов: неудача одного файла не отменяет остальные', () => {
  it('сетевой сбой одного файла: остальные доехали, отказ назван', async () => {
    const uploadOne = vi.fn(async (file: { name: string }): Promise<UploadAttempt> => {
      if (file.name === 'b.txt') throw new TypeError('Failed to fetch');
      return { ok: true };
    });

    const result = await uploadFilesInBatch(files, uploadOne);

    expect(result.uploaded).toBe(2);
    expect(result.errors).toEqual(['b.txt: не удалось загрузить']);
    // сорванный файл не отменяет следующие: ушли все три запроса
    expect(uploadOne).toHaveBeenCalledTimes(3);
  });

  it('отказ с кодом ответа — тот же частичный отказ, сообщение из ответа', async () => {
    const uploadOne = vi.fn(async (file: { name: string }): Promise<UploadAttempt> => {
      if (file.name === 'b.txt') return { ok: false, message: 'Файл больше 10 МБ' };
      return { ok: true };
    });

    const result = await uploadFilesInBatch(files, uploadOne);

    expect(result.uploaded).toBe(2);
    expect(result.errors).toEqual(['b.txt: Файл больше 10 МБ']);
  });

  it('сорвался ПЕРВЫЙ файл — остальные всё равно загружаются', async () => {
    const uploadOne = vi.fn(async (file: { name: string }): Promise<UploadAttempt> => {
      if (file.name === 'a.txt') throw new TypeError('Failed to fetch');
      return { ok: true };
    });

    const result = await uploadFilesInBatch(files, uploadOne);

    expect(result.uploaded).toBe(2);
    expect(result.errors).toEqual(['a.txt: не удалось загрузить']);
    expect(uploadOne).toHaveBeenCalledTimes(3);
  });

  it('прогресс виден по каждому файлу (нумерация с нуля, как в надписи)', async () => {
    const seen: Array<[number, number]> = [];
    const uploadOne = vi.fn(async (): Promise<UploadAttempt> => ({ ok: true }));

    await uploadFilesInBatch(files, uploadOne, (done, total) => seen.push([done, total]));

    expect(seen).toEqual([
      [0, 3],
      [1, 3],
      [2, 3],
    ]);
  });

  it('пустая пачка — пустой честный итог', async () => {
    const uploadOne = vi.fn(async (): Promise<UploadAttempt> => ({ ok: true }));

    const result = await uploadFilesInBatch([], uploadOne);

    expect(result).toEqual({ uploaded: 0, errors: [] });
    expect(uploadOne).not.toHaveBeenCalled();
  });
});
