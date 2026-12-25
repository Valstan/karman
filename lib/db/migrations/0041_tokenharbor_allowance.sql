-- 0041_tokenharbor_allowance — TokenHarbor: окно 7 суток + 1 час, проект
-- активации, остаток бесплатного лимита и общий пароль аккаунтов.
--
-- РУКОПИСНАЯ миграция (drizzle-kit не гоняем). Применяется на проде через
-- workflow apply-migration.yml после merge.
--
-- ЗАЧЕМ. Раньше `used_at`/`available_at` были одновременно и «когда ключ
-- скопировали», и «когда его снова можно взять». Из-за этого повторное
-- копирование в тех же 7 сутках и кнопка «Освободить» сбрасывали отсчёт,
-- хотя у TokenHarbor семисуточное окно от первого запроса не прерывается.
-- Теперь окно живёт отдельно:
--
--   window_started_at / window_ends_at — личное окно КАРМАНА (7 суток + 1 час
--   буфера) от ПЕРВОГО копирования после сброса; повторное копирование и
--   «Освободить» его не трогают;
--   available_at — только занятость (кому ключ выдан / до какого времени
--   занят), её снимает «Освободить» и доклад `released`.
--
-- Остаток бесплатного лимита TokenHarbor читается фоновым обходом
-- (`GET /api/cli/free-tier` по API-ключу) и складывается сюда же:
-- used_pct, exhausted, reset_at, план, время последней проверки и ошибка.
-- Пароль у всех аккаунтов один — он лежит в tokenharbor_setting, тоже
-- шифротекстом AES-256-GCM.
--
-- ИНВАРИАНТЫ:
--   - миграция только аддитивная: существующие колонки и строки не удаляются;
--   - ключ и пароль хранятся только шифротекстом;
--   - история активаций не переписывается: строка tokenharbor_activation
--     добавляется на старте окна или смене проекта.

BEGIN;

ALTER TABLE tokenharbor_account
  ADD COLUMN IF NOT EXISTS project varchar(120),
  ADD COLUMN IF NOT EXISTS window_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS window_ends_at timestamptz,
  ADD COLUMN IF NOT EXISTS allowance_used_pct integer,
  ADD COLUMN IF NOT EXISTS allowance_exhausted boolean,
  ADD COLUMN IF NOT EXISTS allowance_reset_at timestamptz,
  ADD COLUMN IF NOT EXISTS allowance_plan varchar(120),
  ADD COLUMN IF NOT EXISTS allowance_checked_at timestamptz,
  ADD COLUMN IF NOT EXISTS allowance_error text,
  ADD COLUMN IF NOT EXISTS allowance_error_at timestamptz,
  ADD COLUMN IF NOT EXISTS allowance_invalid boolean NOT NULL DEFAULT false;

-- Заполняем окно для уже существующих строк. `available_at` старой версии —
-- это `used_at + 7 суток + 1 час`; если ключ освободили досрочно,
-- `available_at` пуст, но окно всё равно шло от последнего копирования.
UPDATE tokenharbor_account
SET window_started_at = used_at,
    window_ends_at = COALESCE(available_at, used_at + interval '7 days 1 hour')
WHERE window_started_at IS NULL
  AND used_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS tokenharbor_activation (
  id bigserial PRIMARY KEY,
  account_id bigint NOT NULL REFERENCES tokenharbor_account(id) ON DELETE CASCADE,
  user_id integer NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
  project varchar(120) NOT NULL DEFAULT '',
  consumer varchar(64),
  source varchar(16) NOT NULL,
  activated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS tokenharbor_activation_user_idx
  ON tokenharbor_activation (user_id, activated_at DESC);

CREATE INDEX IF NOT EXISTS tokenharbor_activation_account_idx
  ON tokenharbor_activation (account_id);

CREATE TABLE IF NOT EXISTS tokenharbor_setting (
  user_id integer PRIMARY KEY REFERENCES auth_user(id) ON DELETE CASCADE,
  password_ciphertext text NOT NULL,
  password_iv text NOT NULL,
  password_auth_tag text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMIT;
