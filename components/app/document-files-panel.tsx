'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { FileText, Trash2, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { ConfirmDialog } from '@/components/app/confirm-dialog';
import { uploadFilesInBatch } from '@/lib/documents/upload';
import { MAX_FILES_PER_DOCUMENT } from '@/lib/documents/limits';
import type { DocumentFileItem } from '@/lib/services/documents';

/**
 * Файлы документа: развороты паспорта, страницы свидетельства, выгрузка из
 * госуслуг. До 2026-09-04 их было ровно три (по слотам), и второй файл в
 * занятый слот затирал первый.
 *
 * Файлы уходят на сервер ПО ОДНОМУ, а не пачкой: при отправке пачкой частичный
 * отказ (пятый превысил размер) не даёт понять, какие четыре доехали, — а
 * человек в этот момент смотрит на список и должен видеть правду.
 */

const ACCEPT = '.jpg,.jpeg,.png,.webp,.pdf';

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

export function DocumentFilesPanel({
  documentId,
  files,
}: {
  documentId: number;
  files: DocumentFileItem[];
}) {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);

  async function onPick(event: React.ChangeEvent<HTMLInputElement>) {
    const picked = Array.from(event.target.files ?? []);
    // Сбрасываем input сразу: без этого повторный выбор ТОГО ЖЕ файла не даёт
    // события change, и человек жмёт, а ничего не происходит.
    if (inputRef.current) inputRef.current.value = '';
    if (picked.length === 0) return;

    if (files.length + picked.length > MAX_FILES_PER_DOCUMENT) {
      toast.error(`Больше ${MAX_FILES_PER_DOCUMENT} файлов на документ нельзя`);
      return;
    }

    setBusy(true);
    try {
      // Пакетная загрузка — в отдельном модуле (`lib/documents/upload.ts`):
      // правило «неудача одного файла не отменяет остальные» проверяется гейтом.
      // Здесь только то, что знает браузер: как поднять запрос и что показать.
      const { uploaded, errors } = await uploadFilesInBatch(
        picked,
        async (file) => {
          const body = new FormData();
          body.append('file', file);
          const res = await fetch(`/api/documents/${documentId}/files`, { method: 'POST', body });
          if (res.ok) return { ok: true };
          const payload = (await res.json().catch(() => null)) as { message?: string } | null;
          return { ok: false, message: payload?.message ?? 'не удалось загрузить' };
        },
        (done, total) => setProgress({ done, total }),
      );

      // Сообщаем и про успех, и про отказ: молчаливая частичная загрузка —
      // худший исход, человек уходит с мыслью, что всё на месте.
      if (uploaded > 0) toast.success(`Загружено файлов: ${uploaded}`);
      for (const error of errors.slice(0, 3)) toast.error(error);
      if (errors.length > 3) toast.error(`…и ещё ${errors.length - 3}`);
      router.refresh();
    } finally {
      // `finally`, а не хвост функции: оборванная связь бросает исключение из
      // запроса, и без этого панель оставалась бы в состоянии «загружаю»
      // навсегда — кнопки мертвы, повторить нельзя.
      setProgress(null);
      setBusy(false);
    }
  }

  async function remove(fileId: number) {
    setBusy(true);
    try {
      const res = await fetch(`/api/documents/${documentId}/files/${fileId}`, { method: 'DELETE' });
      if (!res.ok) {
        const payload = (await res.json().catch(() => null)) as { message?: string } | null;
        toast.error(payload?.message ?? 'Не удалось удалить файл');
        return;
      }
      toast.success('Файл удалён');
      router.refresh();
    } catch {
      // Обрыв связи — не «файл не удалился по другой причине»: сообщаем честно.
      // Без этого catch исключение уходило наружу, `setBusy(false)` не
      // выполнялся, и панель залипала в состоянии «занято» — ни удалить, ни
      // выбрать файл больше нельзя.
      toast.error('Не удалось удалить файл — нет связи с сервером');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Файлы</CardTitle>
        <CardDescription>
          Сканы и электронные копии: JPG, PNG, WEBP, PDF, до 10 МБ каждый, не больше{' '}
          {MAX_FILES_PER_DOCUMENT} на документ. Можно выбрать сразу несколько — многостраничный документ
          кладите страницами.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <Input
            ref={inputRef}
            id={`files-${documentId}`}
            type="file"
            accept={ACCEPT}
            multiple
            disabled={busy}
            onChange={onPick}
            className="sm:max-w-sm"
          />
          <span className="text-sm text-muted-foreground">
            {progress
              ? `Загрузка ${progress.done + 1} из ${progress.total}…`
              : `Прикреплено: ${files.length}`}
          </span>
        </div>

        {files.length === 0 ? (
          <p className="text-sm text-muted-foreground">Файлов пока нет.</p>
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2">
            {files.map((file, index) => (
              <li key={file.id} className="flex items-center gap-3 rounded-lg border p-2">
                <a
                  href={`/api/documents/${documentId}/files/${file.id}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="shrink-0"
                  title="Открыть"
                >
                  {file.isImage ? (
                    // Приватный файл за авторизованным роутом — оптимизатор
                    // next/image до него не доберётся (у него нет сессии).
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={`/api/documents/${documentId}/files/${file.id}`}
                      alt={file.originalName || `Файл ${index + 1}`}
                      loading="lazy"
                      className="h-12 w-12 rounded border object-cover"
                    />
                  ) : (
                    <span className="flex h-12 w-12 items-center justify-center rounded border">
                      <FileText className="h-5 w-5 text-muted-foreground" />
                    </span>
                  )}
                </a>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">
                    {file.originalName || `Файл ${index + 1}`}
                  </p>
                  <p className="text-xs text-muted-foreground">{humanSize(file.sizeBytes)}</p>
                </div>
                <ConfirmDialog
                  title="Удалить файл?"
                  description="Файл будет стёрт с диска. Действие необратимо."
                  onConfirm={() => remove(file.id)}
                  trigger={
                    <Button size="icon" variant="ghost" title="Удалить" disabled={busy}>
                      <Trash2 className="h-4 w-4 text-destructive" />
                    </Button>
                  }
                />
              </li>
            ))}
          </ul>
        )}

        <Button
          type="button"
          variant="outline"
          size="sm"
          className="w-fit"
          disabled={busy}
          onClick={() => inputRef.current?.click()}
        >
          <Upload className="mr-1 h-4 w-4" /> Выбрать файлы
        </Button>
      </CardContent>
    </Card>
  );
}
