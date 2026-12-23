'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ConfirmDialog } from '@/components/app/confirm-dialog';
import { TokenHarborFormDialog } from '@/components/app/tokenharbor-form-dialog';
import {
  checkAllTokenHarborAccountsAction,
  checkTokenHarborAccountAction,
  deleteTokenHarborAccountAction,
} from '@/lib/actions/tokenharbor';
import { formatMoscowInstant } from '@/lib/moscow';
import { cn } from '@/lib/utils';
import type { TokenHarborAccountItem } from '@/lib/services/tokenharbor';

function statusView(account: TokenHarborAccountItem): {
  label: string;
  variant: 'default' | 'secondary' | 'destructive' | 'outline';
} {
  if (account.state === 'disabled') return { label: 'отключён', variant: 'outline' };
  if (account.state === 'invalid') {
    return { label: 'ключ недействителен', variant: 'destructive' };
  }
  if (account.state === 'exhausted') {
    return { label: 'лимит исчерпан', variant: 'destructive' };
  }
  if (account.leaseActive) return { label: 'занят', variant: 'secondary' };
  return { label: 'свободен', variant: 'default' };
}

function UsageBar({ pct }: { pct: number }) {
  const safe = Math.max(0, Math.min(100, Math.round(pct)));
  return (
    <div className="flex items-center gap-2">
      <div className="h-2 w-20 overflow-hidden rounded-full bg-muted">
        <div
          className={cn(
            'h-full rounded-full',
            safe >= 100 ? 'bg-destructive' : 'bg-primary',
          )}
          style={{ width: `${safe}%` }}
        />
      </div>
      <span className="text-xs tabular-nums">{safe}%</span>
    </div>
  );
}

/**
 * Панель пула TokenHarbor: список аккаунтов (без значений ключей), проверка
 * лимитов, удаление и памятка машинного контракта. Ключи в компонент не
 * попадают вовсе — только `keyHint`.
 */
