import { NextResponse } from 'next/server';
import { bearerToken } from '@/lib/api/request';
import { clientIp } from '@/lib/api/client-ip';
import { rateLimit } from '@/lib/secrets/rate-limit';
import { NO_STORE } from '@/lib/api/no-store';
import { issueTokenHarborKeyForConsumer } from '@/lib/services/tokenharbor';

// Расшифровка API-ключа (node:crypto) требует Node runtime.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * `GET /api/tokenharbor/keys/available` — выдать проекту свободный ключ TokenHarbor.
 *
 * Заголовки:
 *   Authorization: Bearer <токен комнаты с правом записи>
 *   X-TokenHarbor-Project: <имя потребителя> (необязательно; иначе slug комнаты)
 * Query:
 *   current_account_id=<id> (необязательно) — вернуть тот же ключ, который
 *   потребитель уже держит, а не занимать следующий аккаунт.
 *   min_idle_minutes=<n> (необязательно) — не брать аккаунты, которые
 *   использовались последние n минут (частотный лимит успевает остыть).
 *   exclude=<id,id> (необязательно) — не брать эти аккаунты: их уже держат
 *   другие провайдеры DSH.
 *
 * 200 → { key, account: { id, name, title, email: null, used_at, available_at },
 *         lease: { consumer, leased_until }, base_url, model_hint, reason: null }
 * 200 без ключа → { key: null, account: null, lease: null, base_url, model_hint,
 *         reason: 'no_accounts' | 'all_busy' }
 * 401/403/429 → { error }
 *
 * Выдача занимает аккаунт на 7 суток + 1 час (`used_at`/`available_at`), и
 * раздел `/tokenharbor` показывает его занятым с обратным отсчётом.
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
  const params = new URL(req.url).searchParams;
  const rawCurrent = params.get('current_account_id');
  const currentAccountId =
    rawCurrent && /^\d+$/.test(rawCurrent) && Number(rawCurrent) > 0
      ? Number(rawCurrent)
      : undefined;
  // Сторож DSH просит аккаунт, который не использовался последние N минут
  // (частотный лимит успевает остыть), и может исключить аккаунты, уже
  // занятые другими провайдерами.
  const rawMinIdle = params.get('min_idle_minutes');
  const minIdleMinutes =
    rawMinIdle && /^\d+$/.test(rawMinIdle) ? Math.min(Number(rawMinIdle), 10080) : 0;
  const rawExclude = params.get('exclude') ?? '';
  const excludeAccountIds = rawExclude
    .split(',')
    .map((value) => Number(value.trim()))
    .filter((value) => Number.isInteger(value) && value > 0)
    .slice(0, 200);
  const project = req.headers.get('x-tokenharbor-project')?.trim().slice(0, 64) || null;
  const result = await issueTokenHarborKeyForConsumer(token, ip, {
    project,
    currentAccountId,
    minIdleMs: minIdleMinutes * 60_000,
    excludeAccountIds,
  });
  if ('error' in result) {
    return NextResponse.json({ error: result.error.error }, { status: result.error.status });
  }
  return NextResponse.json(result, NO_STORE);
}
