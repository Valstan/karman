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
  copyTokenHarborPasswordAction,
  createTokenHarborAccountAction,
  createTokenHarborAccountsAction,
  releaseTokenHarborAccountAction,
  saveTokenHarborPasswordAction,
} from '@/lib/actions/tokenharbor';
import type {
  TokenHarborAccountView,
  TokenHarborProjectStat,
} from '@/lib/services/tokenharbor';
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
  windowStartedAt?: string | null;
  windowEndsAt?: string | null;
  project?: string | null;
};

type CopyReceipt = {
  name: string;
  usedAt: string;
  windowStartedAt: string;
  windowEndsAt: string;
  project: string | null;
  windowStarted: boolean;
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

function isWindowActive(windowEndsAt: string | null, now: Date): boolean {
  if (!windowEndsAt) return false;
  return new Date(windowEndsAt).getTime() > now.getTime();
}

function isExhausted(account: TokenHarborAccountView, now: Date): boolean {
  const marked =
    account.allowanceExhausted === true ||
    (account.allowanceUsedPct !== null && account.allowanceUsedPct >= 100);
  if (!marked) return false;
  if (!account.allowanceResetAt) return true;
  return new Date(account.allowanceResetAt).getTime() > now.getTime();
}

function remainingText(target: string, now: Date): string {
  const ms = new Date(target).getTime() - now.getTime();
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
    const aExhausted = isExhausted(a, now) ? 1 : 0;
    const bExhausted = isExhausted(b, now) ? 1 : 0;
    if (aExhausted !== bExhausted) return aExhausted - bExhausted;
    const aWindow = isWindowActive(a.windowEndsAt, now) ? 0 : 1;
    const bWindow = isWindowActive(b.windowEndsAt, now) ? 0 : 1;
    if (aWindow !== bWindow) return aWindow - bWindow;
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

/** Полоска остатка: использованное залито тёмным, неиспользованное — светлое. */
function AllowanceBar({
  account,
  now,
}: {
  account: TokenHarborAccountView;
  now: Date;
}) {
  const used = account.allowanceUsedPct;
  const exhausted = isExhausted(account, now);

  if (used === null) {
    return (
      <div className="mt-2 text-sm text-muted-foreground">
        {exhausted ? (
          <span>Лимит исчерпан — мониторинг остановлен до сброса или новой активации.</span>
        ) : account.allowanceError ? (
          <span className="text-red-600">
            Остаток не проверен: {account.allowanceError}
            {account.allowanceErrorAt
              ? ` (${formatMoscow(account.allowanceErrorAt)} МСК)`
              : ''}
          </span>
        ) : account.allowancePlan ? (
          `Остаток: ${account.allowancePlan}`
        ) : (
          'Остаток ещё не проверялся'
        )}
      </div>
    );
  }

  const remaining = Math.max(0, 100 - used);
  return (
    <div className="mt-2">
      <div className="flex items-center justify-between gap-3 text-xs">
        <span className="font-medium">Использовано {used}%</span>
        <span className="text-muted-foreground">Осталось {remaining}%</span>
      </div>
      <div
        role="progressbar"
        aria-valuenow={used}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={`Использовано ${used}% бесплатного лимита`}
        className="mt-1 h-2 w-full overflow-hidden rounded-full bg-muted"
      >
        <div
          className="h-full rounded-full bg-foreground transition-[width] duration-300 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none"
          style={{ width: `${Math.min(100, Math.max(0, used))}%` }}
        />
      </div>
      <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          {account.allowancePlan ? `${account.allowancePlan} · ` : ''}
          {account.allowanceCheckedAt
            ? `проверка ${formatMoscow(account.allowanceCheckedAt)} (МСК)`
            : 'ещё не проверялось'}
        </span>
        {exhausted && (
          <span className="font-medium text-amber-800">Лимит исчерпан — проверка остановлена</span>
        )}
      </div>
      {account.allowanceError && !exhausted && (
        <p className="mt-1 text-xs text-red-600">
          Последняя проверка не удалась: {account.allowanceError}
          {account.allowanceErrorAt
            ? ` (${formatMoscow(account.allowanceErrorAt)} МСК)`
            : ''}
        </p>
      )}
    </div>
  );
}

export function TokenHarborPanel({
  accounts,
  serverNow,
  stats = [],
  passwordSet = false,
}: {
  accounts: TokenHarborAccountView[];
  serverNow: string;
  stats?: TokenHarborProjectStat[];
  passwordSet?: boolean;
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
  const [passwordInput, setPasswordInput] = useState('');
  const [passwordSaved, setPasswordSaved] = useState(false);
  const hasPassword = passwordSet || passwordSaved;
  const [savingPassword, setSavingPassword] = useState(false);
  const [copyingPassword, setCopyingPassword] = useState(false);
  const [projectDrafts, setProjectDrafts] = useState<Record<number, string>>(() =>
    Object.fromEntries(accounts.map((account) => [account.id, account.project ?? ''])),
  );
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
    return { ...account, ...local };
  });
  const sortedAccounts = sortAccounts(effectiveAccounts, now);
  const pinnedAccount =
    pinnedId === null ? null : (sortedAccounts.find((account) => account.id === pinnedId) ?? null);
  const orderedAccounts = pinnedAccount
    ? [pinnedAccount, ...sortedAccounts.filter((account) => account.id !== pinnedAccount.id)]
    : sortedAccounts;
  const activeAccounts = effectiveAccounts
    .filter((account) => isWindowActive(account.windowEndsAt, now))
    .sort((a, b) => {
      const aExhausted = isExhausted(a, now) ? 1 : 0;
      const bExhausted = isExhausted(b, now) ? 1 : 0;
      if (aExhausted !== bExhausted) return aExhausted - bExhausted;
      return new Date(a.windowEndsAt!).getTime() - new Date(b.windowEndsAt!).getTime();
    });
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
    toast.success('Занятость снята — ключ снова доступен для выдачи. Окно не сброшено');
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
    const project = projectDrafts[id] ?? account?.project ?? '';
    setCopyingId(id);
    const result = await copyTokenHarborKeyAction(id, project);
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
      // Окно уже отмечено на сервере; повторное копирование его не сбросит.
      setCopyingId(null);
      setLocalUses((previous) => ({
        ...previous,
        [id]: {
          usedAt: data.usedAt,
          availableAt: data.availableAt,
          windowStartedAt: data.windowStartedAt,
          windowEndsAt: data.windowEndsAt,
          project: data.project,
        },
      }));
      setProjectDrafts((previous) => ({ ...previous, [id]: data.project ?? '' }));
      setNow(new Date(data.usedAt));
      router.refresh();
      toast.error(
        'Ключ отмечен, но браузер не дал скопировать. Нажмите «Скопировать ключ» ещё раз — окно не сбросится',
      );
      return;
    }
    setLocalUses((previous) => ({
      ...previous,
      [id]: {
        usedAt: data.usedAt,
        availableAt: data.availableAt,
        windowStartedAt: data.windowStartedAt,
        windowEndsAt: data.windowEndsAt,
        project: data.project,
      },
    }));
    setProjectDrafts((previous) => ({ ...previous, [id]: data.project ?? '' }));
    setPinnedId(id);
    setPinUntil(new Date().getTime() + PIN_DURATION_MS);
    setCopyReceipt({
      name: account?.name ?? `#${id}`,
      usedAt: data.usedAt,
      windowStartedAt: data.windowStartedAt,
      windowEndsAt: data.windowEndsAt,
      project: data.project,
      windowStarted: data.windowStarted,
    });
    setReceiptOpen(true);
    setCopyingId(null);
    setNow(new Date(data.usedAt));
    router.refresh();
  }

  async function savePassword(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!passwordInput.trim()) {
      toast.error('Введите пароль');
      return;
    }
    setSavingPassword(true);
    const result = await saveTokenHarborPasswordAction({ password: passwordInput });
    setSavingPassword(false);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    setPasswordInput('');
    setPasswordSaved(true);
    toast.success('Пароль сохранён');
    router.refresh();
  }

  async function copyPassword() {
    if (copyingPassword) return;
    setCopyingPassword(true);
    const result = await copyTokenHarborPasswordAction();
    if (!result.ok) {
      setCopyingPassword(false);
      toast.error(result.error);
      return;
    }
    if (!result.data) {
      setCopyingPassword(false);
      return;
    }
    try {
      await navigator.clipboard.writeText(result.data.password);
      toast.success('Пароль скопирован');
    } catch {
      toast.error('Не удалось скопировать пароль в буфер');
    }
    setCopyingPassword(false);
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(320px,380px)] lg:items-start">
        <div className="order-1 flex min-w-0 flex-col gap-6 lg:order-none lg:col-start-2 lg:row-start-1">
          <section className="rounded-lg border p-4">
            <div>
              <h2 className="text-lg font-semibold">Общий пароль аккаунтов</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Один пароль для всех аккаунтов TokenHarbor. Хранится в базе только в
            зашифрованном виде.
          </p>
        </div>
        <form
          onSubmit={savePassword}
          autoComplete="off"
          className="mt-3 flex flex-col gap-3"
        >
          <div className="grid gap-2">
            <Label htmlFor="tokenharbor-password">Пароль</Label>
            <Input
              id="tokenharbor-password"
              type="password"
              value={passwordInput}
              onChange={(event) => setPasswordInput(event.target.value)}
              placeholder={
                hasPassword ? 'Введите новый пароль, чтобы заменить' : 'Введите общий пароль'
              }
              autoComplete="new-password"
              className="w-full"
            />
          </div>
          <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={savingPassword || !passwordInput.trim()}>
            {savingPassword ? 'Сохраняю…' : 'Сохранить пароль'}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={!hasPassword || copyingPassword}
            onClick={copyPassword}
            title={
              hasPassword
                ? 'Скопировать общий пароль аккаунтов в буфер'
                : 'Сначала сохраните пароль'
            }
          >
            {copyingPassword ? (
              <>
                <Loader2
                  className="animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
                Копирую…
              </>
            ) : (
              'Скопировать пароль'
            )}
          </Button>
          </div>
        </form>
        <p className="mt-2 text-xs text-muted-foreground">
          {hasPassword
            ? 'Пароль сохранён. Кнопка «Скопировать пароль» отдаёт его в буфер.'
            : 'Пароль ещё не задан.'}
        </p>
          </section>

          <section className="rounded-lg border p-4">
            {lastAdded && (
              <p
                role="status"
                aria-live="polite"
                className="mb-3 rounded-md border border-primary/20 bg-primary/5 px-3 py-2 text-sm"
              >
                Последний добавленный аккаунт:{' '}
                <span className="font-medium">«{lastAdded.name}»</span>.
              </p>
            )}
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
          className="mt-4 grid gap-4"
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
          <Button type="submit" disabled={adding || batchAdding} className="w-full">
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
        </div>

        <div className="order-2 flex min-w-0 flex-col gap-6 lg:order-none lg:col-start-1 lg:row-start-1 lg:row-span-2">
          <section className="flex flex-col gap-3">
            <div>
              <h2 className="text-lg font-semibold">Активированные аккаунты</h2>
          <p className="text-sm text-muted-foreground">
            Идёт отсчёт 7 суток + 1 час с первого копирования. Повторное копирование
            его не сбрасывает. Конец периода уточняется по времени сброса TokenHarbor.
          </p>
        </div>

        {activeAccounts.length === 0 ? (
          <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
            Сейчас нет аккаунтов с идущим окном. Первое копирование запустит отсчёт.
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {activeAccounts.map((account) => (
              <article key={account.id} className="rounded-lg border p-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="truncate font-medium">{account.name}</h3>
                      {account.project && (
                        <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
                          {account.project}
                        </span>
                      )}
                      {isExhausted(account, now) && (
                        <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">
                          Лимит исчерпан
                        </span>
                      )}
                      {account.allowanceInvalid && (
                        <span className="rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-800">
                          Ключ отклонён
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-sm text-muted-foreground">
                      Окно до {formatMoscow(account.windowEndsAt)} (МСК) — через{' '}
                      {remainingText(account.windowEndsAt!, now)}
                    </p>
                    <AllowanceBar account={account} now={now} />
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={copyingId !== null || busyId === account.id}
                    onClick={() => copyKey(account.id)}
                    title="Скопировать ключ. Окно 7 суток + 1 час уже идёт и не сбрасывается"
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
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <div>
          <h2 className="text-lg font-semibold">Аккаунты</h2>
          <p className="text-sm text-muted-foreground">
            «Скопировать ключ» доступна всегда: первое копирование запускает окно 7
            суток + 1 час, повторное — продолжает его. «Освободить» снимает
            занятость для других проектов, но окно не сбрасывает. Остаток
            бесплатного лимита TokenHarbor проверяется раз в 5 минут только у
            активированных аккаунтов с неисчерпанным лимитом; исчерпанные не
            опрашиваются до сброса или новой активации.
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
              const windowActive = isWindowActive(account.windowEndsAt, now);
              const exhausted = isExhausted(account, now);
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
                    <div className="min-w-0 flex-1">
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
                        {windowActive && (
                          <span className="rounded-full bg-sky-100 px-2 py-0.5 text-xs font-medium text-sky-800">
                            В окне 7 суток
                          </span>
                        )}
                        {exhausted && (
                          <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">
                            Лимит исчерпан
                          </span>
                        )}
                        {account.allowanceInvalid && (
                          <span className="rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-800">
                            Ключ отклонён
                          </span>
                        )}
                        {pinned && (
                          <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
                            Забран сейчас
                          </span>
                        )}
                      </div>
                      <p className="mt-2 text-sm text-muted-foreground">
                        Проект:{' '}
                        <span className="font-medium text-foreground">
                          {account.project ?? 'не указан'}
                        </span>
                      </p>
                      <p className="mt-1 text-sm text-muted-foreground">
                        {account.usedAt
                          ? `Последнее копирование: ${formatMoscow(account.usedAt)} (МСК)`
                          : 'Ещё не использовался'}
                      </p>
                      <p className="mt-1 text-sm">
                        {windowActive ? (
                          <span className="text-sky-800">
                            Окно 7 суток + 1 час: до {formatMoscow(account.windowEndsAt)} (МСК) —
                            через {remainingText(account.windowEndsAt!, now)}
                          </span>
                        ) : account.windowEndsAt ? (
                          <span className="text-muted-foreground">
                            Окно истекло {formatMoscow(account.windowEndsAt)} (МСК) — следующее
                            копирование запустит новое
                          </span>
                        ) : (
                          <span className="text-muted-foreground">
                            Окно не запущено — первое копирование запустит 7 суток + 1 час
                          </span>
                        )}
                      </p>
                      {account.allowanceResetAt && (
                        <p className="mt-1 text-sm text-muted-foreground">
                          Сброс лимита TokenHarbor:{' '}
                          {formatMoscow(account.allowanceResetAt)} (МСК)
                          {new Date(account.allowanceResetAt).getTime() > now.getTime()
                            ? ` — через ${remainingText(account.allowanceResetAt, now)}`
                            : ' — уже прошёл, ждём обновления'}
                        </p>
                      )}
                      <AllowanceBar account={account} now={now} />
                      <div className="mt-3 grid gap-2 sm:max-w-sm">
                        <Label htmlFor={`tokenharbor-project-${account.id}`}>
                          Проект активации
                        </Label>
                        <Input
                          id={`tokenharbor-project-${account.id}`}
                          value={projectDrafts[account.id] ?? account.project ?? ''}
                          onChange={(event) =>
                            setProjectDrafts((previous) => ({
                              ...previous,
                              [account.id]: event.target.value,
                            }))
                          }
                          placeholder="сарафан, матрица РМЗ…"
                          autoComplete="off"
                          maxLength={120}
                        />
                        <p className="text-xs text-muted-foreground">
                          Сохраняется при нажатии «Скопировать ключ».
                        </p>
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-w-40 transition-[transform,background-color,color,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"
                        disabled={copyingId !== null || busyId === account.id}
                        onClick={() => copyKey(account.id)}
                        title="Скопировать API-ключ. Окно 7 суток + 1 час не сбрасывается, если уже идёт"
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
                            : 'Снять занятость для других проектов. Окно 7 суток + 1 час не сбрасывается'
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

        <div className="order-3 flex min-w-0 flex-col gap-6 lg:order-none lg:col-start-2 lg:row-start-2">
          <section className="flex flex-col gap-3">
            <div>
              <h2 className="text-lg font-semibold">Статистика по проектам</h2>
          <p className="text-sm text-muted-foreground">
            Для каких проектов аккаунты активировали чаще всего и сколько аккаунтов
            сейчас в идущем окне.
          </p>
        </div>
        {stats.length === 0 ? (
          <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
            Пока нет активаций с указанным проектом.
          </p>
        ) : (
          <ul className="divide-y overflow-hidden rounded-lg border">
            {stats.map((stat) => (
              <li
                key={stat.project}
                className="flex flex-wrap items-start justify-between gap-2 px-3 py-2"
              >
                <div className="min-w-0">
                  <p className="truncate font-medium">{stat.project}</p>
                  {stat.lastActivatedAt && (
                    <p className="text-xs text-muted-foreground">
                      последняя: {formatMoscow(stat.lastActivatedAt)} (МСК)
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <span className="rounded-full bg-muted px-2 py-0.5 text-xs tabular-nums">
                    активаций: {stat.activations}
                  </span>
                  <span className="rounded-full bg-muted px-2 py-0.5 text-xs tabular-nums">
                    сейчас в окне: {stat.active}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
          </section>
        </div>
      </div>

      <Dialog open={receiptOpen} onOpenChange={setReceiptOpen}>
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>Ключ скопирован</DialogTitle>
            <DialogDescription>
              {copyReceipt && (
                <>
                  Ключ «{copyReceipt.name}» скопирован {formatMoscow(copyReceipt.usedAt)} (МСК).{' '}
                  {copyReceipt.windowStarted
                    ? `Запущено окно 7 суток + 1 час: с ${formatMoscow(copyReceipt.windowStartedAt)} до `
                    : 'Окно 7 суток + 1 час уже идёт: до '}
                  {formatMoscow(copyReceipt.windowEndsAt)} (МСК). Повторное копирование
                  отсчёт не сбрасывает.
                  {copyReceipt.project ? ` Проект: ${copyReceipt.project}.` : ''}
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
