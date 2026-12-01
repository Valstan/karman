import { describe, expect, it, vi, afterEach } from 'vitest';
import { buildZip, shareText, type ExportFileRef } from './browser';

/**
 * Гейт «частичный отказ — частичный» на браузерной части выгрузки.
 *
 * ## Что ловит
 *
 * `fetch` бросает исключение при обрыве связи, офлайне и обрыве DNS — а не
 * возвращает «ответ с кодом». Старый код ловил только код ответа, поэтому
 * сетевой сбой на ОДНОМ файле рушил всю операцию:
 *
 * - `buildZip` — архив не собирался вовсе: человек не получал ни текста, ни
 *   остальных файлов, хотя счётчик `failed` именно для этого случая и был
 *   объявлен;
 * - `shareText` — `Promise.all` рвался, и весь отказ уходил в `'failed'`:
 *   человек не получал даже текст, хотя текст был на месте.
 *
 * ## Почему это не «правка на вкус»
 *
 * Контракт `buildZip` объявлен в его же докстринге: «возвращает число файлов,
 * которые скачать не удалось». То есть честный частичный архив — это ровно то,
 * что функция обещает; просто сетевой сбой обходил этот счётчик стороной.
 * Исход `'failed'` у `shareText` тоже объявлен в типе `ShareOutcome` — просто
 * на ветке буфера обмена он был недостижим: отказ там бросался наружу
 * исключением, а не возвращался результатом.
 *
 * Красный прогон на старом коде (`origin/main`) — в теле PR.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const TEXT = 'Строка выгрузки';

function files(...ids: number[]): ExportFileRef[] {
  return ids.map((id) => ({ id, name: `${id}.txt`, isImage: false }));
}

function okResponse(body: string): Response {
  return new Response(body, { status: 200 });
}

/**
 * Имена записей готового архива — чтобы увидеть, что доехало, а что нет.
 *
 * Blob в node читается только через FileReader, которого тут нет, поэтому
 * отдаём JSZip байты: `blob.arrayBuffer()` — те же самые.
 */
async function zipEntries(blob: Blob): Promise<string[]> {
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  return Object.keys(zip.files);
}

describe('архив выгрузки: неудача одного файла не отменяет остальные', () => {
  it('сетевой сбой одного файла: архив собран, счётчик неудач вырос', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/2')) throw new TypeError('Failed to fetch');
        return okResponse('содержимое');
      }),
    );

    const { blob, failed } = await buildZip('karman.txt', TEXT, files(1, 2, 3), (id) => `/files/${id}`);

    expect(failed).toBe(1);
    const entries = await zipEntries(blob);
    expect(entries).toContain('karman.txt');
    expect(entries).toContain('Файлы/1.txt');
    expect(entries).toContain('Файлы/3.txt');
    expect(entries).not.toContain('Файлы/2.txt');
  });

  it('HTTP-ошибка — тот же частичный отказ (регрессия, поведение прежнее)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => (url.endsWith('/2') ? new Response('нет', { status: 404 }) : okResponse('ок'))),
    );

    const { blob, failed } = await buildZip('karman.txt', TEXT, files(1, 2), (id) => `/files/${id}`);

    expect(failed).toBe(1);
    expect(await zipEntries(blob)).toContain('Файлы/1.txt');
  });

  it('всё скачалось — неудач ноль, архив полный', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okResponse('ок')));

    const { blob, failed } = await buildZip('karman.txt', TEXT, files(1, 2), (id) => `/files/${id}`);

    expect(failed).toBe(0);
    const entries = await zipEntries(blob);
    expect(entries).toContain('karman.txt');
    expect(entries).toContain('Файлы/1.txt');
    expect(entries).toContain('Файлы/2.txt');
  });
});

describe('«Поделиться»: отказ — это результат, а не исключение', () => {
  const image = (id: number): ExportFileRef => ({ id, name: `${id}.jpg`, isImage: true });

  it('буфер обмена недоступен — честный «failed», а не исключение наружу', async () => {
    vi.stubGlobal('navigator', {
      clipboard: {
        writeText: vi.fn(async () => {
          throw new Error('not allowed');
        }),
      },
    });

    await expect(shareText(TEXT, [], () => '/files/1')).resolves.toBe('failed');
  });

  it('буфер обмена доступен — текст скопирован', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    await expect(shareText(TEXT, [], () => '/files/1')).resolves.toBe('copied');
    expect(writeText).toHaveBeenCalledWith(TEXT);
  });

  it('одна недоступная картинка не отменяет отправку текста', async () => {
    const share = vi.fn(async (_payload: { text: string; files?: File[] }) => {});
    vi.stubGlobal('navigator', {
      share,
      canShare: vi.fn(() => true),
      clipboard: { writeText: vi.fn(async () => {}) },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/2')) throw new TypeError('Failed to fetch');
        return okResponse('картинка');
      }),
    );

    const outcome = await shareText(TEXT, [image(1), image(2)], (id) => `/files/${id}`);

    expect(outcome).toBe('shared');
    expect(share).toHaveBeenCalledTimes(1);
    const payload = share.mock.calls[0]![0];
    expect(payload.text).toBe(TEXT);
    expect(payload.files?.length).toBe(1);
  });

  it('отмена самим человеком — «cancelled», а не «failed»', async () => {
    const share = vi.fn(async (_payload: { text: string }) => {
      const error = new Error('отмена');
      error.name = 'AbortError';
      throw error;
    });
    vi.stubGlobal('navigator', { share, canShare: vi.fn(() => false), clipboard: { writeText: vi.fn(async () => {}) } });

    await expect(shareText(TEXT, [], () => '/files/1')).resolves.toBe('cancelled');
  });
});
