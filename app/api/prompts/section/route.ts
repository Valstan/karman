import { NextResponse } from 'next/server';
import { clientIp } from '@/lib/api/client-ip';
import {
  SECTION_CHANNEL_NOT_CONFIGURED,
  notConfiguredResponse,
  unauthorizedResponse,
} from '@/lib/api/machine-channel';
import { rateLimit } from '@/lib/secrets/rate-limit';
import { resolveSectionByToken } from '@/lib/prompts/section-auth';
import { ownerAccount } from '@/lib/prompts/owner';
import { listSectionPrompts, setPromptArchivedInSection } from '@/lib/services/prompts';
import { idValue } from '@/lib/validation/common';

/**
 * Раздел библиотеки промтов — машинный доступ ПРОЕКТА (заказ владельца
 * 2026-11-08).
 *
 * GET  `?project=<Раздел>&archived=1` — промты раздела: живые (по умолчанию) или
 *      архивные. Раздел берётся из ТОКЕНА, а не из доверия к запросу: токен
 *      раздела — единственное право на этот раздел.
 *
 * POST `{ project, id, archived? }` — отправить промт раздела в архив (или
 *      вернуть из архива). Проект архивирует промт **после выполнения** задания:
 *      архив = «сделано», а не «взял в работу».
 *
 * Отличия от `/api/prompts` (канал Мозга): там секрет один и он ПИШЕТ от имени
 * владельца; здесь у каждого раздела свой токен, и раздел читает и архивирует
 * только свой. Секрет раздела лежит в комнате проекта (vault) и раздаётся тем
 * же каналом, что остальные секреты.
 *
 * Fail-closed: секрет раздела не задан — 503 («не настроено»); токен чужой или
 * не от того раздела — 403; промт не найден в разделе — 404.
 *
 * Границы раздела ДВЕ, и обе обязательны: имя раздела И владелец. Имя раздела
 * одинаково у всех аккаунтов, а токен закреплён за ИМЕНЕМ — поэтому проект с
 * токеном «MatricaRMZ» видит (и архивирует) промты ВЛАДЕЛЬЦА этого раздела, а
 * не всякой библиотеки, где нашлось одноимённый раздел. Живого аккаунта
 * владельца нет — 503, как и на остальных каналах промтов.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { headers: { 'Cache-Control': 'no-store' } };

function denied(reason: 'not_configured' | 'unauthorized'): Response {
  if (reason === 'not_configured') {
    return notConfiguredResponse(SECTION_CHANNEL_NOT_CONFIGURED);
  }
  return unauthorizedResponse('unauthorized', 403);
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const resolved = await resolveSectionByToken(
    req.headers.get('authorization'),
    url.searchParams.get('project'),
  );
  if (!resolved.ok) {
    return denied(resolved.reason);
  }
  const owner = await ownerAccount();
  if (!owner) {
    return NextResponse.json({ error: 'нет живого аккаунта владельца' }, { status: 503 });
  }
  const archived = url.searchParams.get('archived') === '1';
  const prompts = await listSectionPrompts(owner, resolved.section, { archived });
  return NextResponse.json({ project: resolved.section, prompts }, NO_STORE);
}

export async function POST(req: Request) {
  const body: unknown = await req.json().catch(() => null);
  const raw = (body ?? {}) as { project?: unknown; id?: unknown; archived?: unknown };
  const project = typeof raw.project === 'string' ? raw.project : '';
  const parsedId = idValue().safeParse(raw.id);
  const archived = raw.archived !== false;

  const resolved = await resolveSectionByToken(req.headers.get('authorization'), project);
  if (!resolved.ok) {
    return denied(resolved.reason);
  }
  if (!parsedId.success) {
    return NextResponse.json({ error: 'bad id' }, { status: 400 });
  }
  const id = parsedId.data;
  if (!rateLimit(`prompts-section|${clientIp(req) ?? '-'}`)) {
    return NextResponse.json({ error: 'Слишком много запросов' }, { status: 429 });
  }
  // Живой аккаунт владельца — после rate-limit: ограничитель должен защищать
  // базу и от этого запроса тоже.
  const owner = await ownerAccount();
  if (!owner) {
    return NextResponse.json({ error: 'нет живого аккаунта владельца' }, { status: 503 });
  }
  const ok = await setPromptArchivedInSection(owner, resolved.section, id, archived);
  if (!ok) {
    return NextResponse.json({ error: 'промт не найден в разделе' }, { status: 404 });
  }
  return NextResponse.json({ ok: true, project: resolved.section, id, archived }, NO_STORE);
}
