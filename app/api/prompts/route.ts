import { NextResponse } from 'next/server';
import { promptChannelGuard } from '@/lib/prompts/channel';
import { NO_STORE } from '@/lib/api/no-store';
import { createPrompt, listPrompts } from '@/lib/services/prompts';
import { promptCreateSchema } from '@/lib/validation/prompt';

/**
 * Канал промтов Мозга (заказ владельца 2026-11-06).
 *
 * POST — Мозг складывает надиктованный промт в библиотеку КАРМАНА: проект
 * (раздел), необязательный заголовок и сам текст. GET — прочитать библиотеку
 * (Мозг подтягивает промты проекта, когда работает над ним).
 *
 * Библиотека ЛИЧНАЯ, но канал машинный: сессии у него нет, и промт пишется по
 * голосу владельца. Поэтому запись идёт от имени ЖИВОГО АККАУНТА владельца
 * (активный суперпользователь с наименьшим id) — того самого, под которым он
 * входит в КАРМАН. Промт без хозяина не пишется: если живого аккаунта нет,
 * канал отвечает 503, а не создаёт запись «от кого-то третьего».
 *
 * GET отдаёт библиотеку ВЛАДЕЛЬЦА (того же аккаунта) — иначе Мозг читал бы
 * чужое.
 *
 * proxy.ts не трогает /api/* → защищаемся сами общим секретом канала
 * (PROMPTS_INGEST_SECRET). Fail-closed: секрет не задан — 503 (не настроено),
 * чужой токен — 401. Вход целиком — в одном месте
 * (`lib/api/machine-channel.ts` + `lib/prompts/channel.ts`).
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const entry = await promptChannelGuard(req);
  if (!entry.ok) return entry.response;
  const owner = entry.owner;
  const url = new URL(req.url);
  const project = url.searchParams.get('project') ?? undefined;
  const archived = url.searchParams.get('archived') === '1';
  const prompts = await listPrompts(owner, { archived, project });
  return NextResponse.json({ prompts }, NO_STORE);
}

export async function POST(req: Request) {
  const entry = await promptChannelGuard(req, { write: true });
  if (!entry.ok) return entry.response;
  const owner = entry.owner;
  const body: unknown = await req.json().catch(() => null);
  const parsed = promptCreateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: 'bad prompt', issues: parsed.error.issues }, { status: 400 });
  }
  const created = await createPrompt(
    owner,
    {
      project: parsed.data.project,
      title: parsed.data.title,
      body: parsed.data.body,
      partOf: parsed.data.part_of,
    },
    'brain',
  );
  return NextResponse.json(
    {
      id: created.id,
      project: created.project,
      title: created.title,
      created_at: created.createdAt,
      // План, влитый в начитку: id — промт-начитка, part_id — id слитой записи
      // (его можно цитировать в продолжениях задачи).
      merged: created.merged ?? false,
      part_id: created.partId ?? null,
    },
    { status: 201 },
  );
}
