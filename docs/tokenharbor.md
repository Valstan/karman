# TokenHarbor — пул API-ключей

> Заказ владельца 22.12.2026. КАРМАН хранит аккаунты TokenHarbor, которые владелец
> добавляет **вручную**, следит за бесплатным лимитом и выдаёт ключи проектам в аренду.
> Аккаунты TokenHarbor КАРМАН не создаёт.

## Зачем

TokenHarbor — OpenAI-совместимый шлюз (`https://tokenharbor.ai/v1`). У каждого
аккаунта свой API-ключ и свой бесплатный лимит: скользящее окно 7×24 часа,
расход измеряется в процентах (0–100). Когда окно исчерпано, провайдер отвечает
HTTP 429 `free_tier_limit_reached`; следующий период начинается в `reset_at`.

Владелец заводит аккаунты и ключи сам и вносит их в раздел **TokenHarbor** в КАРМАНе
(страница `/tokenharbor`, только суперпользователь). Дальше:

- ключи лежат в БД зашифрованными (AES-256-GCM, AAD привязан к id строки), в UI и
  аудит попадает только подсказка `••••abcd`;
- КАРМАН читает официальный read-only лимит
  `GET https://tokenharbor.ai/api/cli/free-tier` (других эндпоинтов TokenHarbor
  не вызывает) и хранит снимок: `used_pct`, `exhausted`, `reset_at`, план;
- проект-потребитель берёт ключ по HTTP, пользуется им и сообщает, когда ключ
  исчерпан или недействителен;
- аренда — на потребителя (DSH-хост, а не отдельную сессию): у DSH один глобальный
  ключ на все сессии, поэтому `busy_by` — имя потребителя.

## Данные и миграция

Таблица `tokenharbor_account` (миграция `lib/db/migrations/0040_tokenharbor_account.sql`,
аддитивная). Один аккаунт TokenHarbor — одна строка; уникальность `(user_id, email)`.

Поля: `email`, `title`, шифротекст ключа `key_ct/key_iv/key_tag`, `key_hint`,
`state` (`active` | `exhausted` | `invalid` | `disabled`), аренда
(`busy_by`, `busy_at`, `lease_expires_at`, `last_issued_at`), снимок лимита
(`used_pct`, `exhausted`, `reset_at`, `period_started_at`, `period_ends_at`,
`plan_name`, `on_plan`, `plan_used_pct`, `plan_exhausted`, `models`,
`activated`), `last_checked_at`, `last_check_error`.

Правила состояний:

- `active` — ключ можно выдавать (если не занят чужой арендой);
- `exhausted` — лимит исчерпан (или `on_plan && plan_exhausted`); после `reset_at`
  список показывает «ждёт проверки», в БД состояние меняет только живая проверка;
- `invalid` — 401/403 от TokenHarbor или доклад потребителя; успешный 200 возвращает
  ключ в `active`;
- `disabled` — выключен владельцем (руками в БД); проверка его не оживляет.

Сервис — `lib/services/tokenharbor.ts`, валидация — `lib/validation/tokenharbor.ts`,
Server Actions — `lib/actions/tokenharbor.ts`, тесты — `lib/services/tokenharbor.test.ts`.

## Машинный API

Авторизация — `Authorization: Bearer skm_…`, токен комнаты **с правом записи**
(read-only → 403, неизвестный → 401). Каждая выдача/доклад/отказ пишется в аудит
комнаты (`tokenharbor_key_issued` / `tokenharbor_key_reported` /
`tokenharbor_denied`) без значения ключа.

### GET /api/tokenharbor/keys/available

Заголовок `X-TokenHarbor-Project: <имя потребителя>` (необязателен; иначе slug
комнаты). Возвращает 200:

```json
{
  "key": "thk_live_…",
  "account": {
    "id": 1, "title": "…", "email": "…",
    "used_pct": 12, "exhausted": false, "reset_at": "2026-12-29T20:15:30.000Z",
    "plan_name": null, "on_plan": false, "plan_used_pct": 0, "plan_exhausted": false
  },
  "lease": { "consumer": "MiniGen-DSH", "leased_until": "2026-12-30T…Z" },
  "base_url": "https://tokenharbor.ai/v1",
  "model_hint": "deepseek-v4.1-flash:free",
  "reason": null
}
```

Если ключа нет — тоже 200, но `key: null`, `account: null`, `lease: null` и
`reason: "no_accounts" | "all_exhausted" | "all_busy"`.

- **Один потребитель — одна живая аренда.** Повторный запрос того же потребителя
  проверяет ключ и возвращает **тот же** ключ, продлевая аренду на 7 дней.
