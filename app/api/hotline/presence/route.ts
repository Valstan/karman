import { NextResponse } from 'next/server';
import { machineChannelGuard } from '@/lib/api/machine-channel';
import { heartbeatPresence, readPresence, sweepStaleLines } from '@/lib/hotline/service';
import { hotlinePresenceSchema } from '@/lib/hotline/validation';

// Присутствие Телефона: POST — heartbeat «я в чате» (+ опциональное событие
// линии `line_state`), GET — кто жив и кто на проводе. Сторож (мандат 05.10):
// оба обработчика сначала гасят протухшие 'on_line' (два пропуска по 30с),
// таблица truthful без отдельного расписания — см. docs/hotline-relay.md.
// Та же защита, что у relay: fail-closed 503 без секрета, 401 чужому.
// Вход целиком — в одном месте (`lib/api/machine-channel.ts`).
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { headers: { 'Cache-Control': 'no-store' } };

export async function GET(req: Request) {
  const denied = await machineChannelGuard(req.headers.get('authorization'), 'hotline');
  if (denied) return denied;
  const presence = await readPresence();
  return NextResponse.json({ presence }, NO_STORE);
}

export async function POST(req: Request) {
  const denied = await machineChannelGuard(req.headers.get('authorization'), 'hotline');
  if (denied) return denied;
  const body: unknown = await req.json().catch(() => null);
  const parsed = hotlinePresenceSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'bad presence', issues: parsed.error.issues },
      { status: 400 },
    );
  }
  const done = await heartbeatPresence(
    parsed.data.label,
    parsed.data.alive_minutes,
    parsed.data.line_state,
  );
  const swept = await sweepStaleLines();
  return NextResponse.json({ ...done, swept_stale: swept }, { status: 201 });
}
