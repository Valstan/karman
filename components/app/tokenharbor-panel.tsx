'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  createTokenHarborAccountAction,
  getTokenHarborKeyAction,
  markTokenHarborUsedAction,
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

  async function markUsed(id: number) {
    setBusyId(id);
    const result = await markTokenHarborUsedAction(id);
    setBusyId(null);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    if (!result.data) return;
    setNow(new Date());
    toast.success(`Ключ закрыт до ${formatMoscow(result.data.availableAt)} (МСК)`);
    router.refresh();
  }

  async function copyKey(id: number) {
    setCopyingId(id);
    const result = await getTokenHarborKeyAction(id);
    setCopyingId(null);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    if (!result.data) return;
    try {
      await navigator.clipboard.writeText(result.data.apiKey);
      toast.success('Ключ скопирован');
    } catch {
      toast.error('Не удалось скопировать ключ — проверьте доступ к буферу обмена');
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <section className="rounded-lg border p-4">
        <h2 className="text-lg font-semibold">Добавить аккаунт</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Название — для списка. API-ключ хранится в базе только в зашифрованном виде.
        </p>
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
          <Button type="submit" disabled={adding}>
            {adding ? 'Добавляю…' : 'Добавить в базу'}
          </Button>
        </form>
      </section>

      <section className="flex flex-col gap-3">
        <div>
          <h2 className="text-lg font-semibold">Аккаунты</h2>
          <p className="text-sm text-muted-foreground">
            «Отметить использование» закрывает ключ на 7 суток + 1 час буфера. До этого
            момента копирование недоступно.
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
                  <div className="flex flex-wrap items-start justify-between gap-3">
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
                        disabled={!available || copyingId === account.id}
                        onClick={() => copyKey(account.id)}
                        title={
                          available
                            ? 'Скопировать API-ключ'
                            : `Ключ будет доступен ${formatMoscow(account.availableAt)} (МСК)`
                        }
                      >
                        {copyingId === account.id ? 'Копирую…' : 'Скопировать ключ'}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        disabled={!available || busyId === account.id}
                        onClick={() => markUsed(account.id)}
                      >
                        {busyId === account.id ? 'Отмечаю…' : 'Отметить использование'}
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
