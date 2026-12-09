import { NextResponse } from 'next/server';
import { clientIp } from '@/lib/api/client-ip';
import { machineChannelGuard } from '@/lib/api/machine-channel';
import { rateLimit } from '@/lib/secrets/rate-limit';
import { ownerAccount } from '@/lib/prompts/owner';
import type { SessionUser } from '@/lib/auth/rbac';

/**
 * Вход в машинный канал промтов — ОДНО место.
 *
 * ## Что было дублем
 *
 * Правило входа канала было написано в проекте ТРИЖДЫ — по одному разу в
 * каждом из трёх роутов канала (`app/api/prompts/route.ts`,
 * `app/api/prompts/projects/route.ts`, `app/api/prompts/rename/route.ts`):
 *
 * ```
 * секрет канала → (для записи) rate-limit → живой аккаунт владельца
 * ```
 *
 * Пять одинаковых блоков (два «прочитать», три «записать») — и все они
 * расходились молча: правка одного роута не трогала два других. Хуже: порядок
 * проверок — часть правила (сначала секрет, потом лимит, потом владелец), и
 * в копии он мог разъехаться, а от этого меняется смысл отказа: «канал не
 * настроен» (503) против «слишком много запросов» (429) против «нет живого
 * аккаунта владельца» (503).
 *
 * ## Что здесь
 *
 * `promptChannelGuard` — весь вход целиком. Порядок проверок прежний:
 *
 * 1. `machineChannelGuard` — секрет канала (`PROMPTS_INGEST_SECRET`):
 *    не задан → 503 «не настроено», чужой токен → 401;
 * 2. для записи — `rateLimit` по IP: 429 «Слишком много запросов»;
 * 3. `ownerAccount` — живой аккаунт владельца: нет → 503.
 *
 * ## Чего здесь НЕТ и почему
 *
 * - **Раздел промтов** (`/api/prompts/section`) — у него другой контракт: секрет
 *   свой у каждого раздела, а чужой токен — 403, а не 401. Проверку он зовёт ту
 *   же (`checkMachineChannelBearer`), но ответ собирает сам: тело раздела —
 *   его дело, не этого модуля.
 * - **Запись промта сама по себе** — `createPrompt` зовёт сервис, а не роут:
 *   правило «кто автор» живёт в сервисе.
 */

/** Итог входа в канал: аккаунт владельца либо готовый ответ. */
export type PromptChannelEntry =
  | { ok: true; owner: SessionUser }
  | { ok: false; response: Response };

/**
 * Вход в канал промтов.
 *
 * `write: true` — вход с записью: добавляется rate-limit по IP (у чтения его
 * не было, и добавлять его — значит менять поведение).
 */
export async function promptChannelGuard(
  req: Request,
  options: { write?: boolean } = {},
): Promise<PromptChannelEntry> {
  const denied = await machineChannelGuard(req.headers.get('authorization'), 'prompts');
  if (denied) return { ok: false, response: denied };
  if (options.write && !rateLimit(`prompts|${clientIp(req) ?? '-'}`)) {
    return {
      ok: false,
      response: NextResponse.json({ error: 'Слишком много запросов' }, { status: 429 }),
    };
  }
  const owner = await ownerAccount();
  if (!owner) {
    return {
      ok: false,
      response: NextResponse.json({ error: 'нет живого аккаунта владельца' }, { status: 503 }),
    };
  }
  return { ok: true, owner };
}
