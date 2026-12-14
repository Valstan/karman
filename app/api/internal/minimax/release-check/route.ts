import { NextResponse } from 'next/server';
import { after } from 'next/server';
import { checkInternalBearer } from '@/lib/telegram/config';
import { db } from '@/lib/db/client';
import { accountsAccount } from '@/lib/db/schema';
import { isNull } from 'drizzle-orm';
import { releaseCandidates, releaseUnspentCandidates } from '@/lib/services/minimax-release';

// Освобождение аккаунтов, чья сессия СОРВАЛАСЬ — вызывается воркером раз в пять
// минут (Bearer-секрет). proxy.ts не трогает /api/* → защищаемся сами.
//
// ЗАЧЕМ (живой случай 11.12.2026). КАРМАН помечает аккаунт занятым при ВЫДАЧЕ
// (`accounts_account.used_at`), и снимать эту метку было некому: аккаунт, который
// отдали и сразу бросили (вендор лежал HTTP 500, сессия рвалась), числился занятым
// сутки. За одну ночь пул из 181 аккаунта ушёл в «занятые»: 180 выдач, 180 занятых,
// `spent_at` — ноль у всех строк (очки никто не потратил). Взять было нечего, и все
// нитки падали с 50110 «квота модели исчерпана».
//
// КАК. Судья — панель (`credit/details`): остаток ≥ номинала клетки ⇒ очки целы ⇒
// сессия ничего не потратила ⇒ аккаунт возвращается в оборот. Остаток неизвестен
// (вендор не ответил) ⇒ «не знаем» ⇒ ничего не трогаем.
//
// Тело запроса (всё необязательно):
//   { "limit": 20 } — сколько аккаунтов осматривать за проход;
//   { "userId": 1 } — только аккаунты этого владельца.

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  if (!checkInternalBearer(req.headers.get('authorization'))) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  const body = (await req.json().catch(() => ({}))) as {
    limit?: number;
    userId?: number;
  };

  after(async () => {
    try {
      const limit = typeof body.limit === 'number' ? body.limit : 20;
      const owners = body.userId
        ? [body.userId]
        : (
            await db
              .selectDistinct({ id: accountsAccount.userId })
              .from(accountsAccount)
              .where(
                isNull(accountsAccount.releasedAt),
              )
          ).map((row) => row.id);
      let released = 0;
      let checked = 0;
      for (const ownerId of owners) {
        const candidates = await releaseCandidates(ownerId, { limit });
        if (candidates.length === 0) continue;
        const outcomes = await releaseUnspentCandidates(candidates, { limit });
        checked += outcomes.length;
        for (const outcome of outcomes) {
          if (!outcome.released) continue;
          released += 1;
          console.log(
            '[minimax/release] аккаунт #%d освобождён: %s (остаток %s)',
            outcome.accountId,
            outcome.why,
            outcome.remaining,
          );
        }
      }
      console.log(
        '[minimax/release] проверено %d, освобождено %d (владельцев: %d)',
        checked,
        released,
        owners.length,
      );
    } catch (error) {
      console.error('[minimax/release] ошибка прохода освобождения', error);
    }
  });

  return NextResponse.json({ started: true });
}
