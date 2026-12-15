import { NextResponse } from 'next/server';
import { bearerToken } from '@/lib/api/request';
import { clientIp } from '@/lib/api/client-ip';
import { rateLimit } from '@/lib/secrets/rate-limit';
import { NO_STORE } from '@/lib/api/no-store';
import { issueAccount } from '@/lib/services/minimax';

// Расшифровка пароля аккаунта (node:crypto) требует Node runtime.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * «Дай аккаунт MiniMax» — машинный доступ к пулу (заказ владельца 13.11).
 *
 *   GET /api/minimax/accounts/available[?exclude=67,68][&emails=a@b.c,d@e.f]
 *     → { account: { id, title, email, activation_index, points_next,
 *                    streak, next_bonus_in_days, used_on, quota_exhausted,
 *                    unverified, hint_source },
 *         tier: null | 'unverified',
 *         reason: null | 'accounts_exhausted' | 'no_tokens_ready'
 *                 | 'no_handable_accounts' | 'no_free_accounts',
 *         recommended: true, why: "…",
 *         free, soon, project, today }
 *
 * Аккаунт — **один**, первый в общей карусели (заказ владельца 20.11: одна карусель
 * без разделения на 400 и 1000, прод и программирование берут из одной очереди).
 *
 * **Правило выдачи (решение владельца 15.12.2026, 14:54):**
 *
 * 1. **Никакой предварительной проверки и никакого забора клетки.** КАРМАН отдаёт
 *    следующий аккаунт, который в текущем окне суток (05:00 → 05:00 МСК) ещё не
 *    отдавался, и СРАЗУ помечает его использованным в этом окне.
 * 2. **Работоспособность проверяет потребитель — у себя, в своей сети.** Не
 *    работает — просто просит следующий: следующий запрос = следующий аккаунт.
 * 3. **В одном окне один аккаунт не выдаётся дважды**, на следующем окне он снова
 *    доступен.
 *
 * Раньше выдача упиралась в забор суточной клетки у вендора (`signin/claim`):
 * вендор режет такие заборы лимитом по сети (`HTTP 429`, код 1400011431) и
 * отдаёт 5xx (код 1406010471) — и потребитель получал `vendor_unavailable`,
 * хотя пул был полон (живой случай 15.12.2026: 25 ответов 429 подряд, ноль
 * очков). Бокс режет по IP, а с домашней сети владельца вендор проходит — значит
 * проверять надо ТАМ, где работает потребитель.
 *
 * **Очки и клетка в ответе — `null`:** мы их не знаем (забора нет). Сколько очков
 * на аккаунте, потребитель знает сам и присылает нам наблюдением
 * (`POST /api/minimax/activations`).
 *
 * **Пароля в ответе нет:** Сарафан работает по почте, программного логина по
 * паролю у MiniMax нет (13.11) — выносить секрет из vault без нужды нельзя.
 *
 * **Фильтры запроса** (просили на линии 13.11 — «нужен способ его пропустить»):
 * `exclude` — id аккаунтов, которые проекту не подходят; `emails` — почты, которые
 * у проекта есть (отдаём только такие аккаунты).
 *
 * **Пожелания потребителя:** заголовок `X-MiniMax-Area: <область>` попадает в аудит
 * (кто и под что брал). Больше ничего: класс очков потребитель не задаёт.
 *
 * Честная пустота: сегодня брать нечего → 200 с `account: null` и `reason`, а не
 * 404 и не 500 — «аккаунтов нет» и «сервис сломался» должны различаться на стороне
 * проекта. Причина `accounts_exhausted` означает «в этом окне (05:00 → 05:00 МСК)
 * все аккаунты уже отданы, вернутся в 05:00».
 *
 * Авторизация: `Authorization: Bearer skm_…` — токен комнаты **с правом записи**
 * (выдача учётных данных и запись в журнал — операции класса записи; read-only →
 * 403). Каждая выдача попадает в аудит комнаты. Ответ не кэшируется.
 */
export async function GET(req: Request) {
  const token = bearerToken(req);
  if (!token) {
    return NextResponse.json({ error: 'Требуется Bearer-токен' }, { status: 401 });
  }
  const ip = clientIp(req);
  if (!rateLimit(`minimax-available|${token.slice(0, 16)}|${ip ?? '-'}`)) {
    return NextResponse.json({ error: 'Слишком много запросов' }, { status: 429 });
  }

  const params = new URL(req.url).searchParams;
  const result = await issueAccount(token, ip, {
    excludeIds: parseIdList(params.get('exclude')),
    emails: parseList(params.get('emails')),
    // Разметка потребителя — в аудит (кто и под что брал). Класс очков потребитель
    // не задаёт: очки мы не обещаем (забора клетки в выдаче нет).
    area: headerValue(req, 'x-minimax-area'),
    project: headerValue(req, 'x-minimax-project'),
  });
  if (!result.ok) {
    return NextResponse.json({ error: result.error.error }, { status: result.error.status });
  }
  return NextResponse.json(result.offer, NO_STORE);
}

/** Список id из строки «67,68» — только целые положительные, мусор молча пропускаем. */
function parseIdList(raw: string | null): number[] | undefined {
  if (!raw) return undefined;
  const ids = raw
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((value) => Number.isInteger(value) && value > 0);
  return ids.length ? ids : undefined;
}

/** Значение заголовка (обрезанное, без хвоста) — для разбора потребителя. */
function headerValue(req: Request, name: string): string | null {
  const value = req.headers.get(name);
  if (!value) return null;
  const trimmed = value.trim().slice(0, 64);
  return trimmed ? trimmed : null;
}

/** Список почт из строки «a@b.c,d@e.f». */
function parseList(raw: string | null): string[] | undefined {
  if (!raw) return undefined;
  const items = raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  return items.length ? items : undefined;
}
