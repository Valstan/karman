import { notFound } from 'next/navigation';
import { requireUser } from '@/lib/auth/current-user';
import { listTokenHarborAccounts } from '@/lib/services/tokenharbor';
import { TokenHarborPanel } from '@/components/app/tokenharbor-panel';

/**
 * «TokenHarbor» — пул API-ключей владельца (заказ владельца 22.12.2026).
 *
 * Раздел ТОЛЬКО суперпользователя: здесь лежат ключи (шифротекстом), которые
 * проекты получают по машинному API. Проверка стоит и на странице, и в каждом
 * Server Action; отказ — 404, как у разделов секретов и MiniMax. Ключи в
 * клиентский компонент не передаются — только подсказки `keyHint`.
 */
export default async function TokenHarborPage() {
  const user = await requireUser();
  if (!user.isSuperuser) notFound();

  // Один момент на весь список: состояния «занят»/«сброс прошёл» считаются по
  // одним часам, чтобы строки не разъезжались при гидрации.
  const now = new Date();
  const accounts = await listTokenHarborAccounts(user, now);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">TokenHarbor</h1>
        <p className="text-sm text-muted-foreground">
          Пул аккаунтов и API-ключей TokenHarbor владельца. Ключи хранятся в
          зашифрованном виде и после добавления больше не показываются; проекты
          получают их в аренду через машинный API, а КАРМАН отслеживает бесплатный
          лимит и срок сброса.
        </p>
      </div>

      <TokenHarborPanel accounts={accounts} />
    </div>
  );
}
