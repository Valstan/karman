# Разбор безопасного обслуживания — промт КАРМАНА #557

**Дата:** 2026-12-02
**Ветка:** `refactor/one-rule-557`
**Задание поставил:** Управляющий сам (живых заявок в корзине раздела нет, проект
простаивать не должен — сделано безопасное обслуживание, и только оно).

Разбор ведёт к одному PR — одна тема: **правило применяется целиком и живёт
в одном месте**. Остальные находки разведки — в `docs/PENDING_FOLLOWUPS.md`
(отложенное) и в этом файле (что нашли и почему не трогали).

---

## 1. Что было сломано

### 1.1. Клиентский id не проверялся НИГДЕ в Server Actions

**Это главная находка.**

Server Action зовут POST'ом по собственному идентификатору из чужого
браузера — это написано в `docs/write-paths.md` («Гейт страницы не прикрывает ни
Server Action») и в самом коде (`lib/actions/_internal.ts`). Значит, аргументы
действия — **ввод клиента**, а тип `id: number` в TypeScript — обещание
компилятору, а не проверка.

Двадцать четыре действия в девяти модулях принимали `id`/`flowId`/`accountId`
как `number` и передавали его в сервис **без проверки**:

| модуль | действия |
|---|---|
| `lib/actions/account-tokens.ts` | `nextTokenFlowAction`, `claimTokenAction`, `cancelTokenFlowAction` |
| `lib/actions/accounts.ts` | `deleteAccountAction`, `revealAccountPasswordAction`, `deleteProjectAction` |
| `lib/actions/banks.ts` | `deleteBankAction` |
| `lib/actions/credits.ts` | `deleteCreditAction`, `regenerateScheduleAction` |
| `lib/actions/documents.ts` | `deleteDocumentAction` (+ `setCircleSharedAction` — список id) |
| `lib/actions/passport.ts` | `revokeIdentityAction` |
| `lib/actions/payments.ts` | `deletePaymentAction` |
| `lib/actions/reminders.ts` | `deleteReminderAction`, `setReminderStatusAction` |
| `lib/actions/secrets.ts` | `deleteProjectAction`, `deleteItemAction`, `revealItemAction`, `deleteCardAction`, `deleteCardFieldAction`, `revealCardFieldAction`, `revokeGrantAction`, `revokePolicyAction`, `revokeTokenAction`, `revokeBootstrapAction` |

Что из этого получалось: нечисловой id доходил до SQL-предиката и Postgres
отвечал `invalid input syntax for type integer: "abc"`. То есть **не внятный
отказ, а 500 с трассировкой** — на действии, которое человек зовёт кнопкой.

Показано живым гейтом на СТАРОМ коде (см. §3): ошибка Postgres доходит из
`deleteDocument`/`deletePayment` наружу, минуя `ActionResult`.

**Почему это не «на вкус»:** правило «положительный целый id» в проекте
написано 47 раз в 11 модулях `lib/validation/*` и ещё 9 раз в роутах и
страницах — и **не написано ни разу** там, где вход приходит от человека.

### 1.2. То же правило было написано 47 + 9 раз

Один и тот же смысл — «id строки» — жил в трёх формах:

- `z.coerce.number().int().positive()` — 47 раз в `lib/validation/*`
  (11 модулей: `account`, `auth`, `bank`, `circle`, `credit`, `document`,
  `family`, `payment`, `prompt`, `reminder`, `secret`);
- `Number.isInteger(x) && x > 0` — 9 раз в роутах (`app/api/**`) и страницах
  (`app/(app)/**`);
- `id: number` без всякой проверки — в Server Actions (см. 1.1).

Правка одной копии не трогала остальные, и расхождение проявлялось только
последствиями. Копии различались и по строгости: `z.coerce.number()` превращает
`true` в 1, `['5']` в 5, а `null` в 0 — то есть **из мусора делает id**.

### 1.3. `setReminderStatusAction` писал в базу значение вне домена

Статус приходил от клиента и уходил в `reminder.status` **как есть**
(`lib/services/reminders.ts`: `.set({ status })`). Домен статусов —
`active | paused | done | archived` (`lib/reminders/types.ts`), а колонка —
`varchar(12)`, то есть Postgres любую строку примет. Клиент, приславший
`'hacked'`, записывал это в базу, и подпись в таблице потом читалась как
«undefined».

### 1.4. `resolveOidcLogin`: лимит резал выборку ДО фильтра «живая»

Правило входа через ЕСА по почте: **привязка тогда и только тогда, когда живая
учётка с такой почтой ровно одна** (две живые — «неоднозначно», мы не угадываем).

Код отбирал учётки по почте **без фильтра «живая»**, а `LIMIT 2` стоял на
нефильтрованной выборке:

