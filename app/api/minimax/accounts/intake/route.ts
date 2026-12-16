import { NextResponse } from 'next/server';
import { bearerToken } from '@/lib/api/request';
import { clientIp } from '@/lib/api/client-ip';
import { rateLimit } from '@/lib/secrets/rate-limit';
import { NO_STORE } from '@/lib/api/no-store';
import { minimaxIntakeSchema } from '@/lib/validation/account';
import { intakeAccounts } from '@/lib/services/minimax-intake';

// Расшифровка пароля и токенов (node:crypto) требует Node runtime.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * **Приём аккаунта в пул КАРМАНА** (заказ владельца 15.12.2026).
 *
 *   POST /api/minimax/accounts/intake
 *     {
 *       "accounts": [
 *         {
 *           "email": "001@id45d.myjino.ru",
 *           "password": "…",              // необязательно: пароль аккаунта MiniMax
 *           "title": "001",               // необязательно
 *           "access_token": "…",          // пара вендора (если есть)
 *           "refresh_token": "…",
 *           "expires_at_ms": 1765800000000,
 *           "busy": false                 // занят другим потребителем
 *         }
 *       ]
 *     }
 *     → { created, updated, skipped, failed: [...], accounts: [...] }
 *
 * Зачем: до 15.12 в бою КАРМАНА не было ручки, которая принимает аккаунт —
 * импорт списка жил только в интерфейсе владельца (Server Action), а пара
 * токенов могла попасть в базу только через device-flow с ручным подтверждением
 * в браузере. Владелец решил: КАРМАН — единый пул, локальный пул сам в него
 * пополняется.
 *
 * Что делает ручка:
 *
 * - **аккаунт** — по почте (один аккаунт на почту): нет → создаём (пароль, если
 *   прислали, шифруется мастер-ключом; не прислали — учётные данные только по паре:
 *   пароль не обязателен, см. «Пароль — НЕ гейт приёма» в
 *   `lib/services/minimax-intake.ts`), есть → обновляем пароль/название, не трогая
 *   учёт;
 * - **пара токенов** — если прислана, кладём в `account_token`: аккаунт сразу
 *   «годен к выдаче», а цепочку КАРМАН продлевает сам (refresh одноразовый, но
 *   вендор отдаёт новую пару целиком);
 * - **занятость** — `busy: true` ⇒ аккаунт встаёт ЗАНЯТЫМ (держат десктоп,
 *   прод Сарафана или лайт-клиент), а не свободным.
 *
 * **Идемпотентно по почте:** повтор той же карточки не создаёт второго аккаунта
 * и не заводит вторую пару — обновляет существующие. Поэтому досыл после
 * обрыва связи безопасна, а принятое не задваивается.
 *
 * Коды ответа:
 *
 * - **200** — порция принята (по каждому аккаунту — свой итог в `accounts`);
 * - **400** — тело не прошло проверку (нет `accounts`, больше 50 за раз,
 *   почта/пароль не той длины);
 * - **401** — токен недействителен (или у комнаты нет владельца);
 * - **403** — токен комнаты только для чтения (нужен с правом записи);
 * - **429** — превышен лимит запросов;
 * - **500** — неожиданная ошибка сервиса.
 *
 * Авторизация: `Authorization: Bearer skm_…` — токен комнаты **с правом
 * записи** (приём кладёт в базу учётные данные — операция класса записи).
 * Ответ не кэшируется.
 */
export async function POST(req: Request) {
  const token = bearerToken(req);
  if (!token) {
    return NextResponse.json({ error: 'Требуется Bearer-токен' }, { status: 401 });
  }
  const ip = clientIp(req);
  if (!rateLimit(`minimax-intake|${token.slice(0, 16)}|${ip ?? '-'}`)) {
    return NextResponse.json({ error: 'Слишком много запросов' }, { status: 429 });
  }

  const body = await req.json().catch(() => null);
  const parsed = minimaxIntakeSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? 'Некорректное тело запроса' },
      { status: 400 },
    );
  }

  const result = await intakeAccounts(token, ip, parsed.data.accounts);
  if (!result.ok) {
    return NextResponse.json({ error: result.error.error }, { status: result.error.status });
  }
  return NextResponse.json(result.outcome, NO_STORE);
}
