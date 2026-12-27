import { after, NextResponse } from 'next/server';
import { checkInternalBearer } from '@/lib/telegram/config';
import { NO_STORE } from '@/lib/api/no-store';
import { refreshTokenHarborAllowances } from '@/lib/services/tokenharbor';

// Обход остатков бесплатного лимита TokenHarbor — вызывается воркером раз в
// 5 минут (Bearer-секрет). proxy.ts не трогает /api/* → защищаемся сами.
//
// За тик проверяется один аккаунт (`GET /api/cli/free-tier`): самый давно
// проверенный из активированных не старше 2 часов с остатком лимита. Поэтому
// ответ уходит сразу, а работа продолжается в `after`. Пересекающиеся тики
// воркера не пойдут к вендору дважды: сервис берёт сессионную advisory-блокировку.

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  if (!checkInternalBearer(req.headers.get('authorization'))) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  after(async () => {
    try {
      const result = await refreshTokenHarborAllowances();
      console.log('[tokenharbor/allowance] sweep', JSON.stringify(result));
    } catch (error) {
      console.error('[tokenharbor/allowance] error', error);
    }
  });

  return NextResponse.json({ started: true }, NO_STORE);
}
