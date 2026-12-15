'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { LayoutList, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  deleteAccountAction,
  deleteProjectAction,
  nextAccountAction,
} from '@/lib/actions/accounts';
import { accountPoolSummary, isSpent, splitAccounts } from '@/lib/accounts/rotation';
import { availableCount, wholePointsCount } from '@/lib/accounts/pool';
import { poolBonusLines, type BonusStatsView } from '@/lib/accounts/pool-stats';
import { issuableCounts, type TrafficStats } from '@/lib/accounts/traffic';
import { centeredWindowFeatures } from '@/lib/accounts/window-features';
import { MinimaxFormDialog } from './minimax-form-dialog';
import { MinimaxActivateDialog } from './minimax-activate-dialog';
import {
  MinimaxAlreadyActivatedDialog,
  type MinimaxBlockedIntent,
} from './minimax-already-activated-dialog';
import { MinimaxToolbar } from './minimax-toolbar';
import { MinimaxAllAccountsDialog } from './minimax-all-accounts-dialog';
import { MinimaxStatisticsGrid } from './minimax-statistics-grid';
import { MinimaxTraffic } from './minimax-traffic';
import { useMinimaxTokenFlow } from './minimax-token-flow';
import { MinimaxActivationsByDay } from './minimax-activations-by-day';
import { MinimaxDailySums } from './minimax-daily-sums';
import { MinimaxApiUsage } from './minimax-api-usage';
import { MinimaxChampionship } from './minimax-championship';
import { MinimaxThousands } from './minimax-thousands';
import { MinimaxActivityChart } from './minimax-activity-chart';
import {
  copyAccountSecret,
  subscribeMinimaxActivated,
  type ActivateKind,
} from './minimax-activation';
import { useNowTick } from './use-now';
import type {
  AccountListItem,
  ApiUsageDay,
  GroupUsageDay,
  GroupSummary,
  ProjectListItem,
} from '@/lib/services/accounts';
import type { TokenProgress } from '@/lib/services/account-tokens';
import type { ConsumerTiers } from '@/lib/accounts/consumer-tiers';
import type { DailyUsage } from '@/lib/accounts/stats';
import { sortProjectsByUsage } from '@/lib/accounts/stats';

/**
 * «Минимакс» — мультиаккаунт (задача владельца 2026-11-03, экран перестроен 04.11,
 * правило и статистика изменены 05.11).
 *
 * Правило: **копирование почты или пароля НЕ гасит аккаунт** (заказ владельца
 * 05.11). Гасит только явная кнопка «Активировать». Аккаунт после активации
 * гаснет ДО НОЧНОГО СБРОСА MiniMax (мандат 15.11): суточный бонус обновляется
 * ночью, и до него аккаунт ни проекту не отдаётся, ни очков не даёт.
 *
 * Экран — две половины (04.11). Слева: кнопки (добавить проект, добавить
 * аккаунт, импорт) и статистика — «Расход по проектам», «Суммы по дням»,
 * «Активации по дням», рейтинг аккаунтов и график активности. Справа — сами
 * аккаунты: наверху ОДИН следующий (тот, что дольше всех не активировался),
 * ниже активированные — свежий сверху; по умолчанию последние 5, полный список —
 * по кнопке «показать все аккаунты».
 *
 * Защита от повторной активации (05.11): страница иногда не обновляется, и
 * владелец жмёт на уже погашенный аккаунт. Тогда показывается модалка
 * «Аккаунт уже активирован» с выбором: обновить страницу (тогда сверху встанет
 * свежий аккаунт), всё равно скопировать / активировать, или открыть правку.
 */