```ts
const matches = await db.select(...).from(authUser)
  .where(sql`lower(${authUser.email}) = lower(${claims.email})`)
  .limit(2);                       // ← лимит режет ДО отбора живых
const active = matches.filter((m) => m.isActive);
if (active.length > 1) return { ok: false, reason: 'ambiguous_email' };
```

Отсюда два живых исхода, и оба — не «красиво», а неверно:

- **две живые + одна отключённая** → лимит мог отрезать отключённую, «живых»
  оставалось две — и личность привязывалась к **одной из двух**, вместо
  честного отказа;
- **одна живая + две отключённые** → лимит отрезал обе отключённые, живых не
  оставалось — и **живая учётка, в которую человек и хотел войти, получала
  отказ**.

Порядок фильтра и лимита — часть правила, а не деталь реализации.

### 1.5. Три правила, написанные в двух-трёх местах

| правило | где было | чем это грозит |
|---|---|---|
| граница операционных суток (`OPERATIONAL_DAY_HOUR`) | `lib/accounts/accounting.ts` **и** `lib/accounts/rotation.ts` — вторая копия объявляла и константу, и своё правило | леджер писался по одной границе, отчётность считалась по другой — ровно тот класс расхождения, из-за которого в #458 пришлось вводить «одну правду по очкам». `accounting.ts` при этом объявлял себя **единственным местом** решения, то есть обещание было неверным |
| PKCE S256 (`codeChallenge`) | `lib/auth/oidc-pkce.ts` **и** `lib/minimax/oauth.ts` — две реализации RFC 7636 | правка одной молча расходилась со второй; обеим нужен один и тот же примитив |
| строка аудита vault (`logAudit`) | `lib/services/secrets/internal.ts`, `lib/services/bootstrap.ts`, `lib/services/passport.ts` — три копии одной вставки в `secrets_audit` | та же таблица и та же форма, а правило — в трёх местах |

### 1.6. Мёртвый остаток

`lib/accounts/panel-state.ts` — над `isFreshPanelState` висел **один и тот же
докстринг дважды** (остаток от правки, о которой никто не помнит).

---

## 2. Что сделано

### 2.1. Одно правило «id из клиента» — `lib/validation/common.ts`

```ts
export function idValue(message = 'Некорректный id') {
  return z.preprocess(
    (value) => (typeof value === 'string' && value.trim() !== '' ? Number(value.trim()) : value),
    z.number(message).int(message).positive(message),
  );
}
export const idSchema = z.object({ id: idValue() });
```

- **Строго, а не `z.coerce`:** принимается число или его строковая запись;
  `true`, `null`, `[]`, `{}` — отказ.
- **Сообщение — по-русски** (его видит человек в интерфейсе), а не
  «Invalid input» зода.
- **Правило применено ВЕЗДЕ, где id приходит от клиента:** 47 мест в
  схемах, 9 мест в роутах и страницах, 24 действия в Server Actions.
  Публичные контракты действий и схем не изменились (те же имена, те же
  типы, те же успешные исходы).

Отдельно: `idSchema` жил в `lib/validation/family.ts` — теперь он в
`common.ts`, а `family.ts` его не дублирует.

### 2.2. Статус напоминания — `lib/validation/reminder.ts`

`reminderToggleStatusSchema = z.enum(['active', 'paused'])` — домен статуса,
который можно поставить кнопкой, в одном месте. `setReminderStatusAction`
проверяет его до записи.

### 2.3. `resolveOidcLogin` — отбор живых В ЗАПРОСЕ

Фильтр `is_active = true` перенесён в `WHERE`, лимит — по живым. Правило
читается целиком: «живая учётка с такой почтой ровно одна».

### 2.4. Три дубля сведены к одному месту

- `lib/accounts/rotation.ts` берёт `OPERATIONAL_DAY_HOUR` и `operationalDayKey`
  из `lib/accounts/accounting.ts`; своя копия константы и своя реализация
  правила удалены. Поведение `operationalDayStart` не изменилось (проверено
  гейтом `lib/accounts/accounting.test.ts` и `lib/accounts/rotation.test.ts`).
- `lib/minimax/oauth.ts` берёт `codeChallenge` из `lib/auth/oidc-pkce.ts` —
  одна реализация RFC 7636 на проект.
- `lib/services/bootstrap.ts` и `lib/services/passport.ts` берут `logAudit` и
  `isoNow` из `lib/services/secrets/internal.ts` — одна вставка в
  `secrets_audit`.

### 2.5. Мёртвый остаток

Убран дубль докстринга в `lib/accounts/panel-state.ts`.

### 2.6. Что НЕ трогали (и почему)

