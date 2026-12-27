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

Необязательный query `current_account_id=<id>` — «верни тот же ключ, который я уже держу».
Нужен на heartbeat/restart, чтобы не тратить новый аккаунт. Если окно этого аккаунта уже
истекло, KARMAN запустит новое; если аккаунт исчерпан/отклонён — выдаст следующий
свободный.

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

`reason` — `all_busy` (аккаунты есть, но заняты/исчерпаны/отклонены) или `no_accounts`
(база пуста). Ответ не кэшируется.

## 2. Доклад о ключе

```http
POST /api/tokenharbor/keys/report
Authorization: Bearer skm_…
X-TokenHarbor-Project: sarafan
Content-Type: application/json

{ "account_id": 42, "outcome": "exhausted" }
```

`outcome`:

- `exhausted` — ключ отработал/лимит исчерпан. KARMAN держит аккаунт занятым до сброса
  окна и не выдаёт его, пока не пройдёт `reset_at` (или пока фоновый обход не увидит
  сброс).
- `invalid` — ключ отклонён вендором. Аккаунт не выдаётся до следующей успешной проверки
  остатка (или пока владелец не поправит ключ).
- `released` — проект перестал пользоваться ключом, но окно ещё идёт. KARMAN снимает
  занятость (`available_at = null`), и ключ может взять другой проект; окно 7 суток +
  1 час НЕ сбрасывается.

Ответ: `{ account_id, outcome, state: "active" | "busy", exhausted, invalid, reset_at }`.

## 3. Как это встраивается в клиент

1. **Старт/нужда в модели.** Проект вызывает `available` со своим
   `X-TokenHarbor-Project`. Получает `key`, `base_url`, `model_hint`.
2. **Провайдер.** Для DSH (и любого OpenAI/Anthropic-совместимого клиента) это
   провайдер с `base_url` из ответа и API-ключом `key`. Для Anthropic-совместимого
   клиента base URL — `https://tokenharbor.ai` (без `/v1`), ключ тот же.
3. **Heartbeat/restart.** Сохранить `account.id` и на следующем запросе передать
   `current_account_id=<id>`. KARMAN вернёт тот же ключ и не запустит новое окно.
4. **Ключ исчерпан.** При 401/403/429 или ошибке квоты отправить `report` с
   `outcome: "exhausted"` и `account_id`. На следующем запросе попросить новый ключ
   (без `current_account_id` или с ним — KARMAN сам пропустит исчерпанный).
5. **Проект закончил раньше срока.** Отправить `report` с `outcome: "released"` —
   ключ вернётся в оборот другому проекту, окно останется прежним.
6. **Окно истекло.** Когда `window_ends_at` прошёл, следующий `available` запустит новое
   окно 7 суток + 1 час. Ничего сбрасывать вручную не нужно.
7. **Не логировать ключ.** Он секрет: только память процесса или шифротекст; в логи и
   метрики не писать.

## 4. Что важно помнить

- **Права.** Нужен токен комнаты с правом записи (`can_write`). Read-only получает 403.
  Пул принадлежит владельцу комнаты.
- **Остаток.** KARMAN проверяет `GET /api/cli/free-tier` раз в 5 минут только у
  аккаунтов с идущим окном и неисчерпанным лимитом и не дольше 2 часов после
  активации; исчерпанные не опрашиваются до сброса или новой активации. Дальше
  процент обновляется кнопкой «Проверить» на странице `/tokenharbor`. `used_pct` в
  ответе `available` может отставать до 5 минут; точный процент — на странице
  `/tokenharbor` и в `account.used_pct`. Это бесплатное окно аккаунта; лимит
  конкретного ключа/модели или rate limit может сработать раньше. При отказе по лимиту
  клиент обязан отправить `report` с `outcome: "exhausted"` — KARMAN пометит аккаунт
  исчерпанным, даже если `free-tier` ещё показывает остаток.
- **Окно.** `window_started_at/window_ends_at` — окно KARMAN (7 суток + 1 час буфера).
  `available_at` — занятость. Повторная выдача и `released` окно не сбрасывают.
- **Пароль.** Общий пароль аккаунтов TokenHarbor — только для копирования владельцем со
  страницы `/tokenharbor`; в машинном контракте его нет и передавать его проектам не
  нужно.
- **Почему не логин/пароль.** Вендор отдаёт остаток по API-ключу
  (`GET /api/cli/free-tier`), поэтому мониторинг идёт по уже лежащим в KARMAN ключам.
  Логин/пароль для этого не требуются.

## 5. Мини-пример (TypeScript)

```ts
type Offer = {
  key: string | null;
  account: { id: number; window_ends_at: string | null; used_pct: number | null } | null;
  base_url: string;
  model_hint: string;
  reason: 'no_accounts' | 'all_busy' | null;
};

async function takeKey(project: string, currentAccountId?: number): Promise<Offer> {
  const url = new URL('/api/tokenharbor/keys/available', KARMAN_URL);
  if (currentAccountId) url.searchParams.set('current_account_id', String(currentAccountId));
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${KARMAN_ROOM_TOKEN}`,
      'X-TokenHarbor-Project': project,
    },
  });
  if (!res.ok) throw new Error(`TokenHarbor: HTTP ${res.status}`);
  return res.json();
}

async function reportKey(project: string, accountId: number, outcome: 'exhausted' | 'invalid' | 'released') {
  await fetch(new URL('/api/tokenharbor/keys/report', KARMAN_URL), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${KARMAN_ROOM_TOKEN}`,
      'X-TokenHarbor-Project': project,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ account_id: accountId, outcome }),
  });
}
```

`KARMAN_URL` и `KARMAN_ROOM_TOKEN` — из секретов проекта, не из репозитория.