export function MinimaxPanel({
  accounts,
  projects,
  usage,
  usageByDay,
  daily,
  apiUsage,
  tiers,
  tokenProgress,
  bonusStats,
  traffic,
  serverNow,
}: {
  accounts: AccountListItem[];
  projects: ProjectListItem[];
  usage: GroupSummary[];
  usageByDay: GroupUsageDay[];
  /** Суммы по дням: активации, задействованные проекты, очки (заказ 05.11). */
  daily: DailyUsage[];
  /** Расход по запросам проектов по дням — отдельно от расхода на программирование (14.11). */
  apiUsage: ApiUsageDay[];
  /** Куда ушли тысячные: программирование или продсервер Сарафана (заказ 19.11). */
  tiers: ConsumerTiers;
  /** Состояние токенов аккаунтов (заказ 15.11: статусы «Без токена»/«Токен получен»). */
  tokenProgress: TokenProgress;

  /** Сводка по суточным бонусам (заказ владельца 18.11): забрали / отдали / потратили. */
  bonusStats: BonusStatsView;
  /** «Текучка»: поток аккаунтов за операционные сутки (заказ владельца 23.11). */
  traffic: TrafficStats;
  /** Момент, на котором сервер посчитал список (ISO) — для гидрации. */
  serverNow: string;
}) {
  const router = useRouter();

  // Добыча токенов — общий поток для карточки и кнопок «Токен» в строках
  // (заказ владельца 15.11: всё в разделе «Минимакс», одной страницы).
  const tokenFlow = useMinimaxTokenFlow();
  const tokenStates = useMemo(() => {
    const map = new Map<number, TokenProgress['rows'][number]>();
    for (const row of tokenProgress.rows) map.set(row.account_id, row);
    return map;
  }, [tokenProgress]);

  // Часы раздела: обратный отсчёт окна тикает сам. До первого тика показываем
  // серверное время — иначе серверный HTML и первая отрисовка разойдутся.
  const now = useNowTick();
  const clockMs = now ?? new Date(serverNow).getTime();

  /**
   * ОДИН момент на весь счёт страницы — серверный.
   *
   * Клиентские часы тикают раз в минуту и нужны обратному отсчёту окна, но
   * счётчикам они мешали: сводки по бонусам и текучке посчитаны на сервере, а
   * «готовы к выдаче» и «в парке» пересчитывались на клиенте — и через полчаса
   * открытой страницы числа относились к разным моментам. Теперь все счётчики
   * считаются на `serverNow`, а тик остаётся только у обратного отсчёта.
   */
  const moment = useMemo(() => new Date(serverNow), [serverNow]);

  // Верхний слот — один следующий аккаунт; ниже — активированные, свежий сверху.
  const { next, activated, queued } = useMemo(
    () => splitAccounts(accounts, moment),
    [accounts, moment],
  );

  // Короткая сводка по запасу (заказ владельца 06.11): сколько аккаунтов
  // свободно сейчас и сколько освободится в ближайшие полчаса. Считается по
  // окнам (у каждого аккаунта своё время), а не по календарю.
  const pool = useMemo(
    () => accountPoolSummary(accounts, moment),
    [accounts, moment],
  );

  // Сколько аккаунтов готовы к выдаче — для кнопки выдачи (заказ владельца
  // 20.11: одна карусель без разделения, значит и кнопка одна). В счёт идут
  // только аккаунты с добытой парой токенов: без пары отдавать нечего (вход в
  // MiniMax делает владелец).
  //
  // И только те, у кого access ЖИВ: по решению владельца 15.12.2026 refresh не
  // тратится (истёкший токен — не «оживим», а «не отдаём»: потребитель получил бы
  // 401), а уже отданный access другому потребителю повторно не отдаётся. Свежая
  // пара приходит через приём (`POST /api/minimax/accounts/intake`).
  const tokenReadyIds = useMemo(
    () =>
      [...tokenStates.values()]
        .filter((row) => row.state === 'obtained')
        .filter((row) => !row.expires_at || new Date(row.expires_at).getTime() > moment.getTime())
        .filter((row) => !row.handed_over_at)
        .map((row) => row.account_id),
    [tokenStates, moment],
  );
  const available = useMemo(
    () => availableCount(accounts, moment, tokenReadyIds),
    [accounts, moment, tokenReadyIds],
  );

  /**
   * Сколько аккаунтов свободны СТРУКТУРНО — без фильтра «есть добытая пара
   * токенов». Это и есть разница между «свободны» и «готовы к выдаче»: на бою
   * 15.12 свободны были все 181 аккаунт, а готовы к выдаче — ноль, потому что
   * пар токенов нет ни у кого. Без этого числа кнопка выдачи выглядит «мёртвой
   * без причины».
   */
  const idle = useMemo(() => availableCount(accounts, moment), [accounts, moment]);

  /** Сколько из свободных — с целыми очками (панель/леджер). */
  const whole = useMemo(() => wholePointsCount(accounts, moment), [accounts, moment]);

  // «Текучка» (заказ владельца 23.11): сколько аккаунтов ещё можно выдать —
  // и сколько из них с целыми очками. Счёт тот же, что у кнопки выдачи, плюс
  // очки: аккаунт может быть свободен, а его очки уже сожжены потребителем.
  const issuable = useMemo(
    () => issuableCounts(accounts, moment, tokenReadyIds),
    [accounts, moment, tokenReadyIds],
  );

  // Ни недельной сводки, ни «здоровья когорты» больше нет (заказ владельца
  // 21.11): прогноз «хватит на неделю» убран, а строка «Серии» считала не то —
  // журнал наших выдач, а не серию бонусов вендора, и из-за неё две строки
  // блока выглядели противоречивыми. Недельная квота аккаунта (7 из 7) живёт
  // в `isUnavailable` — аккаунт без недель остаётся в пуле.

  //
  // Всё, что блок показывает, считается в `poolBonusLines` (чистая функция под
  // тестом): забор, отдано, остаток по суткам, «мимо нас», нитки клеток и темп
  // отдачи — по леджеру, а не по модели клетки.


  // Активация — только явной кнопкой (заказ владельца 05.11). Копирование
  // почты или пароля аккаунт больше НЕ гасит.
  const [activateTarget, setActivateTarget] = useState<AccountListItem | null>(null);
  const [allOpen, setAllOpen] = useState(false);

  // Правка аккаунта — диалогом панели, а не внутри строки: на уже активированном
  // аккаунте сначала показываем предупреждение и спрашиваем, что делать.
  const [editTarget, setEditTarget] = useState<AccountListItem | null>(null);

  // Аккаунт уже активирован, а владелец нажал копирование / правку / активацию.
  const [blocked, setBlocked] = useState<{
    account: AccountListItem;
    intent: MinimaxBlockedIntent;
  } | null>(null);

  // Всплывающее окно активировало аккаунт — список на вкладке должен устареть.
  useEffect(
    () => subscribeMinimaxActivated(() => router.refresh()),
    [router],
  );

  /** Аккаунт погашен (окно 24 ч не истекло)? */
  function isBlocked(account: AccountListItem): boolean {
    return isSpent(account, new Date(clockMs));
  }

  /**
   * Показываем предупреждение И обновляем список: страница могла устареть, и
   * сверху должен встать свежий, неактивированный аккаунт (заказ 05.11).
   */
  function block(account: AccountListItem, intent: MinimaxBlockedIntent) {
    setBlocked({ account, intent });
    router.refresh();
  }

  /**
   * Копирование: НЕ гасит аккаунт (заказ 05.11). На уже погашенном — спросим,
   * что делать, и перезагрузить ли страницу.
   */
  function handleCopy(account: AccountListItem, kind: ActivateKind) {
    if (isBlocked(account)) {
      block(account, kind === 'email' ? 'copy-email' : 'copy-password');
      return;
    }
    void doCopy(account, kind);
  }

  async function doCopy(account: AccountListItem, kind: ActivateKind) {
    const outcome = await copyAccountSecret(account, kind);
    if (!outcome.ok) {
      toast.error(outcome.error);
      return;
    }
    toast.success(kind === 'email' ? 'Почта скопирована' : 'Пароль скопирован');
  }

  /** Правка аккаунта: на погашенном — сначала предупреждение. */
  function handleEdit(account: AccountListItem) {
    if (isBlocked(account)) {
      block(account, 'edit');
      return;
    }
    setEditTarget(account);
  }




  /**
   * Плавающее окно поверх вкладок (04.11): копировать почту и пароль, не
   * переключаясь между вкладками.
   *
   * Браузер не умеет «держать окно поверх вкладок» — отдельное окно ОС и есть
   * ближайшее, что можно сделать. Имя окна одно: повторное открытие не
   * плодит окна, а поднимает уже открытое.
   *
   * Окно открывается ПО ЦЕНТРУ экрана (заказ владельца 12.11) — считать
   * приходится вручную: браузер центрирует только «в пределах экрана», а на
   * втором мониторе окно уехало бы на основной. Геометрия — в
   * `lib/accounts/window-features.ts` (с гейтом).
   *
   * `emailCopied` — почта уже в буфере (быстрый путь копирует её ДО открытия
   * окна). Окно покажет кнопку «Скопировать почту» посеревшей, чтобы не
   * путать: второй раз нажимать незачем (заказ владельца 12.11).
   */
  function openWindow(accountId: number, options?: { emailCopied?: boolean }) {
    const params = new URLSearchParams({ accountId: String(accountId) });
    if (options?.emailCopied) params.set('copied', 'email');
    const features = centeredWindowFeatures({
      x: window.screenX,
      y: window.screenY,
      width: window.outerWidth,
      height: window.outerHeight,
    });
    const opened = window.open(
      `/minimax-window?${params.toString()}`,
      'karman-minimax-window',
      features,
    );
    if (!opened) {
      toast.error('Браузер заблокировал всплывающее окно — разрешите окна для этого сайта');
      return;
    }
    opened.focus();
  }

  /**
   * Быстрый путь к активации (заказ владельца 08.11): нажал на предложенный
   * аккаунт — сразу открылось «быстрое окно», и почта уже в буфере.
   *
   * ПЕРЕД этим — проверка свежести: страница могла устареть (активация на
   * другой машине), и тогда предложенный аккаунт уже погашен. Поэтому
   * «кто сейчас следующий» перечитывается с сервера, и окно открывается уже
   * для СВЕЖЕГО аккаунта — того, что дольше всех не активировался.
   */
  async function openNextAccountWindow() {
    const outcome = await nextAccountAction();
    if (!outcome.ok) {
      toast.error(outcome.error);
      return;
    }
    const fresh = outcome.data;
    if (!fresh) {
      toast.info('Свободных аккаунтов нет — все погашены или недели исчерпаны');
      router.refresh();
      return;
    }
    // Почта — в буфер сразу: чтобы снова не щелкать мышкой. Окно открывается и
    // если копирование не вышло (буфер может быть недоступен) — но тогда
    // владельцу об этом сказать надо.
    const copied = await copyAccountSecret({ id: fresh.id, email: fresh.email }, 'email');
    if (!copied.ok) toast.error(copied.error);
    // Почта уже в буфере — окно покажет кнопку «Скопировать почту» посеревшей
    // (заказ владельца 12.11). Если копирование не вышло — кнопка остаётся
    // зелёной: иначе окно соврёт, что почта уже скопирована.
    openWindow(fresh.id, { emailCopied: copied.ok });
    router.refresh();
  }

  async function removeAccount(account: AccountListItem) {
    const result = await deleteAccountAction(account.id);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    toast.success('Аккаунт удалён');
    router.refresh();
  }

  async function removeProject(id: number) {
    const result = await deleteProjectAction(id);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    toast.success('Проект удалён');
    router.refresh();
  }

  const allAccounts = useMemo(
    () => [...(next ? [next] : []), ...queued, ...activated],
    [next, queued, activated],
  );

  // Проекты в списках выбора — по частоте: самые ходовые наверху (заказ
  // владельца 05.11). Сам справочник проектов (чипы внизу) остаётся как был.
  const orderedProjects = useMemo(
    () => sortProjectsByUsage(projects, usage),
    [projects, usage],
  );

  return (
    <div className="flex flex-col gap-6">
      {/* КНОПКИ — по центру сверху (заказ владельца 18.11): добавление и выдача
          одним рядом, а под ними — блок статистики в трёх столбцах, разделы
          которых можно перетаскивать мышью. */}
      <div className="flex flex-col items-center gap-3">
        <div className="flex flex-wrap items-center justify-center gap-2">
          <MinimaxToolbar onAccountCreated={(id) => tokenFlow.start(id)} />
          <Button
            variant={available > 0 ? 'default' : 'outline'}
            disabled={available === 0}
            onClick={() => void openNextAccountWindow()}
            title={
              available > 0
                ? 'Выдать аккаунт из общей карусели (бонус забирается в момент выдачи, почта скопируется сама)'
                : idle > 0
                  ? `Свободных аккаунтов: ${idle}, но ни у одного нет добытой пары токенов — отдавать нечего. Пара бобывается в списке «Показать все аккаунты».`
                  : 'Свободных аккаунтов нет: все заняты сессией или неделя исчерпана.'
            }
          >
            {available > 0
              ? `Выдать аккаунт (${available})`
              : idle > 0
                ? 'Нет пар токенов'
                : 'На сегодня закончились'}
          </Button>
          <Button variant="outline" size="sm" onClick={() => setAllOpen(true)}>
            <LayoutList className="mr-1 h-4 w-4" /> Показать все аккаунты
          </Button>
        </div>
      </div>

      {/* Статистика — три столбца, разделы перетаскиваются (заказ владельца 18.11:
          «все разделы статистики сделай перетаскиваемыми вручную, чтобы я сам мог их
          располагать на странице как мне удобно смотреть»). */}
      <MinimaxStatisticsGrid
        sections={[
          {
            id: 'pool',
            title: 'Пул и бонусы',
            node: (
              <dl className="flex flex-col gap-1 text-sm">
                {poolBonusLines(bonusStats, {
                  park: accounts.length,
                  idle,
                  whole,
                  ready: available,
                  soon: pool.soon,
                }).map((line) => (
                  <div key={line.label} className="flex flex-wrap gap-x-2">
                    <dt className="text-muted-foreground">{line.label}</dt>
                    <dd>{line.value}</dd>
                  </div>
                ))}
              </dl>
            ),
          },
          {
            id: 'traffic',
            title: 'Текучка',
            node: <MinimaxTraffic stats={traffic} issuable={issuable} />,
          },
          {
            id: 'championship',
            title: 'Чемпионат по очкам',
            node: <MinimaxChampionship rows={usageByDay} currentLabel={bonusStats.label} />,
          },
          {
            id: 'thousands',
            title: 'Тысячные: куда ушли',
            node: <MinimaxThousands tiers={tiers} />,
          },
          {
            id: 'usage',
            title: 'Расход по проектам',
            node: (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Проект</TableHead>
                    <TableHead className="text-right">Активаций</TableHead>
                    <TableHead className="text-right">Очков</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {usage.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={3} className="text-center text-muted-foreground">
                        Пока ни одной активации.
                      </TableCell>
                    </TableRow>
                  ) : null}
                  {usage.map((row) => (
                    <TableRow key={row.group}>
                      <TableCell>{row.group}</TableCell>
                      <TableCell className="text-right">{row.activations}</TableCell>
                      <TableCell className="text-right">{row.tokens}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            ),
          },
          {
            id: 'api',
            title: 'Расход по запросам',
            node: <MinimaxApiUsage days={apiUsage} />,
          },
          {
            id: 'sums',
            title: 'Суммы по дням',
            node: <MinimaxDailySums days={daily} serverNow={serverNow} firstDay={bonusStats.firstDay} />,
          },
          {
            id: 'byDay',
            title: 'Активации по дням',
            node: <MinimaxActivationsByDay rows={usageByDay} />,
          },
          {
            id: 'chart',
            title: 'Активность за 90 дней',
            node: <MinimaxActivityChart days={daily} serverNow={serverNow} firstDay={bonusStats.firstDay} />,
          },
          {
            id: 'projects',
            title: 'Проекты',
            node: (
              <div className="rounded-md border p-4">
                {projects.length > 0 ? (
                  <div className="flex flex-wrap gap-2">
                    {projects.map((project) => (
                      <span
                        key={project.id}
                        className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-sm"
                      >
                        {project.name}
                        <button
                          type="button"
                          aria-label={`Удалить проект ${project.name}`}
                          className="text-muted-foreground hover:text-destructive"
                          onClick={() => removeProject(project.id)}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    Проектов пока нет — добавьте первый кнопкой «Добавить проект» сверху.
                  </p>
                )}
              </div>
            ),
          },
        ]}
      />

      {/* Активация: проект и очки спрашиваются ДО гашения (04.11). Копирование
          аккаунт не гасит — гасит только эта кнопка (заказ 05.11). */}
      <MinimaxActivateDialog
        open={activateTarget !== null}
        onOpenChange={(open) => {
          if (!open) setActivateTarget(null);
        }}
        account={activateTarget}
        projects={orderedProjects}
      />

      {/* Правка аккаунта — диалог панели: на погашенном аккаунте сначала
          предупреждение и вопрос «обновить или править». */}
      <MinimaxFormDialog
        account={editTarget ?? undefined}
        projects={orderedProjects}
        open={editTarget !== null}
        onOpenChange={(open) => {
          if (!open) setEditTarget(null);
        }}
      />

      {/* «Аккаунт уже активирован»: защита от повторной активации на устаревшей
          странице (заказ 05.11). */}
      <MinimaxAlreadyActivatedDialog
        open={blocked !== null}
        onOpenChange={(open) => {
          if (!open) setBlocked(null);
        }}
        account={blocked?.account ?? null}
        intent={blocked?.intent ?? 'copy-email'}
        now={now}
        onReload={() => router.refresh()}
        onCopy={(kind) => {
          if (blocked) void doCopy(blocked.account, kind);
        }}
        onActivate={() => {
          if (blocked) setActivateTarget(blocked.account);
        }}
        onEdit={() => {
          if (blocked) setEditTarget(blocked.account);
        }}
      />
      <MinimaxAllAccountsDialog
        open={allOpen}
        onOpenChange={setAllOpen}
        accounts={allAccounts}
        projects={orderedProjects}
        now={now}
        tokenStates={tokenStates}
        onGetToken={(id) => tokenFlow.start(id)}
        onCopy={(account, kind) => handleCopy(account, kind)}
        onEdit={(account) => handleEdit(account)}
        onDelete={(account) => removeAccount(account)}
      />
    </div>
  );
}
