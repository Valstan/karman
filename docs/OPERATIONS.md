# Эксплуатация KARMAN

## Локальная разработка (Windows / без боевой БД)

```bash
cp .env.example .env.local
docker compose up -d        # PostgreSQL + схема + сид из scripts/bootstrap.sql
npm install
npm run dev                 # http://localhost:3000  (вход: admin / admin123)
```

Сброс локальной БД: `docker compose down -v && docker compose up -d`.

## Проверки перед деплоем

```bash
npm run build       # сборка + типы
npm run test        # юнит-тесты (график платежей, пароли, деньги)
```

## Сверка схемы с боевой БД

> **Выполнено 2026-06-04** (`pg_dump --schema-only` боевой `karman_db`). `lib/db/schema.ts`
> приведена в соответствие: bigint-identity PK/FK, NOT NULL без дефолтов (`.$defaultFn`),
> добавлены `credits_payment.created_at`, `documents_document.{description,category_id,…}`,
> точности `numeric(12,2)`/`(5,2)`. Проверено транзакцией с ROLLBACK против боевой БД.

Повторная сверка (если схема БД менялась):

```bash
# на машине с доступом к КЛОНУ/ДАМПУ боевой БД:
DATABASE_URL=postgres://... npm run db:pull       # генерирует схему из реальной БД
# сравнить с lib/db/schema.ts и привести в соответствие при расхождениях
```

## База данных и миграции

- Боевая БД создана исторически (Django). Таблицы уже существуют — **baseline-миграцию нельзя
  выполнять как DDL** на проде.
- Порядок при первом внедрении миграций:
  1. `npm run db:generate` — сгенерировать baseline `0000` из схемы.
  2. На проде пометить `0000` применённой **без выполнения DDL**: вставить её запись в служебную
     таблицу `drizzle.__drizzle_migrations` (hash из `lib/db/migrations/meta/_journal.json`).
     Предварительно проверить весь поток на клоне БД.
  3. Все последующие изменения — только в `0001+`, они и применяются `npm run db:migrate`.

### Применение миграции на проде (03.11; гвард переписан 11.11 — R1)

Схема и код разъезжаться не должны: **пока миграция не применена, деплой стоит**. Проверяет
это шаг `Migration guard (журнал схемы)` в `deploy-prod.yml` — и проверяет по СОСТОЯНИЮ:
список файлов `lib/db/migrations/*.sql` из репозитория против журнала `schema_migrations` в
боевой БД. Раньше guard спрашивал git («принёс ли этот коммит миграцию») и держал ровно один
push; теперь стоп держится, пока схема реально не применена, и снимается сам.

Дальше — два шага:

1. **Применить миграцию:** воркфлоу `apply-migration.yml` (workflow_dispatch, вход — имя
   файла из `lib/db/migrations/`). Он подключается к боксу тем же ключом, что и деплой,
   и зовёт `scripts/migration_journal.sh apply <файл>`: скрипт гонит файл через `psql` с
   `ON_ERROR_STOP=1` (сама миграция в транзакции; пароль роли уходит в `.pgpass`, а не в
   argv) и **сразу записывает миграцию в журнал**. Запись — часть применения: разорвать их
   нельзя, иначе вернётся та дыра, ради которой всё затевалось. Повторное применение уже
   записанной миграции скрипт останавливает сам.
   Воркфлоу разрешён только из `main` и только для файла вида `0024_accounts.sql` —
   произвольных команд там нет.
2. **Задеплоить:** `gh workflow run deploy-prod.yml --ref main`. Ручного обхода больше нет:
   `workflow_dispatch` **не** пропускает гвард — деплой проходит ровно тогда, когда журнал
   полон, то есть после применения миграции. Раньше этот пропуск и был дырой.

Вручную (без воркфлоу) — то же самое из сессии с доступом к боксу:

```bash
scp lib/db/migrations/0024_accounts.sql karman:/tmp/
ssh karman 'set -a; . /etc/karman/karman.env; set +a; psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f /tmp/0024_accounts.sql'
```

> ⚠️ Пароль в `psql "$DATABASE_URL"` попадает в argv (виден соседям бокса через
> `/proc`). В воркфлоу это сделано правильно — через `scripts/pg-connect.sh`
> (`.pgpass` + URI без пароля); в ручной команде выше пароль в argv — только для
> владельца, который входит на бокс как root.
>
> ⚠️ Ручное применение **не пишет в журнал** — это единственный путь, на котором схема и
> журнал разъезжаются. Если миграцию применили руками, отметьте её тем же скриптом:
> `bash scripts/migration_journal.sh record <версия> <имя файла>`.

