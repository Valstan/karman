import { NextResponse } from 'next/server';
import { bearerToken } from '@/lib/api/request';
import { clientIp } from '@/lib/api/client-ip';
import { rateLimit } from '@/lib/secrets/rate-limit';
import { NO_STORE } from '@/lib/api/no-store';
import { tokenHarborReportSchema } from '@/lib/validation/tokenharbor';
import { reportTokenHarborKey } from '@/lib/services/tokenharbor';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * `POST /api/tokenharbor/keys/report` — доклад держателя аренды о ключе.
 *
 * Тело (Zod): { account_id: positive int, outcome: 'exhausted' | 'invalid' |
 * 'released', reset_at?: ISO datetime }. Заголовок X-TokenHarbor-Project должен
 * совпадать с тем, под которым ключ брали (иначе потребитель другой → 409).
 *
 * 200 → { account_id, outcome, state, exhausted, reset_at }
 * 400/401/403/409/429 → { error }
 *
 * `exhausted` помечает аккаунт исчерпанным и снимает аренду; `invalid` —
 * недействительным и снимает аренду; `released` снимает аренду, состояние не
 * меняет. Докладовать может только текущий держатель (`busy_by = consumer`).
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
  const project =
    req.headers.get('x-tokenharbor-project')?.trim().slice(0, 64) || null;
  const result = await reportTokenHarborKey(token, ip, {
    ...parsed.data,
    project,
  });
  if ('error' in result) {
    return NextResponse.json({ error: result.error.error }, { status: result.error.status });
  }
  return NextResponse.json(result, NO_STORE);
}
