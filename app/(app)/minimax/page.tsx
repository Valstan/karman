import { notFound } from 'next/navigation';
import { requireUser } from '@/lib/auth/current-user';
import {
  apiUsageByDay,
  dailyUsage,
  listAccounts,
  listProjects,
  projectUsage,
  projectUsageByDay,
} from '@/lib/services/accounts';
import { tokenProgress } from '@/lib/services/account-tokens';
import { operationalBonusStats } from '@/lib/services/minimax-daily-bonus';
import { trafficStats } from '@/lib/services/minimax-traffic';
import { consumerTiers } from '@/lib/services/minimax-consumer-tiers';
import { accountingView } from '@/lib/services/accounting';
import { MinimaxPanel } from '@/components/app/minimax-panel';

/**
 * «Минимакс» — раздел мультиаккаунта (задача владельца 2026-11-03): аккаунты
 * MiniMax, которыми переключается, пока программирует.
 *
 * С 15.11 здесь ВСЁ про MiniMax в одном месте (заказ владельца: «давай все
 * объединим в одно целое… будет одна страница мини макса, и там всё: активации,
 * токен, почта, пароль… если токена нет — предлагай его получить»). Отдельной
 * страницы «Токены аккаунтов MiniMax» больше нет — её адрес ведёт сюда.
 *
 * Раздел ТОЛЬКО владельца: там пароли. Проверка — здесь (не только в меню) и в
 * действиях; отказ — 404, как у раздела секретов. Второй фактор нужен не на
 * странице, а на ПОКАЗЕ ПАРОЛЯ (он уходит в буфер обмена) — это стоит в
 * действии `revealAccountPasswordAction`.
 *
 * Экран перестроен 04.11: две половины — слева кнопки и статистика, справа
 * аккаунты (см. `components/app/minimax-panel.tsx`).
 */
export default async function MinimaxPage() {
  const user = await requireUser();
  if (!user.isSuperuser) notFound();

  // Один момент на весь список: иначе «свободен через …» в разных строках
  // считалось бы по разным часам, а список мог бы разъехаться при гидрации.
  const now = new Date();

  // **ОДИН снимок леджера на страницу.** Все шесть сводов ниже («Расход по
  // проектам», ряды по суткам, «Текучка», «Пул и бонусы») считаются по
  // леджеру `accounts_daily_bonus`. Раньше каждый свод читал его ЦЕЛИКОМ
  // заново — шесть полных проходов по таблице на одно открытие страницы.
  // Теперь строки читаются один раз, а все своды считаются из одного
  // снимка: заодно цифры в блоках не могут разойтись (промт КАРМАНА #458 —
  // «цифры в разных местах обязаны совпадать»).
  const view = await accountingView(user, now);

  const [accounts, projects, usage, usageByDay, daily, apiUsage, tokens, tiers] =
    await Promise.all([
      listAccounts(user, now),
      listProjects(user),
      projectUsage(user, view),
      projectUsageByDay(user, view),
      dailyUsage(user, view),
      apiUsageByDay(user, view),
      tokenProgress(user, now),
      consumerTiers(30),
    ]);

  // Сводка по бонусам за ОПЕРАЦИОННЫЕ сутки — окно 05:00→05:00 МСК (заказ
  // владельца 21.11): утренний обход забирает бонусы по всем аккаунтам, днём
  // аккаунты раздаются, а по этим цифрам видно, сколько очков собрали, сколько
  // отдали, сколько СГОРЕЛО (фактический расход) и сколько осталось.
  //
  // И «Пул и бонусы», и «Текучка» читают ОДИН источник — леджер
  // (`lib/services/accounting.ts`), поэтому цифры в разных блоках обязаны
  // совпадать (промт КАРМАНА #458).
  const bonus = await operationalBonusStats(user, now, view);

  // «Текучка» (заказ владельца 23.11): поток аккаунтов за те же операционные
  // сутки — сколько всего, сколько потрачено (очки сгорели), и последние выдачи
  // (кому, сколько очков).
  const traffic = await trafficStats(user, now, view);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">Минимакс</h1>
        <p className="text-sm text-muted-foreground">
          Аккаунты MiniMax в одном месте: почта, пароль, активации и токен. Аккаунт,
          у которого суточный бонус ещё сожжён (ночной сброс MiniMax не наступил),
          проектам не выдаётся — очки у него сегодня уже списаны.
        </p>
      </div>

      <MinimaxPanel
        accounts={accounts}
        projects={projects}
        usage={usage}
        usageByDay={usageByDay}
        daily={daily}
        apiUsage={apiUsage}
        tiers={tiers}
        tokenProgress={tokens}
        traffic={traffic}
        bonusStats={bonus}
        serverNow={now.toISOString()}
      />
    </div>
  );
}
