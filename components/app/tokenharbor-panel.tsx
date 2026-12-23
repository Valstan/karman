'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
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
import { cn } from '@/lib/utils';

const MSK_FORMAT = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

/** Сколько карточка только что забранного ключа держится наверху списка. */
const PIN_DURATION_MS = 60_000;

type LocalUse = {
  usedAt: string;
  availableAt: string | null;
};

type CopyReceipt = {
  name: string;
  usedAt: string;
  availableAt: string;
};

function formatMoscow(value: string | null): string {
  if (!value) return '—';
  return MSK_FORMAT.format(new Date(value));
}

function isAvailable(availableAt: string | null, now: Date | number): boolean {
  if (!availableAt) return true;
  const nowMs = typeof now === 'number' ? now : now.getTime();
  return new Date(availableAt).getTime() <= nowMs;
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

/** Тот же порядок, что на сервере: свободные сверху, затем ближайшие к освобождению. */
function sortAccounts(
  accounts: TokenHarborAccountView[],
  now: Date,
): TokenHarborAccountView[] {
  const nowMs = now.getTime();
  return [...accounts].sort((a, b) => {
    const aFree = isAvailable(a.availableAt, nowMs) ? 0 : 1;
    const bFree = isAvailable(b.availableAt, nowMs) ? 0 : 1;
    if (aFree !== bFree) return aFree - bFree;
    const aAt = a.availableAt ? new Date(a.availableAt).getTime() : 0;
    const bAt = b.availableAt ? new Date(b.availableAt).getTime() : 0;
    if (aAt !== bAt) return aAt - bAt;
    return a.name.localeCompare(b.name, 'ru');
  });
}

function latestTakenAccount(
  accounts: TokenHarborAccountView[],
): TokenHarborAccountView | null {
  return accounts.reduce<TokenHarborAccountView | null>((latest, account) => {
    if (!account.usedAt) return latest;
    if (!latest?.usedAt) return account;
    return new Date(account.usedAt).getTime() > new Date(latest.usedAt).getTime()
      ? account
      : latest;
  }, null);
}

/** Последний добавленный аккаунт — свежий по createdAt, при равенстве — с большим id. */
function latestCreatedAccount(
  accounts: TokenHarborAccountView[],
): TokenHarborAccountView | null {
  return accounts.reduce<TokenHarborAccountView | null>((latest, account) => {
    if (!latest) return account;
    const diff =
      new Date(account.createdAt).getTime() - new Date(latest.createdAt).getTime();
    if (diff > 0) return account;
    if (diff < 0) return latest;
    return account.id > latest.id ? account : latest;
  }, null);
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
  const [localUses, setLocalUses] = useState<Record<number, LocalUse>>({});
  const [pinnedId, setPinnedId] = useState<number | null>(null);
  const [pinUntil, setPinUntil] = useState<number | null>(null);
  const [copyReceipt, setCopyReceipt] = useState<CopyReceipt | null>(null);
  const [receiptOpen, setReceiptOpen] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const previousTops = useRef(new Map<number, number>());
  const addFormRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (pinnedId === null || pinUntil === null) return;
    const timer = window.setTimeout(() => {
      setPinnedId(null);
      setPinUntil(null);
    }, Math.max(0, pinUntil - Date.now()));
    return () => window.clearTimeout(timer);
  }, [pinnedId, pinUntil]);

  /**
   * FLIP для списка: карточка, закреплённая наверху, через минуту плавно
   * уезжает на своё место, а остальные поднимаются. Без библиотеки: читаем
   * позиции до перестановки (из прошлого рендера) и анимируем transform.
   */
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const containerTop = list.getBoundingClientRect().top;
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const nextTops = new Map<number, number>();
    for (const node of list.querySelectorAll<HTMLElement>('[data-account-id]')) {
      const id = Number(node.dataset.accountId);
      if (!Number.isFinite(id)) continue;
      const top = node.getBoundingClientRect().top - containerTop;
      nextTops.set(id, top);
      const previousTop = previousTops.current.get(id);
      if (reduceMotion || previousTop === undefined) continue;
      const deltaY = previousTop - top;
      if (Math.abs(deltaY) < 1) continue;
      node.animate(
        [{ transform: `translateY(${deltaY}px)` }, { transform: 'translateY(0)' }],
        { duration: 280, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' },
      );
    }
    previousTops.current = nextTops;
  });

  const effectiveAccounts = accounts.map((account) => {
    const local = localUses[account.id];
    if (!local) return account;
    const serverUsedAt = account.usedAt ? new Date(account.usedAt).getTime() : 0;
    const localUsedAt = new Date(local.usedAt).getTime();
    return localUsedAt > serverUsedAt ? { ...account, ...local } : account;
  });
  const sortedAccounts = sortAccounts(effectiveAccounts, now);
  const pinnedAccount =
    pinnedId === null ? null : (sortedAccounts.find((account) => account.id === pinnedId) ?? null);
  const orderedAccounts = pinnedAccount
    ? [pinnedAccount, ...sortedAccounts.filter((account) => account.id !== pinnedAccount.id)]
    : sortedAccounts;
  const lastTaken = latestTakenAccount(effectiveAccounts);
  const lastAdded = latestCreatedAccount(accounts);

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
    // Сбрасываем и нативную форму: браузерный менеджер паролей может вернуть
    // значения в поля уже после того, как React очистил состояние.
    addFormRef.current?.reset();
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
    setLocalUses((previous) => {
      const local = previous[id];
      if (!local) return previous;
      return { ...previous, [id]: { ...local, availableAt: null } };
    });
    if (pinnedId === id) {
      setPinnedId(null);
      setPinUntil(null);
    }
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
    if (copyingId !== null) return;
    const account = effectiveAccounts.find((item) => item.id === id);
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
    const data = result.data;
    try {
      await navigator.clipboard.writeText(data.apiKey);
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
    setLocalUses((previous) => ({
      ...previous,
      [id]: { usedAt: data.usedAt, availableAt: data.availableAt },
    }));
    setPinnedId(id);
    setPinUntil(new Date().getTime() + PIN_DURATION_MS);
    setCopyReceipt({
      name: account?.name ?? `#${id}`,
      usedAt: data.usedAt,
      availableAt: data.availableAt,
    });
    setReceiptOpen(true);
    setCopyingId(null);
    setNow(new Date(data.usedAt));
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-6">
      {lastAdded && (
        <p
          role="status"
          aria-live="polite"
          className="rounded-md border border-primary/20 bg-primary/5 px-3 py-2 text-sm"
        >
          Последний добавленный аккаунт:{' '}
          <span className="font-medium">«{lastAdded.name}»</span>.
        </p>
      )}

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
        <form
          ref={addFormRef}
          onSubmit={addAccount}
          autoComplete="off"
          className="mt-4 grid gap-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
        >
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
              autoComplete="new-password"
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

        {lastTaken?.usedAt && (
          <p
            role="status"
            aria-live="polite"
            className="rounded-md border border-primary/20 bg-primary/5 px-3 py-2 text-sm"
          >
            Последним забран ключ{' '}
            <span className="font-medium">«{lastTaken.name}»</span> —{' '}
            {formatMoscow(lastTaken.usedAt)} (МСК).
          </p>
        )}

        {accounts.length === 0 ? (
          <p className="rounded-lg border border-dashed p-6 text-sm text-muted-foreground">
            В базе пока нет аккаунтов TokenHarbor.
          </p>
        ) : (
          <div ref={listRef} className="flex flex-col gap-3">
            {orderedAccounts.map((account) => {
              const available = isAvailable(account.availableAt, now);
              const pinned = pinnedId === account.id;
              return (
                <article
                  key={account.id}
                  data-account-id={account.id}
                  className={cn(
                    'rounded-lg border p-4 transition-[border-color,box-shadow] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)]',
                    pinned && 'border-primary/60 shadow-md',
                  )}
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
                        {pinned && (
                          <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
                            Забран сейчас
                          </span>
                        )}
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
                        className="min-w-40 transition-[transform,background-color,color,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"
                        disabled={!available || copyingId !== null || busyId === account.id}
                        onClick={() => copyKey(account.id)}
                        title={
                          available
                            ? 'Скопировать API-ключ — он сразу закроется на 7 суток + 1 час'
                            : `Ключ будет доступен ${formatMoscow(account.availableAt)} (МСК)`
                        }
                      >
                        {copyingId === account.id ? (
                          <>
                            <Loader2
                              className="animate-spin motion-reduce:animate-none"
                              aria-hidden="true"
                            />
                            Копирую…
                          </>
                        ) : (
                          'Скопировать ключ'
                        )}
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

      <Dialog open={receiptOpen} onOpenChange={setReceiptOpen}>
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>Ключ скопирован и активирован</DialogTitle>
            <DialogDescription>
              {copyReceipt && (
                <>
                  Ключ «{copyReceipt.name}» скопирован и активирован{' '}
                  {formatMoscow(copyReceipt.usedAt)} (МСК). Он закрыт до{' '}
                  {formatMoscow(copyReceipt.availableAt)} (МСК) — до этого времени взять
                  его снова нельзя.
                </>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button">Закрыть</Button>
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
