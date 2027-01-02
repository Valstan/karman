import { NextResponse } from 'next/server';
import { bearerToken } from '@/lib/api/request';
import { clientIp } from '@/lib/api/client-ip';
import { rateLimit } from '@/lib/secrets/rate-limit';
import { NO_STORE } from '@/lib/api/no-store';
import { tokenHarborReportSchema } from '@/lib/validation/tokenharbor';
import { reportTokenHarborKeyForConsumer } from '@/lib/services/tokenharbor';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * `POST /api/tokenharbor/keys/report` — доклад держателя ключа.
 *
 * Тело (Zod): { account_id?: positive int, key?: string, outcome: 'exhausted' |
 * 'invalid' | 'released' | 'rate_limited', reset_at?: ISO datetime }. Нужен
 * хотя бы один из account_id/key: сторож DSH знает ключ, а не id аккаунта.
 * `reset_at` — время реального сброса бесплатного лимита у вендора (если
 * потребитель его знает): KARMAN пишет его в `allowance_reset_at`, и после
 * сброса аккаунт перестаёт считаться исчерпанным, а обход остатка снова берёт
 * его. Без этого поля сбросом считается конец окна KARMAN (7 суток).
 * `rate_limited` отпускает аккаунт и ставит used_at=сейчас (2 часа не берём),
 * не помечая недельный лимит исчерпанным. Заголовок X-TokenHarbor-Project —
 * имя потребителя для аудита.
 *
 * 200 → { account_id, outcome, state: 'active' | 'busy', exhausted, reset_at }
 * 400/401/403/404/429 → { error }
 *
 * `exhausted`/`invalid` не отдают ключ в оборот немедленно: если окно уже
 * прошло, аккаунт закрывается ещё на 7 суток + 1 час. `released` снимает
 * занятость сейчас же.
 */
export async function POST(req: Request) {
  const token = bearerToken(req);
  if (!token) {
    return NextResponse.json({ error: 'Требуется Bearer-токен' }, { status: 401 });
  }
  const ip = clientIp(req);
  if (!rateLimit(`tokenharbor-report|${token.slice(0, 16)}|${ip ?? '-'}`)) {
    return NextResponse.json({ error: 'Слишком много запросов' }, { status: 429 });
  }
  const raw = await req.json().catch(() => null);
  const parsed = tokenHarborReportSchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? 'Некорректные данные' },
      { status: 400 },
    );
  }
  const project = req.headers.get('x-tokenharbor-project')?.trim().slice(0, 64) || null;
  const result = await reportTokenHarborKeyForConsumer(token, ip, {
    accountId: parsed.data.account_id,
    key: parsed.data.key,
    outcome: parsed.data.outcome,
    resetAt: parsed.data.reset_at,
    project,
  });
  if ('error' in result) {
    return NextResponse.json({ error: result.error.error }, { status: result.error.status });
  }
  return NextResponse.json(result, NO_STORE);
}