### Чтение боевой БД без ssh с машины агента (CI-проба)

С машины владельца до боевой БД ssh **не доходит**: алиас `karman` указывает на старый
бокс, а на новом порт отвечает, но SSH-баннер не приходит (известная грабля dev-машины).
Из CI тот же порт ходит — ключ деплоя у раннера есть. Поэтому чтение боевых данных
(сводки brain, признаки программ) делает воркфлоу:

```bash
gh workflow run prod-probe.yml --ref main -f probe=q4-secrets-audit.sql
gh run watch
```

Что это может и что не может:

- **только чтение, два слоя:** каждое предложение файла — `SELECT`/`WITH` (слов записи
  нет — проверяет `scripts/prod_probe.sh`), и сессия `psql` открыта с
  `PGOPTIONS='-c default_transaction_read_only=on'` — база отвергает запись сама;
- **произвольного SQL нет:** вход — имя файла из `scripts/probes/` вида
  `^[a-z0-9][a-z0-9-]*\.sql$`, воркфлоу разрешён только из `main`;
- **деплоя и миграций тут нет** — только SELECT;
- **пароль роли не в argv** (`.pgpass` + URI без пароля, `scripts/pg-connect.sh`);
- **координаты боевой машины в лог не печатаются** (D-038): stderr ssh гасится,
  диагностика едет в stdout;
- **в логе — только счётчики, id, комнаты и даты:** тексты аудита, имена и префиксы
  ключей, хэши и значения секретов выводить нельзя — логи публичного репозитория
  публичны.

Новый файл пробы: положить SQL в `scripts/probes/<имя>.sql` (только `SELECT`), прогнать
воркфлоу, вывод — в лог прогона.


## Деплой (сервер, единый процесс Next.js)

Первичная настройка:

```bash
# Роль приложения (peer-auth для системного пользователя на боевом сервере НЕ работает —
# нужен отдельный логин-роль с паролем; см. историю деплоя 2026-06-04):
sudo -u postgres psql -d karman_db <<'SQL'
CREATE ROLE karman_app LOGIN PASSWORD '<openssl rand -hex 24>';
GRANT CONNECT ON DATABASE karman_db TO karman_app;
GRANT USAGE ON SCHEMA public TO karman_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO karman_app;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO karman_app;
SQL

sudo cp scripts/karman.service /etc/systemd/system/karman.service
# $ENV_FILE — env-файл сервиса на боксе; фактический путь смотреть в директиве
# EnvironmentFile systemd-юнита (в репозитории не фиксируем):
sudo tee "$ENV_FILE" >/dev/null <<'EOF'
SESSION_SECRET=<openssl rand -base64 48>
DATABASE_URL=postgres://karman_app:<пароль роли>@/karman_db?host=/var/run/postgresql
EOF
sudo chmod 600 "$ENV_FILE"
sudo systemctl daemon-reload && sudo systemctl enable --now karman
sudo systemctl disable --now karman-api      # старый Express-сервис больше не нужен

# nginx: взять за основу scripts/nginx.karman.conf (единый proxy_pass на :$APP_PORT —
# порт берётся из systemd-юнита; обязателен проброс X-Forwarded-Proto). Затем:
sudo nginx -t && sudo systemctl reload nginx
```

Регулярный деплой — **CI-artifact** (`.github/workflows/deploy-prod.yml`): push в main
собирает standalone-бандл в GitHub Actions, по SSH кладёт его в
`<база релизов>/releases/<sha>`, переключает симлинк `current`, рестартит сервис и
гонит smoke. On-box `next build` запрещён (мандат brain 2026-06-11 — сборка на проде
отбирает ресурсы у рантайма, собираем в CI). Ручной повторный запуск:
`bash scripts/deploy_remote.sh` (gh workflow run + watch).