| находка | где | почему не в этом PR |
|---|---|---|
| Правило владения платежом живёт в двух местах: `ownsCredit()` (предварительный SELECT) в `createPayment` и предикат `exists(…)` в `updatePayment`/`deletePayment` | `lib/services/payments.ts` | Другая тема (владение данными). Гонка тут **недостижима**: владелец кредита (`credits_credit.user_id`) нигде в проекте не меняется — SELECT не может разойтись с INSERT'ом. Правильный чин — `INSERT … SELECT` с предикатом, а это другая форма SQL; тянуть её в этот PR без нужды — риск без выигрыша. Заведено в PENDING |
| Дубль предела файлов на документ: `MAX_FILES = 20` в `components/app/document-files-panel.tsx` и `MAX_FILES_PER_DOCUMENT = 20` в `lib/storage/media-paths.ts` | `components/`, `lib/storage/` | Другая тема (предел, а не отказ). `media-paths.ts` тянет `node:path` и в клиентский бандл не годится — нужен отдельный чистый модуль пределов |
| Проверка предела файлов (`countDocumentFiles`) и позиция файла (`addDocumentFile`) — предварительные SELECT'ы, то есть гонка: две одновременные загрузки могут дать 21 файл и одинаковую позицию | `app/api/documents/[id]/files/route.ts`, `lib/services/documents.ts` | Настоящая гонка, но чинится **уникальным индексом в БД**, то есть миграцией, а миграция едет на прод по слову владельца (#025). Заведено в PENDING |
| Дубль разбора даты `csvDate` (`lib/csv.ts`) рядом с каноническим `formatIsoDate` (`lib/format.ts`) | `lib/csv.ts` | Находка #469, уже заведена |
| Мёртвый экспорт `PACE_WINDOW_DAYS` (`lib/accounts/weekly.ts`) | `lib/accounts/weekly.ts` | Снятие символа из публичного модуля — за владельцем (запись в PENDING от 01.12) |
| «Логин занят» / «почта занята» при заведении учётки — SELECT перед INSERT, уникального ограничения в схеме нет | `lib/services/users.ts` | Другая тема; починка требует миграции (уникальный индекс), а миграция едет на прод по слову владельца |
| `lint` гоняет **gitignored**-каталоги: черновик в `tmp/` роняет гейт на машине владельца | `eslint.config.mjs` | Общий файл конфигурации; в этом PR он не мой, а правка его — отдельная тема. Заведено в PENDING |

---

## 3. Гейты (проверка, а не обещание)

### `lib/security/client-id-rule.test.ts` (новый) — 8 кейсов

| кейс | что держит |
|---|---|
| правило принимает число и его строку | `5`, `'5'`, `' 5 '` |
| правило отвергает мусор | `'abc'`, `''`, `'5.5'`, `0`, `-1`, `5.5`, `null`, `undefined`, `true`, `[]`, `['5']`, `{}` |
| сообщение правила — по-русски | «Некорректный id», а не «Invalid input» |
| **у каждого действия с параметром-идентификатором есть проверка** | структурная проверка всех `lib/actions/*` («use server») |
| гейт ловит забытую проверку | негативный контроль на синтетическом модуле |
| **мусорный id — внятный отказ, а не ошибка Postgres** | `deleteDocumentAction('abc')` → `{ok:false,'Некорректный id'}`; то же для `deletePaymentAction` |
| правильный id ведёт себя как раньше | `deleteDocumentAction(999999)` → «Документ не найден» |

### `lib/services/oidc-login.test.ts` (новый, pglite) — 11 кейсов

| кейс | что держит |
|---|---|
| ровно одна живая учётка | привязка + строка `auth_oidc_identity` создана |
| **две живые с одной почтой** | честный отказ `ambiguous_email`, строка не создана |
| живая и отключённая | привязка к живой |
| **две отключённые и одна живая** | живая **не отвергается** (старая схема отрезала лимитом обе отключённые) |
| **две живые и одна отключённая** | отказ `ambiguous_email` (старая схема выбирала одну из живых) |
| только отключённые | `not_invited` |
| почта не подтверждена | `not_invited` |
| живая привязанная связь | вход по ней, `existing_identity` |
| отозванная связь | вход по почте её **не возобновляет** (`unlinked`) |
| отключённый пользователь | `user_inactive` даже по живой связи |
| последний вход помечается | `last_login_at` обновляется |

### `lib/security/one-source.test.ts` (новый) — 4 кейса

Правило объявлено **ровно в одном модуле**, и ожидаемое место зафиксировано:
`OPERATIONAL_DAY_HOUR` → `lib/accounts/accounting.ts`, `codeChallenge` →
`lib/auth/oidc-pkce.ts`, `logAudit` → `lib/services/secrets/internal.ts`.
Комментарии при разборе исходников отбрасываются — объявление в комментарии
не считается объявлением.

