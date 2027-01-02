# TokenHarbor для проектов: как забрать ключ у KARMAN

Заказ владельца 25.12.2026: Сарафан, Матрица РМЗ и DSH/MiniGen должны уметь брать
свободные ключи TokenHarbor у KARMAN, докармливать их до конца и не сбрасывать
семисуточное окно. Контракт — машинный, без сессии и без пароля: ключ выдаётся по токену
комнаты.

## 1. Выдача ключа

```http
GET /api/tokenharbor/keys/available
Authorization: Bearer skm_…            # токен комнаты с правом записи
X-TokenHarbor-Project: sarafan         # необязательно; иначе slug комнаты
```

Query (все необязательны):

- `current_account_id=<id>` — «верни тот же ключ, который я уже держу». Нужен на
  heartbeat/restart, чтобы не тратить новый аккаунт. Если окно этого аккаунта уже
  истекло, KARMAN запустит новое; если аккаунт исчерпан/отклонён — выдаст следующий
  свободный. Проверяется раньше остальных фильтров: подходящий аккаунт вернётся, даже
  если его id передан в `exclude` или он не проходит `min_idle_minutes`.
- `min_idle_minutes=<n>` — не брать аккаунты, которые использовались последние n минут
  (частотный лимит успевает остыть). Сверху ограничено 10080 (7 суток); `0` или нечисло —
  без фильтра. Аккаунт без `used_at` подходит.
- `exclude=<id,id>` — не брать перечисленные id: их уже держат другие провайдеры DSH.
  До 200 id; мусорные значения игнорируются.

Успех:

```json
{
  "key": "thk_…",
  "account": {
    "id": 42,
    "name": "основной",
    "title": "основной",
    "email": null,
    "used_at": "2026-12-25T10:00:00.000Z",
    "available_at": "2027-01-01T11:00:00.000Z",
    "project": "sarafan",
    "window_started_at": "2026-12-25T10:00:00.000Z",
    "window_ends_at": "2027-01-01T11:00:00.000Z",
    "used_pct": 48,
    "exhausted": false,
    "invalid": false
  },
  "lease": {
    "consumer": "sarafan",
    "leased_until": "2027-01-01T11:00:00.000Z"
  },
  "base_url": "https://tokenharbor.ai/v1",
  "model_hint": "deepseek-v4.1-flash:free",
  "reason": null
}
```

Нет свободного ключа:

```json
{
  "key": null,
  "account": null,
  "lease": null,
  "base_url": "https://tokenharbor.ai/v1",
  "model_hint": "deepseek-v4.1-flash:free",
  "reason": "all_busy"
}
```

`reason` — `all_busy` (аккаунты есть, но заняты/исчерпаны/отклонены или не прошли
`min_idle_minutes`/`exclude`) или `no_accounts` (база пуста). Ответ не кэшируется.

## 2. Доклад о ключе

```http
POST /api/tokenharbor/keys/report
Authorization: Bearer skm_…
X-TokenHarbor-Project: sarafan
Content-Type: application/json

{ "account_id": 42, "outcome": "exhausted" }
```

Вместо `account_id` можно передать `key` — сам API-ключ, который стоит в провайдере:
сторож DSH знает ключ, а не id аккаунта. Нужен хотя бы один из двух; ключ ищется среди
ключей пула владельца, не найден — 404.

`reset_at` (необязательно, ISO) — время **реального сброса бесплатного лимита у вендора**,
если потребитель его знает. KARMAN пишет его в `allowance_reset_at`: после этого времени
исчерпание перестаёт считаться, аккаунт снова берёт обход остатка. Без этого поля сбросом
считается конец окна KARMAN (7 суток с активации) — тогда исчерпанный аккаунт может лежать
мёртвым заметно дольше настоящего сброса. Название поля совпадает с `reset_at` в ответе
вендора (`GET /api/cli/free-tier`).

`outcome`:

- `exhausted` — ключ отработал/лимит исчерпан. KARMAN помечает аккаунт исчерпанным
  (`used_pct = 100`) и держит занятым до конца окна; после `reset_at` аккаунт снова
  доступен для выдачи.
- `invalid` — ключ отклонён вендором. Аккаунт не выдаётся до следующей успешной проверки
  остатка (или пока владелец не поправит ключ).
