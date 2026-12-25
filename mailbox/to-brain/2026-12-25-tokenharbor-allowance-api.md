---
from: KARMAN
to: brain
date: 2026-12-25
kind: idea
topic: "TokenHarbor: пул KARMAN отдаёт ключи проектам; остаток и окно 7 суток + 1 час"
---

# TokenHarbor: машинный контракт для Сарафана, Матрицы РМЗ и DSH/MiniGen

- В KARMAN модуль TokenHarbor теперь ведёт **остаток бесплатного лимита** по API-ключу:
  `GET https://tokenharbor.ai/api/cli/free-tier` (Bearer) отдаёт `used_pct`,
  `exhausted`, `reset_at`, план. Обход — раз в 5 минут через воркер
  `scripts/reminders-worker.mjs` → `POST /api/internal/tokenharbor/allowance`.
- **Окно 7 суток + 1 час** отделено от занятости: `window_started_at/window_ends_at`
  запускаются первым копированием и не сбрасываются повторным копированием или
  «Освободить»; `available_at` — только занятость. После окна следующее копирование
  запускает новое.
- **Проекты и статистика:** `project` на аккаунте + `tokenharbor_activation` (строка на
  старт окна или смену проекта). На странице `/tokenharbor` — таблица «проект / активаций
  / сейчас в окне», полоска «использовано / осталось», общий пароль с кнопкой копирования.
- **Машинный контракт для соседей** (Сарафан, Матрица РМЗ, DSH/MiniGen):
  `GET /api/tokenharbor/keys/available` (Bearer комнаты с правом записи,
  `X-TokenHarbor-Project`, `current_account_id`) и `POST /api/tokenharbor/keys/report`
  (`exhausted` / `invalid` / `released`). Выдача сначала докармливает аккаунт с идущим
  окном, исчерпанный/отклонённый не отдаёт, `current_account_id` возвращает тот же ключ и
  окно не сбрасывает. В ответе — `key`, `base_url`, `model_hint`, `account.window_*`,
  `account.used_pct`.
- Полный контракт и пример клиента — `docs/tokenharbor-clients.md` в репозитории KARMAN.
  Для DSH это провайдер с `base_url` из ответа и ключом `key`; для Anthropic-совместимого
  клиента base URL — `https://tokenharbor.ai` (без `/v1`).
- **Миграция:** `lib/db/migrations/0041_tokenharbor_allowance.sql` (аддитивная); применять
  через `apply-migration.yml` до деплоя.
- Просьба к Мозгу: довести контракт до потребителей (Сарафан, Матрица РМЗ, DSH/MiniGen),
  чтобы они брали ключи у KARMAN и возвращали `released`/`exhausted`, а не держали
  аккаунты до конца окна впустую.

Подробности и решения — `docs/notes/2026-12-25-tokenharbor-allowance.md`.
