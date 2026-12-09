# Dead-code-гигиена (#036)

Директива brain 2026-06-10 ([pool #036](https://github.com/) — `036-static-deadcode-gate-llm-triage`):
бесплатный статанализатор даёт **кандидатов**, LLM только **триажит** их по
[#028](https://github.com/) (git-история символа → жив / мёртв / спящая фича).
**Report-only, никогда не авто-удалять.**

## Как запускать

```bash
npm run deadcode    # knip + depcheck, один прогон, всегда exit 0
```

- **knip** — основной сигнал (мёртвые файлы / экспорты / зависимости; понимает
  Next-conventions, postcss, tailwind). Конфиг — [`knip.jsonc`](../knip.jsonc).
- **depcheck** — кросс-проверка зависимостей (шумнее: не видит CSS-`@import`, его FP по
  tailwind-стеку погашены `--ignores` в [`scripts/deadcode.mjs`](../scripts/deadcode.mjs)).

### Конфиг knip — что и почему игнорируется

- `ignoreExportsUsedInFile: true` — экспорт, используемый внутри своего же файла,
  не мёртвый код, а лишь переэкспонированный (export-keyword избыточен; значение живо).
  Ловим только символы, не используемые **нигде**, включая собственный файл.
- `ignoreDependencies: server-only` (рантайм-страж границы, даёт Next транзитивно),
  `depcheck` (CLI второго сканера, вызывается, не импортируется).
- `ignore: components/ui/**` — вендоренная библиотека shadcn/ui (копии под
  `npx shadcn add`), не наш рукописный код. Наши компоненты — `components/app/**`.

## Процесс (ежемесячно)

1. `npm run deadcode` → список кандидатов.
2. Каждый **новый** кандидат — триаж по #028: git-история символа (когда введён,
   потребитель удалён рефактором = хвост → удалять, или никогда не подключался =
   спящая фича → re-триаж [#033](PENDING_FOLLOWUPS.md), решение владельца).
3. Идти по цепочкам (#028 приём 2): удаление символа рождает новые orphan'ы.
4. Мёртвое — удалять обычным PR; спящее — в `PENDING_FOLLOWUPS.md`; ничего не авто-удалять.

---

## Первый полный триаж — 2026-06-13

Прогон на чистом App Router (`app/` `components/` `lib/` `scripts/`). **Остатков
Vite/Express-эпохи не найдено** — миграция на Next 16 (`27761cc`) прошла без сирот-каталогов
(`frontend/`/`api/`/`server/` отсутствуют). Кандидаты — точечные.

### Удалено (хвосты рефакторов / born-unused, 0 ссылок, подтверждено git-историей)

| Символ | Файл | Вердикт |
|---|---|---|
| `@hookform/resolvers` | `package.json` (dep) | Формы используют `useForm` без resolver'а (валидация серверная, zod в actions/routes). Зависимость поставлена, ни разу не подключена. |
| `formatNumber` | `lib/format.ts` | Born-unused в миграции `27761cc`; 0 ссылок за всю историю. `numberFormatter` остаётся (его держит `formatPercent`). |
| `NOT_AUTHED` | `lib/actions/_internal.ts` | Born-unused; auth-гард уехал в `proxy.ts` (Edge-redirect до server-action), константа осиротела. |
| `ACCEPT_ATTR` | `lib/storage/media-paths.ts` | Дубль-сирота: клиент-форма держит свой `FILE_ACCEPT` (`media-paths.ts` тянет `node:path`, нельзя в клиентский бандл) → `ACCEPT_ATTR` недостижим. |
| `LoginInput` | `lib/validation/auth.ts` | Born-unused `z.infer`-тип; логин парсит `loginSchema` инлайн в route, тип-контракт никто не импортировал. |

### Оставлено сознательно

- **Переэкспонированные экспорты** (значение живо внутри файла, лишний `export`):
  `CREDIT_STATUS_VARIANT`/`PAYMENT_STATUS_VARIANT` (constants.ts), `PAYMENT_TYPES`/
  `CREDIT_STATUSES`/`PAYMENT_STATUSES` (validation), `DOCUMENT_FILE_SLOTS` (media-paths),
  `pool` (db/client) — не мёртвый код. Гасятся `ignoreExportsUsedInFile`, не трогаем
  (сужение `export` — косметика без ценности, риск задеть статус-логику).
- **Типы-контракты shared-модулей** (return/input-типы живых функций, потребляются через
  inference): типы сервисов + публичные типы поиска `#035` (`MatchTier`/`FieldHighlight`/
  `RankedMatch` — активно развивается, Ф2/Ф3 впереди). Гасятся `ignoreExportsUsedInFile`.
- **shadcn/ui** — 5 файлов без потребителей на сегодня (`dropdown-menu`, `form`,
  `separator`, `skeleton`, `tabs`) + неиспользуемые сабкомпоненты используемых файлов.
  Библиотечная поверхность, не наш код — `components/ui/**` в `ignore`. Прунить опционально.

### Спящая фича → re-триаж #033 (НЕ удалять молча)

- **`listPayments`** (`lib/services/payments.ts:47`) + тип `PaymentListItem` — готовая
  функция «все платежи пользователя по всем кредитам», но страницы `/payments` нет.
  Born в миграции `27761cc`, ни разу не подключена. Кандидат на достройку (глобальный
  список платежей) **или** удаление — решение владельца. В `PENDING_FOLLOWUPS.md`.
  Остаётся в выхлопе `npm run deadcode` как стоячее напоминание до решения.

### Итог

5 удалений (1 dep + 4 символа), 1 спящая фича в backlog. После чистки `npm run deadcode`
показывает ровно `listPayments` (намеренно) — чистый baseline для месячной дельты.

---

## Триаж 2026-11-30 (промт КАРМАНА #298) — 18 кандидатов

Спящая фича `listPayments` закрыта: страница `/payments` достроена и подключила её
(письмо brain от 28.06). Baseline «ровно `listPayments`» с тех пор протух — и к
30.11 `npm run deadcode` показывал **18** кандидатов: 1 файл, 11 экспортов, 6 типов.

Триаж по #028 — git-история символа: у каждого кандидата ровно ОДИН коммит — тот,
что его завёл (`git log -S<символ> -- <файл-владелец>`). Значит, потребителя не
было никогда: born-unused, а не «хвост рефактора». Спящих фич среди них нет —
каждая запись либо читает данные, либо держит контракт, который уже есть в другом
месте; ни одна не ждёт «подключения» (решение владельца — как с `listPayments`).

### Удалено (born-unused, 0 ссылок, подтверждено git-историей)

| Символ | Файл | Вердикт |
|---|---|---|
| `MinimaxAccountRow` (файл) | `components/app/minimax-account-row.tsx` | Компонент осиротел при перестройке страницы «Минимакса» (PR #361): строка аккаунта переехала в `minimax-panel.tsx`, а файл остался. Потребителей нет ни в коде, ни в тестах. |
| `activationPointsLabel` | `components/app/minimax-activation-points.tsx` | Подпись «N-я активация — … очков» для места, которого нет: ряд кнопок подписывает себя сам. |
| `accountOwnerId` | `lib/accounts/panel-state.ts` | Отдельный запрос за владельцем аккаунта; при обходе сотни аккаунтов владелец и так известен заранее (`syncDailyStates`). |
| `deletePanelState` | `lib/accounts/panel-state.ts` | Забывание состояния панели — вызывал только `forgetDailyState`, а тот после удаления осиротел сам (цепь #028 приём 2). |
| `tokenProgressAction` | `lib/actions/account-tokens.ts` | Server Action чтения прогресса: страница берёт прогресс серверно, действие никто не звал. |
| `listAccountsAction` | `lib/actions/accounts.ts` | То же для списка аккаунтов и статистики: дублировало то, что страница уже читает серверно. |
| `PANEL_STATUS_NOT_STARTED`, `PANEL_STATUS_UNAVAILABLE` | `lib/minimax/panel.ts` | Статусы 1 и 4 панели MiniMax в коде не сверяются никогда; протокол (все четыре статуса) описан прозой в шапке модуля. |
| `hasToken` | `lib/services/account-tokens.ts` | Проверка «есть ли токен» — комментарий обещал «используется в ручках выдачи», но в ручках её нет: свою проверку там делает `liveAccessToken` (нет пары токенов → нет доступа). Комментарий устарел. |
| `projectActivationCounts` | `lib/services/accounts.ts` | Счётчик активаций по проектам: его заменил `projectUsage` (тот же журнал, но со сведением синонимов в группы). |
| `bonusPointsForAccount` | `lib/services/minimax-daily-bonus.ts` | Чтение очков аккаунта из леджера: обход читает те же строки своей выборкой. |
| `forgetDailyState` | `lib/services/minimax-daily.ts` | Тонкая обёртка над `deletePanelState`; обёртка осиротела вместе с ней. |
| `AccountActivationIndexInput`, `MinimaxObservationInput`, `MinimaxRenewInput` | `lib/validation/account.ts` | `z.infer`-алиасы без импортов: сами схемы живые, тип-контракты — нет. |
| `PromptCreateInput`, `PromptPurgeInput` | `lib/validation/prompt.ts` | То же. |
| `SecretDerivationsQueryInput` | `lib/validation/secret.ts` | То же — и ровно тот случай, о котором предупреждает комментарий в этом файле («нужен тип у новой схемы — допиши строку»). |

### Попутно

- **Избыточная запись входа в knip**: `scripts/migration_guard.mjs` knip и так находит
  сам (по workflow деплоя) — запись убрана, конфиг приведён к тому, что он делает.
- **`npm run deadcode` теперь показывает НОЛЬ кандидатов** — чистый baseline.

### Итог

18 удалений (1 файл + 11 экспортов + 6 типов), спящих фич нет, baseline — ноль.

---

## Повторная проверка 2026-11-30 (промт КАРМАНА #381)

Baseline перепроверен после мержа #380 (шаг паспортного входа): `npm run deadcode` —
**ноль кандидатов**, чистка не понадобилась. Ничего не удалялось: правило «мёртвое не
удаляем молча, сначала триаж по git-истории» осталось в силе, но триажить было нечего.

Попутно найденное **не** про мёртвый код, а про гейты: `scripts/vault-passport-step.mjs`
(новый файл PR #380) с shebang'ом ронял `npm run test` на виндовой рабочей копии — гейт не
исполнялся ни одного кейса, а CI на Linux был зелёным. Разбор и гейт — в `docs/gates.md`
(«Дыра, закрытая 30.11») и в `lib/security/script-hashbang.test.ts`.

---

## Триаж 2026-12-09 (промт КАРМАНА #0)

`npm run deadcode` (knip + depcheck) — **без новых кандидатов**: единственный кандидат,
`PACE_WINDOW_DAYS` (`lib/accounts/weekly.ts`), — **не тронут**, он заведён в
`docs/PENDING_FOLLOWUPS.md` как «снятие символа из публичного модуля — за владельцем»
(правка 01.12, нить #469), и это снятие фичи, а не обслуживание.

Мёртвый код, который сканеры не видят (статический анализатор ловит неиспользуемые
ЭКСПОРТЫ, но не недостижимые ПАРАМЕТРЫ):

| Символ | Файл | Вердикт |
|---|---|---|
| параметр `delimiter` | `parseCsv(input, delimiter?)` в `lib/csv-parse.ts` | Ни один вызов в проекте его не передавал (`lib/services/secrets/cards.ts`, `lib/secrets/csv-import.test.ts`, `lib/csv-parse.test.ts` — везде один аргумент), то есть ветка `delimiter ?? detectDelimiter(input)` была недостижима, а «ручной разделитель» — недостижимая возможность. Параметр убран, поведение разбора не изменилось. |

Разбор раунда — `docs/notes/0-safe-maintenance.md`.