- `released` — проект перестал пользоваться ключом, но окно ещё идёт. KARMAN снимает
  занятость (`available_at = null`), ключ может взять другой проект; окно 7 суток +
  1 час НЕ сбрасывается.
- `rate_limited` — частотный лимит (HTTP 429): аккаунт НЕ считается исчерпанным по
  недельному лимиту, но его нельзя брать сразу снова. KARMAN снимает занятость и ставит
  `used_at = сейчас`; чтобы он не выдавался в ближайшие 2 часа, следующий `available`
  запрашивают с `min_idle_minutes=120`.

Ответ: `{ account_id, outcome, state: "active" | "busy", exhausted, invalid, reset_at }`.
`reset_at` — конец занятости/окна после доклада (`null` у `released` и `rate_limited`).

## 3. Каталог аккаунтов

```http
GET /api/tokenharbor/keys/catalog
Authorization: Bearer skm_…            # тот же токен комнаты с правом записи
```

Нужен, когда потребитель хочет понять, какие аккаунты пула уже стоят в его провайдерах:
`available` отдаёт только свободные, а занятые (но не в DSH) считает `all_busy`. Каталог
возвращает все аккаунты владельца, **без открытых ключей** — только SHA-256-хэш ключа:

```json
{
  "accounts": [
    {
      "id": 42,
      "name": "основной",
      "project": "sarafan",
      "used_at": "2026-12-25T10:00:00.000Z",
      "available_at": "2027-01-01T11:00:00.000Z",
      "used_pct": 48,
      "exhausted": false,
      "reset_at": "2027-01-01T11:00:00.000Z",
      "invalid": false,
      "checked_at": "2026-12-25T10:05:00.000Z",
      "key_hash": "…64 hex…"
    }
  ]
}
```

- `key_hash` — SHA-256 (hex) самого API-ключа; сторож сравнивает его с хэшами ключей
  своих провайдеров DSH, чтобы понять, какой аккаунт уже занят им, а какой можно забрать.
- `exhausted` уже учитывает прошедший `reset_at` (устаревшее «исчерпан» не блокирует).
- `reset_at` — когда сбросится лимит по последней проверке остатка (`null`, если проверки
  не было); `checked_at` — время последней проверки остатка; `used_pct` — последний
  известный процент использования.
- Каталог только читает и ничего не занимает. Выбранный аккаунт забирают через
  `available?current_account_id=<id>`.

## 4. Как это встраивается в клиент

1. **Старт/нужда в модели.** Проект вызывает `available` со своим
   `X-TokenHarbor-Project`. Получает `key`, `base_url`, `model_hint`.
2. **Провайдер.** Для DSH (и любого OpenAI/Anthropic-совместимого клиента) это
   провайдер с `base_url` из ответа и API-ключом `key`. Для Anthropic-совместимого
   клиента base URL — `https://tokenharbor.ai` (без `/v1`), ключ тот же.
3. **Heartbeat/restart.** Сохранить `account.id` и на следующем запросе передать
   `current_account_id=<id>`. KARMAN вернёт тот же ключ и не запустит новое окно.
4. **Ключ исчерпан или ограничен.** При отказе по квоте/лимиту отправить `report` с
   `outcome: "exhausted"`; при 429/частотном отказе — `outcome: "rate_limited"`, а новый
   ключ запрашивать с `min_idle_minutes=120`; при отклонённом ключе — `outcome: "invalid"`.
   Можно указать `account_id` или сам `key`. На следующем запросе попросить новый ключ
   (без `current_account_id` или с ним — KARMAN сам пропустит исчерпанный).
5. **Проект закончил раньше срока.** Отправить `report` с `outcome: "released"` —
   ключ вернётся в оборот другому проекту, окно останется прежним.
6. **Окно истекло.** Когда `window_ends_at` прошёл, следующий `available` запустит новое
   окно 7 суток + 1 час. Ничего сбрасывать вручную не нужно.
7. **Не логировать ключ.** Он секрет: только память процесса или шифротекст; в логи и
   метрики не писать.
