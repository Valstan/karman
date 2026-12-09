import { NextResponse } from 'next/server';
import { promptChannelGuard } from '@/lib/prompts/channel';
import { NO_STORE } from '@/lib/api/no-store';
import { listPromptSections, syncPromptProjects } from '@/lib/services/prompts';

/**
 * Реестр разделов библиотеки промтов (машинный канал Мозга).
 *
 * POST — синхронизация канона: Мозг присылает список разделов экосистемы, и они
 * заводятся заранее (пустые тоже видны). Только добавление: чужие разделы не
 * трогаются и не пропадают — канон может прийти неполным.
 *
 * GET — текущий список разделов владельца (для проверки, что канон доехал).
 *
 * Тот же секрет, что у записи промтов: `PROMPTS_INGEST_SECRET`, fail-closed.
 * Вход целиком — в одном месте (`lib/api/machine-channel.ts`).
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const entry = await promptChannelGuard(req);
  if (!entry.ok) return entry.response;
  const owner = entry.owner;
  const sections = await listPromptSections(owner, { archived: false });
  return NextResponse.json({ sections }, NO_STORE);
}

export async function POST(req: Request) {
  const entry = await promptChannelGuard(req, { write: true });
  if (!entry.ok) return entry.response;
  const owner = entry.owner;
  const body: unknown = await req.json().catch(() => null);
  const projects =
    body && typeof body === 'object' && Array.isArray((body as { projects?: unknown }).projects)
      ? ((body as { projects: unknown[] }).projects.filter(
          (name): name is string => typeof name === 'string',
        ))
      : null;
  if (!projects) {
    return NextResponse.json({ error: 'ожидается { projects: [...] }' }, { status: 400 });
  }
  const added = await syncPromptProjects(owner, projects);
  const sections = await listPromptSections(owner, { archived: false });
  return NextResponse.json({ added, sections }, NO_STORE);
}
