#!/usr/bin/env bash
#
# prod_probe.sh — ТОЛЬКО ЧТЕНИЕ: сводка с боевой БД по SQL-файлу из scripts/probes/.
#
# ЗАЧЕМ. С машины агента (машина владельца) до боевой БД ssh не доходит: алиас
# указывает на старый бокс, а на новом порт отвечает, но SSH-баннер не приходит
# (известная грабля dev-машины; CI тем же портом ходит и деплоит). Читать боевые
# данные нужно: сводки brain (Q4-ревизия доступов), признаки программ (аудит, размер
# БД, личности ЕСА). Путь — CI: воркфлоу .github/workflows/prod-probe.yml гоняет этот
# скрипт с раннера, где ключ деплоя уже есть, и печатает stdout.
#
# ЧТО ЭТО НЕ ЕСТЬ. Не удалённый шелл: произвольных команд нет, произвольных SQL нет —
# файл выбирается из scripts/probes/ по имени, а его содержимое проверяется ниже.
#
# ГАРАНТ «ТОЛЬКО ЧТЕНИЕ» — два слоя:
#   1. разбор SQL: каждое предложение — SELECT или WITH, слов записи нет;
#   2. сессия psql с PGOPTIONS='-c default_transaction_read_only=on' — база отвергает
#      запись сама, даже если в слой 1 что-то просочилось.
#
# ПАРОЛЬ РОЛИ — НЕ В argv (тот же приём, что в scripts/migration_journal.sh, аудит
# #057): пароль уходит в .pgpass, в argv остаётся URI без пароля.
#
# ИСПОЛЬЗОВАНИЕ (на боевой машине):
#   bash prod_probe.sh /tmp/karman-probe.sql
#
# ВЫВОД — в stdout. stderr ssh в лог воркфлоу не идёт: там печатаются координаты
# боевой машины (D-038), а диагностика едет в stdout (exec 2>&1 в вызывающем шаге).

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "$0")" && pwd)"

say() { echo "prod_probe: $*"; }
die() { echo "prod_probe: ОШИБКА: $*" >&2; exit 2; }

FILE="${1:-}"
[ -n "$FILE" ] || die "нужен файл с SQL"
[ -f "$FILE" ] || die "файл не найден: '$FILE'"
[ -r "$FILE" ] || die "файл не прочитан: '$FILE'"

# --- Слой 1: разбор SQL ------------------------------------------------------
# Разбор по ';' — как в scripts/prod-accounting-probe.mjs: первое слово предложения
# должно быть select/with, а слов записи быть не должно. Комментарии и пустые
# куски пропускаются.
statements="$(awk 'BEGIN { RS = ";" } {
    n = split($0, lines, "\n");
    out = "";
    for (i = 1; i <= n; i++) {
      l = lines[i];
      sub(/^[ \t]*--.*$/, "", l);
      sub(/--.*$/, "", l);
      out = out l " ";
    }
    gsub(/[ \t\r\n]+/, " ", out);
    sub(/^[ \t]+/, "", out);
    sub(/[ \t]+$/, "", out);
    if (length(out) > 0) print out;
  }' "$FILE")"

[ -n "$statements" ] || die "в файле нет ни одного запроса"

while IFS= read -r statement; do
  [ -n "$statement" ] || continue
  head_word="$(printf '%s' "$statement" | tr '[:upper:]' '[:lower:]' | sed 's/^[^a-z]*//' | awk '{print $1}')"
  case "$head_word" in
    select | with) ;;
    *) die "предложение начинается не с SELECT/WITH: '$(printf '%s' "$statement" | cut -c1-60)'" ;;
  esac
  if printf '%s' "$statement" | tr '[:upper:]' '[:lower:]' |
    grep -qE '\b(insert|update|delete|drop|alter|truncate|create|grant|revoke|copy|merge|upsert|vacuum|analyze|refresh)\b'; then
    die "в предложении есть слово записи: '$(printf '%s' "$statement" | cut -c1-60)'"
  fi
done <<<"$statements"

say "SQL проверен: только SELECT/WITH, $(( $(printf '%s\n' "$statements" | wc -l) )) запросов"

# --- Подключение ------------------------------------------------------------
# env-файл сервиса: сначала systemd (там он и лежит по факту), потом окружение.
load_env() {
  local env_file=""
  if command -v systemctl >/dev/null 2>&1; then
    env_file="$(systemctl show karman -p EnvironmentFiles --value 2>/dev/null |
      tr ' ' '\n' | grep -v '^(' | head -1 | sed 's/^-//' || true)"
  fi
  if [ -n "$env_file" ] && [ -r "$env_file" ]; then
    set -a; . "$env_file"; set +a
  fi
  if [ -z "${DATABASE_URL:-}" ]; then
    die "DATABASE_URL не найден: env-файл сервиса не прочитан, и в окружении его нет"
  fi
}

# pg-connect.sh лежит рядом (деплой/воркфлоу кладут его в тот же каталог).
find_pg_connect() {
  local candidates=()
  [ -r "$SCRIPT_DIR/pg-connect.sh" ] && candidates+=("$SCRIPT_DIR/pg-connect.sh")
  local cron_script
  cron_script="$(crontab -l 2>/dev/null | grep -oE '[^ ]*backup_vault\.sh' | head -1 || true)"
  if [ -n "$cron_script" ] && [ -r "$cron_script" ]; then
    candidates+=("$(dirname "$cron_script")/pg-connect.sh")
  fi
  candidates+=("$HOME/karman/scripts/pg-connect.sh")
  local c
  for c in "${candidates[@]}"; do
    if [ -r "$c" ]; then echo "$c"; return 0; fi
  done
  return 1
}

load_env
helper="$(find_pg_connect)" || die "pg-connect.sh не найден (рядом, в каталоге кронтаба и в \$HOME/karman/scripts) — пароль ушёл бы в argv"
# shellcheck source=/dev/null
. "$helper"
WORK="$(mktemp -d)"
chmod 700 "$WORK"
trap 'rm -rf "$WORK"' EXIT
pg_setup_pgpass "$WORK"

# --- Слой 2: сессия только на чтение ----------------------------------------
# PGOPTIONS действует на ВСЮ сессию: даже если бы в SQL просочилась запись, база
# её отвергла бы с ошибкой, а не записала.
export PGOPTIONS='-c default_transaction_read_only=on'
psql "$PG_DSN_NOPASS" -X -v ON_ERROR_STOP=1 -f "$FILE"
say "проба выполнена"
