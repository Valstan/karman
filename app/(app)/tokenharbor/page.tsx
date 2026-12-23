import { notFound } from 'next/navigation';
import { requireUser } from '@/lib/auth/current-user';
import { listTokenHarborAccounts } from '@/lib/services/tokenharbor';
import { TokenHarborPanel } from '@/components/app/tokenharbor-panel';

/**
 * «ТокенХарбор» — база API-ключей TokenHarbor (заказ владельца 23.12.2026):
 * владелец вручную добавляет название и ключ, отмечает использование, а
 * КАРМАН считает 7 суток + 1 час буфера и не даёт скопировать занятый ключ.
 *
 * Раздел только владельца: в нём секреты (API-ключи), поэтому проверка стоит
 * и на странице, и в каждом server action.
 */
export default async function TokenHarborPage() {
  const user = await requireUser();
  if (!user.isSuperuser) notFound();

  const now = new Date();
  const accounts = await listTokenHarborAccounts(user, now);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">ТокенХарбор</h1>
        <p className="text-sm text-muted-foreground">
          База аккаунтов TokenHarbor: добавляйте название и API-ключ, отмечайте
          использование — КАРМАН запомнит, когда ключ снова доступен.
        </p>
      </div>
      <TokenHarborPanel accounts={accounts} serverNow={now.toISOString()} />
    </div>
  );
}
