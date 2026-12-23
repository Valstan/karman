import { NextResponse } from 'next/server';
import { bearerToken } from '@/lib/api/request';
import { clientIp } from '@/lib/api/client-ip';
import { rateLimit } from '@/lib/secrets/rate-limit';
import { NO_STORE } from '@/lib/api/no-store';
import { issueTokenHarborKey } from '@/lib/services/tokenharbor';

// Расшифровка API-ключа (node:crypto) требует Node runtime.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * `GET /api/tokenharbor/keys/available` — выдать проекту ключ TokenHarbor.
 *
 * Заголовки:
 *   Authorization: Bearer <токен комнаты с правом записи>
 *   X-TokenHarbor-Project: <имя потребителя>   (необязательно; иначе slug комнаты)
 *
 * 200 → { key, account: { id, title, email, used_pct, exhausted, reset_at,
 *         plan_name, on_plan, plan_used_pct, plan_exhausted },
 *         lease: { consumer, leased_until }, base_url, model_hint, reason: null }
 * 200 без ключа → { key: null, account: null, lease: null, base_url, model_hint,
 *         reason: 'no_accounts' | 'all_exhausted' | 'all_busy' }
 * 401/403/429 → { error }
 *
 * Токен комнаты — с правом записи (выдача ключа = операция класса записи;
 * read-only → 403). Лимит запросов — in-memory, как у MiniMax. Ответ не
 * кэшируется. Ключ в аудит не пишется.
 */
export async function GET(req: Request) {
  const token = bearerToken(req);
  if (!token) {
    return NextResponse.json({ error: 'Требуется Bearer-токен' }, { status: 401 });
  }
  const ip = clientIp(req);
  if (!rateLimit(`tokenharbor-available|${token.slice(0, 16)}|${ip ?? '-'}`)) {
    return NextResponse.json({ error: 'Слишком много запросов' }, { status: 429 });
  }
  const project =
    req.headers.get('x-tokenharbor-project')?.trim().slice(0, 64) || null;
  const result = await issueTokenHarborKey(token, ip, { project });
  if ('error' in result) {
    return NextResponse.json({ error: result.error.error }, { status: result.error.status });
  }
  return NextResponse.json(result, NO_STORE);
}
