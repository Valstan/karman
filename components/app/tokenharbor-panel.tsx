'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  copyTokenHarborKeyAction,
  createTokenHarborAccountAction,
  createTokenHarborAccountsAction,
  releaseTokenHarborAccountAction,
} from '@/lib/actions/tokenharbor';
import type { TokenHarborAccountView } from '@/lib/services/tokenharbor';

const MSK_FORMAT = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

function formatMoscow(value: string | null): string {
  if (!value) return '—';
  return MSK_FORMAT.format(new Date(value));
}

function isAvailable(availableAt: string | null, now: Date): boolean {
  return !availableAt || new Date(availableAt).getTime() <= now.getTime();
}

function remainingText(availableAt: string, now: Date): string {
  const ms = new Date(availableAt).getTime() - now.getTime();
  if (ms <= 0) return '';
  const totalMinutes = Math.ceil(ms / 60_000);
  const days = Math.floor(totalMinutes / 1_440);
  const hours = Math.floor((totalMinutes % 1_440) / 60);
  const minutes = totalMinutes % 60;
  return [days ? `${days} д` : '', hours ? `${hours} ч` : '', `${minutes} мин`]
    .filter(Boolean)
    .join(' ');
}

export function TokenHarborPanel({
  accounts,
  serverNow,
}: {
  accounts: TokenHarborAccountView[];
  serverNow: string;
}) {
  const router = useRouter();
  const [now, setNow] = useState(() => new Date(serverNow));
  const [name, setName] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [adding, setAdding] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [copyingId, setCopyingId] = useState<number | null>(null);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchText, setBatchText] = useState('');
  const [batchAdding, setBatchAdding] = useState(false);
  const [batchFailed, setBatchFailed] = useState<{ name: string; error: string }[]>([]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  async function addAccount(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAdding(true);
    const result = await createTokenHarborAccountAction({ name, apiKey });
    setAdding(false);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    setName('');
    setApiKey('');
    toast.success('Ключ добавлен в базу');
    setNow(new Date());
    router.refresh();
  }

  async function releaseKey(id: number) {
    setBusyId(id);
    const result = await releaseTokenHarborAccountAction(id);
    setBusyId(null);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    if (!result.data) return;
    setNow(new Date());
    toast.success('Лимит сброшен — ключ снова доступен');
    router.refresh();
  }

  async function addAccountsBatch(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBatchAdding(true);
    setBatchFailed([]);
    const result = await createTokenHarborAccountsAction({ text: batchText });
    setBatchAdding(false);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    if (!result.data) return;
    const { added, failed } = result.data;
    if (added > 0) {
      toast.success(`Добавлено аккаунтов: ${added}`);
      setNow(new Date());
      router.refresh();
    }
    if (failed.length > 0) {
      setBatchFailed(failed);
      toast.error(`Не добавлено: ${failed.length}`);
    }
    setBatchText('');
    if (failed.length === 0) setBatchOpen(false);
  }

  async function copyKey(id: number) {
    setCopyingId(id);
    const result = await copyTokenHarborKeyAction(id);
    if (!result.ok) {
      setCopyingId(null);
      toast.error(result.error);
      return;
    }
    if (!result.data) {
      setCopyingId(null);
      return;
    }
    try {
      await navigator.clipboard.writeText(result.data.apiKey);
    } catch {
      // Копирование не удалось — возвращаем лимит, чтобы ключ не сгорел.
      const undo = await releaseTokenHarborAccountAction(id);
      setCopyingId(null);
      setNow(new Date());
      router.refresh();
      toast.error(
        undo.ok
          ? 'Не удалось скопировать ключ — лимит не списан'
          : 'Не удалось скопировать ключ, а лимит уже отмечен. Нажмите «Освободить»',
      );
      return;
    }
    setCopyingId(null);
    setNow(new Date());
    toast.success(`Ключ скопирован и закрыт до ${formatMoscow(result.data.availableAt)} (МСК)`);
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-6">
      <section className="rounded-lg border p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">Добавить аккаунт</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Название — для списка. API-ключ хранится в базе только в зашифрованном виде.
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            onClick={() => setBatchOpen((open) => !open)}
          >
            {batchOpen ? 'Скрыть список' : 'Добавить списком'}
          </Button>
        </div>
        <form onSubmit={addAccount} className="mt-4 grid gap-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
          <div className="grid gap-2">
            <Label htmlFor="tokenharbor-name">Название ключа</Label>
            <Input
              id="tokenharbor-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Например, основной"
              autoComplete="off"
              required
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="tokenharbor-key">API-ключ</Label>
            <Input
              id="tokenharbor-key"
              type="password"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              placeholder="Вставьте ключ TokenHarbor"
              autoComplete="off"
              required
            />
          </div>
          <Button type="submit" disabled={adding || batchAdding}>
            {adding ? 'Добавляю…' : 'Добавить в базу'}
          </Button>
        </form>

        {batchOpen && (
          <form onSubmit={addAccountsBatch} className="mt-4 flex flex-col gap-3 rounded-md border border-dashed p-3">
            <div className="grid gap-2">
              <Label htmlFor="tokenharbor-batch">Список аккаунтов</Label>
              <Textarea
                id="tokenharbor-batch"
                value={batchText}
                onChange={(event) => setBatchText(event.target.value)}
                placeholder={'основной\nthk_live_…\n\nрезервный\nthk_live_…'}
                rows={8}
                autoComplete="off"
                spellCheck={false}
                className="font-mono"
                required
              />
              <p className="text-xs text-muted-foreground">
                Каждый аккаунт — две строки: название, затем API-ключ. Аккаунты разделяйте пустой
                строкой. Уже существующие названия будут пропущены.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" disabled={batchAdding || adding}>
                {batchAdding ? 'Добавляю…' : 'Добавить все'}
              </Button>
              <Button
                type="button"
                variant="ghost"
                disabled={batchAdding}
                onClick={() => {
                  setBatchText('');
                  setBatchFailed([]);
                }}
              >
                Очистить
              </Button>
            </div>
            {batchFailed.length > 0 && (
              <ul className="list-disc pl-5 text-sm text-red-600">
                {batchFailed.map((item) => (
                  <li key={item.name}>
                    {item.name}: {item.error}
                  </li>
                ))}
              </ul>
            )}
          </form>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <div>
          <h2 className="text-lg font-semibold">Аккаунты</h2>
          <p className="text-sm text-muted-foreground">
            «Скопировать ключ» сразу закрывает его на 7 суток + 1 час буфера. «Освободить»
            снимает лимит досрочно.
          </p>
        </div>

        {accounts.length === 0 ? (
          <p className="rounded-lg border border-dashed p-6 text-sm text-muted-foreground">
            В базе пока нет аккаунтов TokenHarbor.
          </p>
        ) : (
          <div className="flex flex-col gap-3">
            {accounts.map((account) => {
              const available = isAvailable(account.availableAt, now);
              return (
                <article
                  key={account.id}
                  className="rounded-lg border p-4"
                >
                  <div className="flex flex-wrap items-start gap-x-4 gap-y-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="truncate font-medium">{account.name}</h3>
                        <span
                          className={
                            available
                              ? 'rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-800'
                              : 'rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800'
                          }
                        >
                          {available ? 'Свободен' : 'Занят'}
                        </span>
                      </div>
                      <p className="mt-2 text-sm text-muted-foreground">
                        {account.usedAt
                          ? `Последнее использование: ${formatMoscow(account.usedAt)} (МСК)`
                          : 'Ещё не использовался'}
                      </p>
                      <p className="mt-1 text-sm">
                        {available ? (
                          <span className="text-emerald-700">Доступен для использования сейчас</span>
                        ) : (
                          <span className="text-amber-800">
                            Освободится: {formatMoscow(account.availableAt)} (МСК) — через{' '}
                            {remainingText(account.availableAt!, now)}
                          </span>
                        )}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!available || copyingId === account.id || busyId === account.id}
                        onClick={() => copyKey(account.id)}
                        title={
                          available
                            ? 'Скопировать API-ключ — он сразу закроется на 7 суток + 1 час'
                            : `Ключ будет доступен ${formatMoscow(account.availableAt)} (МСК)`
                        }
                      >
                        {copyingId === account.id ? 'Копирую…' : 'Скопировать ключ'}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        disabled={available || busyId === account.id || copyingId === account.id}
                        onClick={() => releaseKey(account.id)}
                        title={
                          available
                            ? 'Ключ и так свободен'
                            : 'Сбросить лимит и открыть ключ сейчас'
                        }
                      >
                        {busyId === account.id ? 'Освобождаю…' : 'Освободить'}
                      </Button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