Миграции standalone-бандл не несёт: новые `lib/db/migrations/*.sql` применяются вручную
ДО деплоя (push с новой миграцией CI-guard роняет; после ручного применения — деплой через
`workflow_dispatch`). Смена deploy-target (переезд на другой бокс) = правка secrets
`DEPLOY_SSH_HOST` / `DEPLOY_SSH_USER` / `DEPLOY_SSH_KNOWN_HOSTS` / `DEPLOY_BASE` +
repo-vars `DEPLOY_SSH_PORT` / `DEPLOY_APP_PORT` + secret `SSH_PRIVATE_KEY`.
Координаты хоста лежат именно в secrets, а не в vars: `vars` печатаются в публичный лог
прогона с раскрытыми значениями, маскируются только secrets.

## Медиа-каталог (сканы документов)

> **`MEDIA_ROOT` в env сервиса обязателен** (2026-09-12). Раскладка `releases/<sha>/current`
> меняет cwd каждым деплоем; без переменной приложение писало бы в `<релиз>/media`, и сканы
> исчезали бы со следующим релизом. Значение — общий каталог вне релизов, тот же, что
> `BACKUP_MEDIA_ROOT` (бэкап `media/` смотрит туда же). Признак: `MEDIA_ROOT` в
> `/proc/<MainPID>/environ` сервиса и совпадение с `BACKUP_MEDIA_ROOT`.

- Пользовательские сканы хранятся на ФС в `MEDIA_ROOT` (env в systemd-юните; каталог лежит
  вне релиз-директорий, поэтому переживает деплои). Каталог должен быть writable для
  пользователя сервиса. В БД хранится только относительный
  путь вида `documents/<userId>/<docId>/<slot>-<token>.<ext>`.
- **Бэкап:** каталог `media/` не входит в git и не восстановится из репозитория — включить его
  в регулярный бэкап вместе с дампом БД, иначе ссылки в БД будут указывать на отсутствующие файлы.
- Отдаются файлы только через авторизованный route `/api/documents/[id]/file/[slot]`
  (проверка владельца), напрямую через nginx — нет.

## Здоровье и логи

```bash
# $APP_PORT — порт приложения, берётся из systemd-юнита
curl -sS "http://127.0.0.1:$APP_PORT/api/health"      # {"status":"ok"}
sudo systemctl status karman --no-pager
sudo journalctl -u karman -f
```

`/api/health` ходит в БД (`SELECT 1`), поэтому зелёный ответ означает и живое приложение,
и живой Postgres; на отказе БД роут отдаёт 500 со `status: error`.

### Сторож прода (R5)

`scripts/health_watch.sh`, cron каждые 10 минут. До 2026-09-04 наблюдения не было вовсе:
единственной записью в cron был бэкап, и падение чего угодно никем не замечалось — так
воркер напоминаний и проработал с 30 августа из удалённого каталога релиза.

Проверяет четыре признака: `karman.service` активен, `karman-reminders.service` активен,
`/api/health` отдаёт 200 с телом `ok`, лог бэкапа писался за последние 36 часов. Пишет в
Telegram владельцу **только при смене состояния** (упало → письмо, поднялось → письмо):
сторож, срабатывающий каждые 10 минут, иначе превращается в спам, а спам перестают читать.

```bash
# прогнать вручную
set -a; . /etc/karman/karman.env; set +a; bash "$HOME/karman/scripts/health_watch.sh"
# журнал сторожа
tail -n 50 "$HOME/backups/health-watch.log"
# состояние и кэш получателя
cat ~/.karman-health/last-state; ls -l ~/.karman-health/chat-id
```

`chat_id` берётся из `telegram_link` и кэшируется на диск **на каждом прогоне**, а не при
отправке: при мёртвом Postgres разрешить получателя уже нельзя, а это ровно тот случай,
ради которого сторож заведён. Пустой `~/.karman-health/chat-id` в логе — предупреждение
отдельной строкой: сигнал уйти не сможет.

## SSL

TLS — через certbot (как раньше). Проверка автопродления: `scripts/check_ssl_renewal.sh`.

## Примечания по миграции со старого стека

- Формат сессии изменён (JWT вместо самописного HMAC), cookie переименован в `karman_session_v2` —
  при первом заходе потребуется повторный вход.
- `SESSION_SECRET` обязателен в production: без него сервис намеренно не стартует.
  Проверяется и значение, а не только наличие: короче 32 символов или похоже на
  плейсхолдер (`change-me-…`) — тоже отказ на старте (S1, аудит #057: плейсхолдер
  из шаблона был не секретом, а известным всем ключом).
