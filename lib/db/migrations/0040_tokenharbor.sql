-- 0040_tokenharbor — база API-ключей TokenHarbor (заказ владельца 23.12.2026).
--
-- РУКОПИСНАЯ миграция (drizzle-kit не гоняем). Применяется на проде через
-- workflow apply-migration.yml после merge.
--
-- Один аккаунт TokenHarbor: название, API-ключ (шифротекст AES-256-GCM),
-- момент последнего использования и момент, когда лимит сброшен.
-- Ключ закрывается на 7 суток + 1 час буфера от нажатия «Отметить использование».
--
-- ИНВАРИАНТЫ:
--   - у одного пользователя нет двух ключей с одинаковым названием;
--   - ключ хранится только шифротекстом (AAD — tokenharbor:account:<user_id>:<name>);
--   - used_at/available_at — история последнего нажатия, не переписывается кроме него.

BEGIN;

CREATE TABLE IF NOT EXISTS tokenharbor_account (
  id bigserial PRIMARY KEY,
  user_id integer NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
  name varchar(120) NOT NULL,
  key_ciphertext text NOT NULL,
  key_iv text NOT NULL,
  key_auth_tag text NOT NULL,
  used_at timestamptz,
  available_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS tokenharbor_account_user_name_uq
  ON tokenharbor_account (user_id, name);

COMMIT;
