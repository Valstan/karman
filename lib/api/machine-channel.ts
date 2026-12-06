import { NextResponse } from 'next/server';
import { runtimeSecret } from '@/lib/ecosystem/runtime-secrets';
import { bearerMatches } from '@/lib/api/bearer';

/**
 * Вход машинных каналов — ОДНО место (промт КАРМАНА #1390).
 *
 * ## Что было дублем
 *
 * Правило входа канала — «секрет задан? → взять Bearer → сверить за постоянное
 * время → ответить "не настроено" (503) или "чужой токен" (401)» — было написано
 * в проекте В ЧЕТЫРЁХ модулях и в ШЕСТИ роутах:
 *
 *  - `lib/hotline/auth.ts` → `hotlineConfigured` + `checkHotlineBearer`;
 *  - `lib/prompts/auth.ts` → `promptsConfigured` + `checkPromptsBearer`;
 *  - `lib/prompts/section-auth.ts` → `resolveSectionByToken` (третий вариант:
 *    отказ другой причиной — «не настроено» против «чужой токен»);
 *  - `lib/telegram/config.ts` → `checkInternalBearer` (четвёртый вариант, со
 *    своими копиями разбора и сверки — их не увидел гейт PR #445, потому что
 *    гейт искал объявления символов, а у копии своего объявления не было);
 *  - «канал не настроен» (503) — своей строкой в шести местах роутов.
 *
 * Шесть копий ответа «не настроен» — значит правка одной не трогает остальные:
 * поменяли текст ответа в одном роуте — а канал отвечает двумя разными
 * фразами, и по логам видно, что «это не настроено» и «это не настроено, но
 * по-другому». Ровно тот класс, что уже случался в проекте (нить #1358:
 * починили одну копию правила — вторая осталась со старым поведением).
 *
 * ## Что здесь
 *
 * - `MACHINE_CHANNELS` — каналы с общим секретом из vault: имя секрета и текст
 *   ответа «не настроен» (текст видит владелец и Мозг, поэтому он не меняется
 *   и живёт рядом с правилом, а не размазан по роутам);
 * - `checkMachineChannelBearer` — сама проверка (рантайм-секрет + Bearer);
 * - `machineChannelGuard` — вход целиком: null — запрос прошёл, иначе готовый
 *   ответ (503 «не настроено» или 401 «чужой токен»).
 *
 * ## Чего здесь НЕТ и почему
 *
 * - **Раздел промтов** (`/api/prompts/section`) — у него другой контракт: секрет
 *   свой у каждого раздела (`PROMPTS_TOKEN_<Раздел>`), а чужой токен — 403, а не
 *   401. Проверку он зовёт ту же (`checkMachineChannelBearer`), но ответ собирает
 *   сам: тело раздела — его дело, не этого модуля.
 * - **Telegram и напоминания** (`/api/telegram/ingest`, `/api/reminders/dispatch`) —
 *   там секрет из env (`REMINDERS_INTERNAL_SECRET`), не из vault, и «не
 *   настроено» отвечается 401, а не 503. Контракт другой — значит, и место
 *   другое; сравнение токена они берут из `lib/api/bearer.ts` (`bearerMatches`),
 *   как и все.
 * - **Vault-каналы** (`/api/secrets*`) — разбор Bearer у них МЯГКИЙ (схема
 *   нечувствительна к регистру, между схемой и токеном любое число пробелов):
 *   это ДРУГОЙ контракт, зафиксированный намеренно (`lib/api/request.ts`).
 *
 * Fail-closed, как и было: секрет не задан — 503 «не настроено» (канал выключен),
 * чужой токен — 401. Порядок тот же, что был: сначала «настроен?», потом токен.
 */

/**
 * Каналы с общим секретом из vault.
 *
 * Ключ — имя канала (его зовут роуты), значение — имя секрета и текст ответа
 * «не настроен». Тексты — байт в байт те, что отдавали роуты до сведения правила
 * в одно место: ответ видит Мозг и владелец, менять его без их слова нельзя.
 */
export const MACHINE_CHANNELS = {
  hotline: {
    secret: 'HOTLINE_RELAY_SECRET',
    notConfigured: 'hotline relay не настроен',
  },
  prompts: {
    secret: 'PROMPTS_INGEST_SECRET',
    notConfigured: 'канал промтов не настроен',
  },
} as const;

/** Имя канала из реестра выше. */
export type MachineChannel = keyof typeof MACHINE_CHANNELS;

/**
 * Ответ «не настроен» канала РАЗДЕЛА промтов.
 *
 * Раздел не в реестре выше: у него свой секрет на каждый раздел
 * (`PROMPTS_TOKEN_<Раздел>`), имя которого знает только канал раздела
 * (`lib/prompts/section-auth.ts`). Но ответ — тот же самый вопрос «канал
 * настроен?», и текст его живёт здесь, рядом с остальными: роут раздела
 * своего ответа не пишет.
 */
export const SECTION_CHANNEL_NOT_CONFIGURED = 'канал промтов раздела не настроен';

/** Причина отказа: «канал не настроен» (503) или «чужой токен» (401/403). */
export type MachineChannelDenial = 'not_configured' | 'unauthorized';

/** Итог проверки входа канала. */
export type MachineChannelCheck =
  | { ok: true }
  | { ok: false; reason: MachineChannelDenial };

/**
 * Задан ли секрет канала.
 *
 * Секрет — рантайм-резолвер (S1, D-119): восстановление из vault при старте,
 * env — фолбэк (см. `lib/ecosystem/runtime-secrets.ts`).
 */
export async function machineChannelConfigured(secretName: string): Promise<boolean> {
  return (await runtimeSecret(secretName)) !== null;
}

/**
 * Вход канала: взять рантайм-секрет → сверить Bearer за постоянное время.
 *
 * Причина отказа названа явно, потому что она разная: «не настроено» — это
 * выключенный канал (503), «чужой токен» — живой канал и неправильный ключ
 * (401 у канала, 403 у раздела).
 */
export async function checkMachineChannelBearer(
  authHeader: string | null | undefined,
  secretName: string,
): Promise<MachineChannelCheck> {
  const secret = await runtimeSecret(secretName);
  if (!secret) {
    return { ok: false, reason: 'not_configured' };
  }
  return bearerMatches(authHeader, secret) ? { ok: true } : { ok: false, reason: 'unauthorized' };
}

/** Ответ «канал не настроен» (503) — одно место на все каналы. */
export function notConfiguredResponse(message: string): NextResponse {
  return NextResponse.json({ error: message }, { status: 503 });
}

/**
 * Ответ «чужой токен» — 401 у канала, 403 у раздела (токен есть, но не на этот
 * раздел). Статус задаёт вызывающий: различие осмысленное, не копипаст.
 */
export function unauthorizedResponse(
  message: string,
  status: 401 | 403 = 401,
): NextResponse {
  return NextResponse.json({ error: message }, { status });
}

/**
 * Вход канала целиком: null — запрос прошёл, иначе готовый ответ.
 *
 * Роут зовёт его первым — до разбора тела и до записи в БД, — и получает
 * тот же ответ, что и раньше: 503 «не настроено» без секрета, 401 на чужой
 * токен.
 */
export async function machineChannelGuard(
  authHeader: string | null | undefined,
  channel: MachineChannel,
): Promise<Response | null> {
  const spec = MACHINE_CHANNELS[channel];
  const check = await checkMachineChannelBearer(authHeader, spec.secret);
  if (check.ok) {
    return null;
  }
  if (check.reason === 'not_configured') {
    return notConfiguredResponse(spec.notConfigured);
  }
  return unauthorizedResponse('unauthorized');
}