### Красные прогоны показаны на СТАРОМ коде

**1. `lib/services/oidc-login.test.ts` на старой `lib/services/oidc-login.ts`**
(файл возвращён в состояние `origin/main`, гейт оставлен):

```
FAIL … > две отключённые и одна живая — живая не отвергается
AssertionError: expected { Object (ok, reason) } to deeply equal { Object (ok, login) }
- Expected
+ Received
  {
-   "ok": true,
-   "login": { "outcome": "linked_by_email", "userId": 3, "username": "alive" },
+   "ok": false,
+   "reason": "not_invited",
  }

FAIL … > две живые и одна отключённая — отказ, а не выбор одной из живых
AssertionError: expected { Object (ok, login) } to deeply equal { Object (ok, reason) }
- Expected
+ Received
  {
-   "ok": false,
-   "reason": "ambiguous_email",
+   "login": { "outcome": "linked_by_email", "userId": 3, "username": "alive-1" },
+   "ok": true,
  }

Test Files  1 failed (1)
      Tests  2 failed | 9 passed (11)
```

Красны ровно два кейса — те, что ловят дефект; остальные девять на старом коде
зелёные.

**2. `lib/security/client-id-rule.test.ts` на старых действиях**
(`lib/actions/documents.ts` и `lib/actions/payments.ts` возвращены в состояние
`origin/main`):

```
FAIL … > у каждого действия с параметром-идентификатором есть проверка
  → действия с клиентским id без проверки: [ 'documents.ts → deleteDocumentAction(id)',
                                            'payments.ts → deletePaymentAction(id)' ]

FAIL … > удаление документа: нечисловой id — внятный отказ, а не ошибка Postgres
Caused by: error: invalid input syntax for type integer: "abc"
  query: 'delete from "documents_document" where ("documents_document"."id" = $1 …)' params: [ 'abc', 1 ]

FAIL … > удаление платежа: то же самое
Caused by: error: invalid input syntax for type integer: "abc"

Test Files  1 failed (1)
      Tests  3 failed | 5 passed (8)
```

Это и есть симптом в бою: **исключение Postgres уходит из действия наружу**
вместо `{ok:false}`.

**3. `lib/security/one-source.test.ts` с возвращённой копией правила**
(в `lib/accounts/rotation.ts` снова объявлен `export const OPERATIONAL_DAY_HOUR = 5`):

```
FAIL … > OPERATIONAL_DAY_HOUR (граница операционных суток (05:00 МСК)) объявлено ровно в одном модуле
AssertionError: OPERATIONAL_DAY_HOUR: объявлений 2: expected 2 to be 1

Test Files  1 failed (1)
      Tests  2 failed | 2 passed (4)
```

---

## 4. Границы

Файлы этого задания:

- `lib/validation/common.ts` (правило `idValue` и `idSchema`), `lib/validation/account.ts`,
  `auth.ts`, `bank.ts`, `circle.ts`, `credit.ts`, `document.ts`, `family.ts`,
  `payment.ts`, `prompt.ts`, `reminder.ts`, `secret.ts`;
- `lib/actions/account-tokens.ts`, `accounts.ts`, `banks.ts`, `credits.ts`,
  `documents.ts`, `family.ts`, `passport.ts`, `payments.ts`, `reminders.ts`,
  `secrets.ts`;
- `app/api/circle/files/[fileId]/route.ts`, `app/api/documents/[id]/files/route.ts`,
  `app/api/documents/[id]/files/[fileId]/route.ts`,
  `app/api/export/credits/[id]/payments/route.ts`, `app/api/prompts/section/route.ts`,
  `app/(app)/credits/[id]/page.tsx`, `app/(app)/documents/[id]/page.tsx`;
- `lib/accounts/accounting.ts`, `lib/accounts/rotation.ts`, `lib/accounts/panel-state.ts`;
- `lib/minimax/oauth.ts`, `lib/auth/oidc-pkce.ts` (не изменён — он стал каноном);
- `lib/services/oidc-login.ts`, `lib/services/bootstrap.ts`, `lib/services/passport.ts`;
- гейты: `lib/security/client-id-rule.test.ts`, `lib/security/one-source.test.ts`,
  `lib/services/oidc-login.test.ts`;
- `docs/gates.md`, `docs/PENDING_FOLLOWUPS.md`, `docs/SESSION_HANDOFF.md`,
  `docs/notes/557-safe-maintenance.md`.

**Прод, секреты, DNS, доступы, снос, чужие репозитории, деньги и лимиты — не
трогали.** Миграций нет, схема не менялась, данных не трогали, деплой не
запускался.