export function TokenHarborPanel({ accounts }: { accounts: TokenHarborAccountItem[] }) {
  const router = useRouter();
  const [checkingId, setCheckingId] = useState<number | null>(null);
  const [checkingAll, setCheckingAll] = useState(false);

  async function checkOne(id: number) {
    setCheckingId(id);
    try {
      const result = await checkTokenHarborAccountAction(id);
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      const data = result.data;
      if (!data) {
        toast.error('Не удалось проверить ключ');
        return;
      }
      if (!data.ok) {
        toast.error(data.error ?? 'Не удалось проверить ключ');
      } else if (data.state === 'invalid') {
        toast.error('Ключ недействителен');
      } else if (data.state === 'exhausted') {
        toast.warning('Лимит исчерпан');
      } else if (data.state === 'disabled') {
        toast.info('Аккаунт отключён');
      } else {
        toast.success('Ключ активен');
      }
      router.refresh();
    } finally {
      setCheckingId(null);
    }
  }

  async function checkAll() {
    setCheckingAll(true);
    try {
      const result = await checkAllTokenHarborAccountsAction();
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      const summary = result.data;
      if (!summary) return;
      toast.success(
        `Проверено ${summary.checked}: свободно ${summary.active}, лимит ${summary.exhausted}, недействительных ${summary.invalid}, ошибок ${summary.errors}`,
      );
      router.refresh();
    } finally {
      setCheckingAll(false);
    }
  }

  async function remove(id: number) {
    const result = await deleteTokenHarborAccountAction(id);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    toast.success('Аккаунт TokenHarbor удалён');
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-2">
        <TokenHarborFormDialog trigger={<Button>Добавить аккаунт</Button>} />
        <Button
          variant="outline"
          onClick={checkAll}
          disabled={checkingAll || accounts.length === 0}
        >
          {checkingAll ? 'Проверка…' : 'Проверить все'}
        </Button>
      </div>

      {accounts.length === 0 ? (
        <Card>
          <CardContent className="text-sm text-muted-foreground">
            Аккаунтов TokenHarbor пока нет. Нажмите «Добавить аккаунт», укажите почту
            и API-ключ TokenHarbor (обычно начинается с thk_live_…). Ключ сохранится
            в зашифрованном виде и больше не показывается; проекты будут получать
            его через машинный API.
          </CardContent>
        </Card>
      ) : (
        <Card className="overflow-hidden py-0">
          <CardContent className="px-0 py-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Аккаунт</TableHead>
                  <TableHead>Ключ</TableHead>
                  <TableHead>Статус</TableHead>
                  <TableHead>Лимит</TableHead>
                  <TableHead>Сброс (МСК)</TableHead>
                  <TableHead>Аренда</TableHead>
                  <TableHead>Проверен</TableHead>
                  <TableHead>Действия</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {accounts.map((account) => {
                  const status = statusView(account);
                  return (
                    <TableRow key={account.id}>
                      <TableCell className="min-w-40 align-top">
                        <div className="font-medium">{account.title || '—'}</div>
                        <div className="text-xs break-all text-muted-foreground">
                          {account.email}
                        </div>
                      </TableCell>
                      <TableCell className="align-top">
                        <span className="font-mono text-xs">{account.keyHint || '—'}</span>
                      </TableCell>
                      <TableCell className="align-top">
                        <Badge variant={status.variant}>{status.label}</Badge>
                        {account.pendingReset ? (
                          <div className="mt-1 text-xs text-muted-foreground">
                            сброс прошёл — нужна проверка
                          </div>
                        ) : null}
                      </TableCell>
                      <TableCell className="align-top">
                        <UsageBar pct={account.usedPct} />
                        {account.onPlan ? (
                          <div className="mt-1 text-xs text-muted-foreground">
                            План: {account.planName ?? '—'} · {account.planUsedPct}%
                            {account.planExhausted ? ' · лимит плана' : ''}
                          </div>
                        ) : null}
                      </TableCell>
                      <TableCell className="align-top text-xs whitespace-nowrap">
                        {formatMoscowInstant(account.resetAt)}
                      </TableCell>
                      <TableCell className="align-top text-xs">
                        {account.leaseActive && account.busyBy ? (
                          <div>
                            <div className="font-medium">{account.busyBy}</div>
                            <div className="text-muted-foreground">
                              до {formatMoscowInstant(account.leaseExpiresAt)}
                            </div>
                          </div>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell className="align-top text-xs">
                        <div>{formatMoscowInstant(account.lastCheckedAt)}</div>
                        {account.lastCheckError ? (
                          <div
                            className="max-w-44 truncate text-destructive"
                            title={account.lastCheckError}
                          >
                            {account.lastCheckError}
                          </div>
                        ) : null}
                      </TableCell>
                      <TableCell className="align-top">
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => checkOne(account.id)}
                            disabled={checkingId === account.id || checkingAll}
                          >
                            {checkingId === account.id ? 'Проверка…' : 'Проверить'}
                          </Button>
                          <ConfirmDialog
                            trigger={
                              <Button size="sm" variant="destructive">
                                Удалить
                              </Button>
                            }
                            title="Удалить аккаунт TokenHarbor?"
                            description={`Аккаунт ${account.email} и его API-ключ будут удалены из пула.`}
                            onConfirm={() => remove(account.id)}
                          />
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Как проектам получать ключ</CardTitle>
          <CardDescription>
            Машинный контракт для потребителя (DSH-хост): нужен токен комнаты с правом
            записи. Заголовок X-TokenHarbor-Project необязателен — без него
            потребителем считается slug комнаты.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4 text-sm">
          <div>
            <div className="mb-1 font-medium">Получить ключ</div>
            <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs leading-relaxed">
              {[
                'GET https://карман.вмалмыже.рф/api/tokenharbor/keys/available',
                'Authorization: Bearer <токен комнаты>',
                'X-TokenHarbor-Project: dsh',
              ].join('\n')}
            </pre>
          </div>
          <div>
            <div className="mb-1 font-medium">Сообщить об исходе ключа</div>
            <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs leading-relaxed">
              {[
                'POST /api/tokenharbor/keys/report',
                'Authorization: Bearer <токен комнаты>',
                'X-TokenHarbor-Project: dsh',
                'Content-Type: application/json',
                '',
                JSON.stringify({ account_id: 12, outcome: 'exhausted' }),
              ].join('\n')}
            </pre>
          </div>
          <p className="text-muted-foreground">
            Ключи выдаются в аренду на 7 дней. Пока ключ пригоден, тот же потребитель
            получает ту же аренду обратно. В докладе outcome — exhausted, invalid или
            released; для exhausted можно передать reset_at (ISO). Докладывать может
            только держатель аренды; ключ в запросах и журналах не логируется.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
