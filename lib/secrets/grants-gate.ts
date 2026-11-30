import { NextResponse } from 'next/server';
import { rateLimit } from '@/lib/secrets/rate-limit';
import { clientIp } from '@/lib/api/client-ip';
import { bearerToken } from '@/lib/api/request';

/**
 * Общий вход маршрутов выдач (`/api/secrets/grants` и `…/grants/[id]/accept`):
 * Bearer-токен комнаты + rate-limit по префиксу токена и IP. Вынесен из route.ts,
 * потому что Next запрещает в файле маршрута экспорты помимо HTTP-методов.
 *
 * ## Разбор запроса — из общих модулей, а не из своей копии
 *
 * Раньше здесь жили СВОИ копии `bearerToken` и `clientIp`, и `clientIp` — старая,
 * неправильная: первый элемент `X-Forwarded-For`, то есть ровно то, что подставил
 * клиент (nginx этот заголовок дополняет, а не перезаписывает). Отсюда два дефекта,
 * оба из аудита #057 (находка R1), который починил их в остальных девяти роутах:
 *
 * - **rate-limit обходился ротацией заголовка.** Ключ бакета строился из адреса, а
 *   адрес менялся на каждом запросе — счётчик обнулялся, и лимит (60 в минуту) не
 *   срабатывал никогда. Ровно тот обход, который был закрыт для входа.
 * - **длинный хвост заголовка ронял INSERT в аудите.** Значение адреса шло в
 *   `secrets_audit.ip` как есть, а колонка — `varchar(64)`: анонимный запрос с
 *   длинным заголовком давал 500.
 *
 * Теперь обе функции — канонические (`lib/api/request.ts` и `lib/api/client-ip.ts`):
 * Bearer разбирается по общему контракту, IP берётся из доверенного `X-Real-IP`
 * (nginx перезаписывает его из `$remote_addr`, клиент подменить не может) и
 * проверяется на форму: мусор → null, а не «какая-то строка» в бакете и в аудите.
 */
export const GRANTS_NO_STORE = { headers: { 'Cache-Control': 'no-store' } };

/** NextResponse — отказ уже сформирован; иначе токен и IP для сервиса. */
export function grantsGate(req: Request): { token: string; ip: string | null } | NextResponse {
  const token = bearerToken(req);
  if (!token) {
    return NextResponse.json({ error: 'Требуется Bearer-токен' }, { status: 401 });
  }
  const ip = clientIp(req);
  if (!rateLimit(`grants|${token.slice(0, 16)}|${ip ?? '-'}`)) {
    return NextResponse.json({ error: 'Слишком много запросов' }, { status: 429 });
  }
  return { token, ip };
}