8. **Ротация с каталогом.** Перед забором/сменой ключа сторож может прочитать `catalog`,
   сверить `key_hash` с ключами провайдеров DSH, исключить чужие аккаунты через `exclude`
   и взять кандидата через `available?current_account_id=<id>`.

## 5. Что важно помнить

- **Права.** Нужен токен комнаты с правом записи (`can_write`). Read-only получает 403.
  Пул принадлежит владельцу комнаты.
- **Остаток.** KARMAN проверяет `GET /api/cli/free-tier` раз в 5 минут по одному аккаунту
  за тик (только активные окна не старше 2 часов с остатком лимита); кнопка «Проверить»
  проверяет выбранный аккаунт в любой момент. `used_pct` в ответе `available` может
  отставать до последней проверки; точный процент — на странице `/tokenharbor` и в
  `account.used_pct`. Это бесплатное окно аккаунта; лимит
  конкретного ключа/модели или rate limit может сработать раньше. При отказе по лимиту
  клиент обязан отправить `report` с `outcome: "exhausted"` — KARMAN пометит аккаунт
  исчерпанным, даже если `free-tier` ещё показывает остаток. Частотный отказ (429) —
  это `rate_limited`, а не исчерпанный недельный лимит.
- **Окно.** `window_started_at/window_ends_at` — окно KARMAN (7 суток + 1 час буфера).
  `available_at` — занятость. Повторная выдача и `released` окно не сбрасывают.
  `rate_limited` окно тоже не трогает.
- **Пароль.** Общий пароль аккаунтов TokenHarbor — только для копирования владельцем со
  страницы `/tokenharbor`; в машинном контракте его нет и передавать его проектам не
  нужно.
- **Почему не логин/пароль.** Вендор отдаёт остаток по API-ключу
  (`GET /api/cli/free-tier`), поэтому мониторинг идёт по уже лежащим в KARMAN ключам.
  Логин/пароль для этого не требуются.

## 6. Мини-пример (TypeScript)

```ts
type Offer = {
  key: string | null;
  account: { id: number; window_ends_at: string | null; used_pct: number | null } | null;
  base_url: string;
  model_hint: string;
  reason: 'no_accounts' | 'all_busy' | null;
};

type CatalogEntry = {
  id: number;
  name: string;
  project: string | null;
  used_at: string | null;
  available_at: string | null;
  used_pct: number | null;
  exhausted: boolean;
  reset_at: string | null;
  invalid: boolean;
  checked_at: string | null;
  key_hash: string;
};

async function takeKey(
  project: string,
  options: { currentAccountId?: number; minIdleMinutes?: number; exclude?: number[] } = {},
): Promise<Offer> {
  const url = new URL('/api/tokenharbor/keys/available', KARMAN_URL);
  if (options.currentAccountId) {
    url.searchParams.set('current_account_id', String(options.currentAccountId));
  }
  if (options.minIdleMinutes) url.searchParams.set('min_idle_minutes', String(options.minIdleMinutes));
  if (options.exclude?.length) url.searchParams.set('exclude', options.exclude.join(','));
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${KARMAN_ROOM_TOKEN}`,
      'X-TokenHarbor-Project': project,
    },
  });
  if (!res.ok) throw new Error(`TokenHarbor: HTTP ${res.status}`);
  return res.json();
}

async function readCatalog(project: string): Promise<CatalogEntry[]> {
  const res = await fetch(new URL('/api/tokenharbor/keys/catalog', KARMAN_URL), {
    headers: {
      Authorization: `Bearer ${KARMAN_ROOM_TOKEN}`,
      'X-TokenHarbor-Project': project,
    },
  });
  if (!res.ok) throw new Error(`TokenHarbor: HTTP ${res.status}`);
  return ((await res.json()) as { accounts: CatalogEntry[] }).accounts;
}

async function reportKey(
  project: string,
  keyOrId: { accountId: number } | { key: string },
  outcome: 'exhausted' | 'invalid' | 'released' | 'rate_limited',
) {
  await fetch(new URL('/api/tokenharbor/keys/report', KARMAN_URL), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${KARMAN_ROOM_TOKEN}`,
      'X-TokenHarbor-Project': project,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ...keyOrId, outcome }),
  });
}
```

`KARMAN_URL` и `KARMAN_ROOM_TOKEN` — из секретов проекта, не из репозитория.
