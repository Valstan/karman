-- 0042_tokenharbor_tracking_until — ограничить автопроверку остатка TokenHarbor.
--
-- РУКОПИСНАЯ миграция (drizzle-kit не гоняем). Применяется на проде через
-- workflow apply-migration.yml после merge.
--
-- ЗАЧЕМ. Обход остатков не должен ходить по забытым аккаунтам всю неделю.
-- Владелец: проверять не дольше 3 часов; если за 2 часа лимит не истратили,
-- считаем, что аккаунт забыли. Теперь у аккаунта есть `allowance_tracked_until`:
-- он ставится при активации (копирование/выдача/замена ключа) на 2 часа и НЕ
-- продлевается heartbeat'ами машинного API. После этой метки фоновый обход
-- аккаунт не трогает; оператор может нажать «Проверить» на карточке — это
-- разовая проверка, она метку не двигает.
--
-- Бэкфилл: для существующих аккаунтов ставим `used_at + 2 часа`; старые
-- активации сразу окажутся за пределами окна и перестанут опрашиваться.
--
-- ИНВАРИАНТЫ:
--   - миграция только аддитивная: существующие колонки и строки не удаляются;
--   - метка не влияет на окно 7 суток и занятость (`available_at`).

BEGIN;

ALTER TABLE tokenharbor_account
  ADD COLUMN IF NOT EXISTS allowance_tracked_until timestamptz;

UPDATE tokenharbor_account
SET allowance_tracked_until = used_at + interval '2 hours'
WHERE allowance_tracked_until IS NULL
  AND used_at IS NOT NULL;

COMMIT;
