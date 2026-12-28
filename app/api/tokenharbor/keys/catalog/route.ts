import { NextResponse } from 'next/server';
import { bearerToken } from '@/lib/api/request';
import { clientIp } from '@/lib/api/client-ip';
import { rateLimit } from '@/lib/secrets/rate-limit';
import { NO_STORE } from '@/lib/api/no-store';
import { listTokenHarborKeyCatalogForConsumer } from '@/lib/services/tokenharbor';

// Расшифровка ключей (node:crypto) требует Node runtime.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * `GET /api/tokenharbor/keys/catalog` — каталог аккаунтов пула для сторожа DSH.
 *
 * Заголовок `Authorization: Bearer <токен комнаты с правом записи>`.
 * Отдаёт `{ accounts: [{ id, name, project, used_at, available_at, used_pct,
 * exhausted, reset_at, invalid, checked_at, key_hash }] }` — без открытых
 * ключей. `key_hash` (sha256) позволяет сторожу понять, какой аккаунт уже
 * стоит в провайдерах DSH, а какой можно забрать. `exhausted` уже учитывает
 * прошедший reset_at.
 */
export async function GET(req: Request) {
  const token = bearerToken(req);
  if (!token) {
    return NextResponse.json({ error: 'Требуется Bearer-токен' }, { status: 401 });
  }
  const ip = clientIp(req);
  if (!rateLimit(`tokenharbor-catalog|${token.slice(0, 16)}|${ip ?? '-'}`)) {
    return NextResponse.json({ error: 'Слишком много запросов' }, { status: 429 });
  }
  const result = await listTokenHarborKeyCatalogForConsumer(token, ip);
  if (!Array.isArray(result)) {
    return NextResponse.json({ error: result.error.error }, { status: result.error.status });
  }
  return NextResponse.json({ accounts: result }, NO_STORE);
}
