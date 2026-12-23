import { NextResponse } from 'next/server';
import { checkInternalBearer } from '@/lib/telegram/config';
import { NO_STORE } from '@/lib/api/no-store';
import { tokenHarborRefreshSchema } from '@/lib/validation/tokenharbor';
import { refreshTokenHarborAccounts } from '@/lib/services/tokenharbor';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * `POST /api/internal/tokenharbor/refresh` — внутренняя проверка лимитов.
 *
 * Авторизация — общий внутренний Bearer (`checkInternalBearer` из
 * `lib/telegram/config`, как у `daily-bonus`). Тело необязательно:
 *   { userId?: number, limit?: number }.
 * Возвращает синхронную сводку { checked, active, exhausted, invalid, errors };
 * `disabled`-аккаунты пропускаются (их не проверяем).
 */
export async function POST(req: Request) {
  if (!checkInternalBearer(req.headers.get('authorization'))) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  const raw = await req.json().catch(() => ({}));
  const parsed = tokenHarborRefreshSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? 'Некорректные данные' },
      { status: 400 },
    );
  }
  const summary = await refreshTokenHarborAccounts({
    userId: parsed.data.userId,
    limit: parsed.data.limit,
  });
  return NextResponse.json(summary, NO_STORE);
}