- Свободный аккаунт выбирается по кругу (`last_issued_at asc nulls first, id asc`),
  перед выдачей делается живая проверка лимита; занятый чужим потребителем ключ не
  отдаётся.
- Токен комнаты с правом записи; лимит запросов — общий in-memory rate-limit, как у
  MiniMax. Ответ `no-store`.

### POST /api/tokenharbor/keys/report

Тело: `{ "account_id": 1, "outcome": "exhausted" | "invalid" | "released" }`
(`reset_at` — необязательный ISO-момент). Заголовок `X-TokenHarbor-Project` должен
совпадать с тем, под которым брали ключ (чужой потребитель → 409).

- `exhausted` — пометить исчерпанным (`reset_at` сохранить/обновить), снять аренду;
- `invalid` — пометить недействительным, снять аренду;
- `released` — просто снять аренду, состояние не менять.

Ответ: `{ account_id, outcome, state, exhausted, reset_at }`.

### POST /api/internal/tokenharbor/refresh

Внутренний вызов (`checkInternalBearer`, как у `/api/internal/minimax/daily-bonus`):
`{ "userId"?: 1, "limit"?: 100 }`. Проверяет лимиты всех (или одного владельца)
включённых аккаунтов и возвращает сводку `{ checked, active, exhausted, invalid, errors }`.
Для будущего крона; ручной аналог — кнопка «Проверить все» в UI.

## Интерфейс

`app/(app)/tokenharbor/page.tsx` + `components/app/tokenharbor-panel.tsx` +
`components/app/tokenharbor-form-dialog.tsx`. Только суперпользователь (иначе 404),
пункт меню «TokenHarbor».

**Как добавить аккаунт:** открыть `https://карман.вмалмыже.рф/tokenharbor` → «Добавить
аккаунт» → Email аккаунта (обязательно) → Название (необязательно) → API-ключ
TokenHarbor (обычно `thk_live_…`, одно поле, после сохранения не показывается) →
«Добавить». КАРМАН сразу делает best-effort проверку лимита. Кнопка «Проверить» у
строки обновляет снимок; «Проверить все» — проходит по всем включённым. «Удалить» —
удаляет строку (ключ исчезает из пула).

### Сторож DSH (MiniGen)

В DSH установлен Host-плагин `@local/minigen-tokenharbor-watch` (исходник —
`C:\Users\valstan\bin\minigen-dsh-tokenharbor`). Он:

- читает `KARMAN_API_URL` и `SECRETS_TOKEN` из
  `C:\Users\valstan\.brain_matrica\secrets.env`;
- берёт ключ у КАРМАНа с `X-TokenHarbor-Project: MiniGen-DSH`;
- кладёт ключ в credential `TOKENHARBOR_API_KEY` (DSH перечитывает его на каждый
  запрос — перезапуск после подмены не нужен);
- на `turn/end` с ошибкой `free_tier_limit_reached` (или 401/403) шлёт в ту же
  сессию «продолжай»; штатно завершённые сессии не трогает;
- при одновременных ошибках нескольких сессий меняет ключ один раз и продолжает все;
- раз в 2 минуты подхватывает сессии, остановленные по ошибке ключа (в том числе до
  запуска плагина, если `resumeExistingOnStart: true`), раз в 6 часов продлевает
  аренду; не больше 5 продолжений одной сессии за 30 минут.

Состояние (без ключей) — `C:\Users\valstan\.minigen\dsh-tokenharbor-watch.json`,
лог — `C:\Users\valstan\.minigen\dsh-tokenharbor-watch.log`. Статус из
консоли: `python C:\Users\valstan\bin\minigen_dsh_watch.py`.

**Важно:** после установки плагина DSH нужно один раз перезапустить — плагин
вступает в силу при следующем старте Host. Аренда ключа живёт 7 дней, поэтому при
долгом простое DSH ключ остаётся за ним; при следующем запуске сторож её продлит.

## Безопасность

- Ключ в БД — только шифротекст; `key_hint` — последние 4 символа. В аудит, лог
  плагина и состояние плагина ключ не пишется.
- Раздел и Server Actions — только суперпользователь. Владелец пула для машинного
  контура — владелец комнаты (`resolvePoolOwner`), токен комнаты должен быть
  пишущим.
- Владелец добавил ключ — КАРМАН не создаёт аккаунты TokenHarbor, не обходит лимиты и
  не вызывает ничего, кроме read-only проверки лимита.

## Выкатка

Миграция `0040_tokenharbor_account.sql` — вручную через workflow
`apply-migration.yml` (после мержа PR). Деплой `deploy-prod.yml` блокируется
migration guard, пока миграция не применена. После деплоя добавить аккаунты в
`/tokenharbor`; пул пуст до первой записи владельца.
