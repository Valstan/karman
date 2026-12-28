import { notFound } from 'next/navigation';
import { requireUser } from '@/lib/auth/current-user';
import {
  hasTokenHarborPassword,
  listTokenHarborAccounts,
  listTokenHarborProjectStats,
} from '@/lib/services/tokenharbor';
import { TokenHarborPanel } from '@/components/app/tokenharbor-panel';

/**
 * «ТокенХарбор» — база API-ключей TokenHarbor (заказ владельца 23.12.2026;
 * мониторинг остатка и окно 7 суток + 1 час — 25.12.2026):
 * владелец вручную добавляет название и ключ; первое копирование запускает
 * окно 7 суток + 1 час, повторное его не сбрасывает; «Освободить» снимает
 * занятость, но окно не трогает. Остаток бесплатного лимита TokenHarbor
 * читается фоновым обходом раз в 5 минут и показывается полоской.
 *
 * Раздел только владельца: в нём секреты (API-ключи и общий пароль), поэтому
 * проверка стоит и на странице, и в каждом server action.
 */
export default async function TokenHarborPage() {
  const user = await requireUser();
  if (!user.isSuperuser) notFound();

  const now = new Date();
  const [accounts, stats, passwordSet] = await Promise.all([
    listTokenHarborAccounts(user, now),
    listTokenHarborProjectStats(user, now),
    hasTokenHarborPassword(user),
  ]);

  return (
    <div className="mx-auto flex w-full max-w-screen-2xl flex-col gap-6">
      <h1 className="text-2xl font-semibold">ТокенХарбор</h1>
      <TokenHarborPanel
        accounts={accounts}
        stats={stats}
        passwordSet={passwordSet}
        serverNow={now.toISOString()}
      />
    </div>
  );
}
