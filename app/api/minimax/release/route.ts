import { NextResponse } from 'next/server';
import { bearerToken } from '@/lib/api/request';
import { clientIp } from '@/lib/api/client-ip';
import { rateLimit } from '@/lib/secrets/rate-limit';
import { NO_STORE } from '@/lib/api/no-store';
import { releaseAccountForConsumer } from '@/lib/services/minimax';

/**
 * «Освободи аккаунт MiniMax» — машинный доступ для потребителя (заказ владельца
 * 12.12.2026: аккаунт должен освобождаться при обрыве сессии, иначе пул копит
 * занятость и через сутки брать нечего).
 *
 *   POST /api/minimax/release
 *     Authorization: Bearer skm_…   (токен комнаты С ПРАВОМ ЗАПИСИ)
 *     { "accountId": 123 }  или  { "email": "a@b.c" }
 *     → 200 { state, released, remaining, reason, take_next }
 *
 * ## Ответ (его и читает лайт-клиент)
 *
 * | `state` | Что значит | Что делать клиенту |
 * |---|---|---|
 * | `released` | выдачу отменили, очки целы ⇒ аккаунт **вернулся в оборот** | можно взять его же позже; чтобы не крутить один и тот же — следующий запрос с `exclude=<id>` |
 * | `spent` | очки кончились ⇒ аккаунт из оборота до следующего гранта (забор 05:00 МСК) | взять следующий живой |
 * | `busy` | сессия живая (отдали недавно) ⇒ ничего не изменилось | взять следующий живой |
 * | `unknown` | панель не ответила ⇒ **«не знаем»**, а НЕ «аккаунт занят» | взять следующий живой; сервер освободит его фоновым проходом |
 * | `not_found` | такого аккаунта в пуле комнаты нет | взять следующий живой |
 *
 * `take_next` — флаг «пора брать следующий живой аккаунт» (true во всех состояниях,
 * кроме `released`).
 *
 * ## Если эндпоинт недоступен
 *
 * Транспортная ошибка или 5xx — клиент **не должен** считать аккаунт занятым на
 * сутки: серверная метка занятости снимется фоновым проходом освобождения
 * (`/api/internal/minimax/release-check`, раз в 5 минут) по данным панели.
 *
 * Авторизация: `Authorization: Bearer skm_…` — токен комнаты **с правом записи**
 * (операция меняет состояние аккаунта — это запись; read-only → 403). Каждый
 * вызов попадает в аудит комнаты. Ответ не кэшируется.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const token = bearerToken(req);
  if (!token) {
    return NextResponse.json({ error: 'Требуется Bearer-токен' }, { status: 401 });
  }
  const ip = clientIp(req);
  if (!rateLimit(`minimax-release|${token.slice(0, 16)}|${ip ?? '-'}`)) {
    return NextResponse.json({ error: 'Слишком много запросов' }, { status: 429 });
  }

  const body = (await req.json().catch(() => ({}))) as {
    accountId?: number | null;
    email?: string | null;
  };

  const result = await releaseAccountForConsumer(token, ip, {
    accountId: typeof body.accountId === 'number' ? body.accountId : null,
    email: typeof body.email === 'string' ? body.email : null,
  });
  if (!result.ok) {
    return NextResponse.json({ error: result.error.error }, { status: result.error.status });
  }
  return NextResponse.json(result.release, NO_STORE);
}
