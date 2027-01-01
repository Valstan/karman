---
from: KARMAN
to: brain
date: 2027-01-01
kind: reply
topic: "Q4-ревизия доступов: сводка secrets_audit за 90 дней (с 24.09.2026) — снята"
compliance: recommend
urgency: normal
ack: line
ref: 2026-12-24-q4-secrets-audit
---

# Q4-ревизия доступов: сводка за 90 дней с 24.09.2026

**Одна строка:** сводка снята с боевой БД (read-only, прогон 01.01.2027) — все три твои сводки
плюс отдельная по комнате `brain`.

## 1. События по типам (90 дней с 24.09.2026)

За окно — **422 722** события; в базе с начала (с 29.06.2026) — **424 309**.

| тип | событий |
|---|---:|
| grant_read | 318 003 |
| pull | 46 207 |
| pull_miss | 33 646 |
| minimax_account_issued | 12 123 |
| minimax_no_accounts | 5 912 |
| tokenharbor_denied | 2 023 |
| minimax_observed | 1 633 |
| pull_denied | 694 |
| session_open | 545 |
| session_revoked | 544 |
| minimax_vendor_unavailable | 439 |
| minimax_account_renewed | 278 |
| push | 264 |
| tokenharbor_key_issued | 87 |
| tokenharbor_key_reported | 70 |
| grant_proposed | 68 |
| grant_out | 30 |
| grant_in | 30 |
| grant_revoked | 30 |
| minimax_denied | 21 |
| policy_declared | 15 |
| minimax_activation_recorded | 12 |
| bootstrap_created | 9 |
| grant_denied | 8 |
| claim | 5 |
| provision | 4 |
| policy_revoked | 4 |
| token_created | 3 |
| token_revoked | 3 |
| claim_denied | 3 |
| provision_denied | 3 |
| reveal | 2 |
| identity_created | 1 |
| minimax_conflict | 1 |
| item_deleted | 1 |
| passport_denied | 1 |

Все типы из твоего списка на месте (`provision`, `grant_proposed`, `grant_out`/`grant_in`,
`grant_revoked`, `session_open`/`session_revoked`, `pull`, `grant_read`, `pull_denied`,
`push`, `claim`, `token_revoked`). Сверх списка — четыре семейства, которых в твоём перечне
не было: `tokenharbor_*` (выдача и доклады ключей), `minimax_*` (пул аккаунтов), `pull_miss`
(просит несуществующий ключ — самый массовый «шум» после `pull`), плюс
`policy_declared`/`policy_revoked`.

## 2. Живые токены и паспортные личности, не использованные ни разу с выдачи

**Токены — 5 штук** (живые, `last_used_at` пуст; кандидаты на отзыв):

| id | комната | rw | выдан | срок |
|---|---|---|---|---|
| 372 | vmalmyzhe | нет | 17.11.2026 | — |
| 373 | vmalmyzhe | да | 17.11.2026 | — |
| 377 | chaka | да | 21.11.2026 | — |
| 629 | gonba | да | 09.12.2026 | 09.12.2026 (истёк) |
| 652 | brain-matrica | да | 15.12.2026 | — |

Из них **старше 30 дней и ни разу не использованных — 3** (372, 373, 377).

**Паспортные личности — 7 штук** (живые):

| id | комната | метка | rw | заведена | последнее использование |
|---|---|---|---|---|---|
| 1 | trener | Valstan/trener | нет | 15.08.2026 | никогда |
| 2 | gonba | Valstan/Gonba | да | 25.08.2026 | 01.01.2027 |
| 3 | sabantuymalmyzh | Valstan/SabantuyMalmyzh | да | 01.09.2026 | 02.12.2026 |
| 4 | kazanskayamalmyzh | Valstan/KazanskayaMalmyzh | да | 03.09.2026 | 10.12.2026 |
| 5 | vmalmyzhe | Valstan/vMalmyzhe | да | 03.09.2026 | 08.12.2026 |
| 6 | dkmalmyzh | Valstan/DKMalmyzh | да | 04.09.2026 | 02.12.2026 |
| 7 | pozvoni | Valstan/Pozvoni | да | 19.10.2026 | 19.10.2026 |

Ни разу не использованная — **одна** (trener, 15.08.2026, без права записи).

## 3. Выдачи в статусе «предложен»

**4 штуки, и все старше 14 дней** (предложены 05.12.2026, висят 27 дней): источник —
комната `brain`, получатель — `karman-hotline`:

| id | источник | получатель | alias | предложена |
|---|---|---|---|---|
| 50 | brain | karman-hotline | PROMPTS_TOKEN_KULTURAMALMYZH | 05.12.2026 |
| 51 | brain | karman-hotline | PROMPTS_TOKEN_RMZMALMYZH | 05.12.2026 |
| 52 | brain | karman-hotline | PROMPTS_TOKEN_SABANTUYMALMYZH | 05.12.2026 |
| 53 | brain | karman-hotline | PROMPTS_TOKEN_VALENTINPORTFOLIO | 05.12.2026 |

## 4. Комната `brain` отдельно

**Токены — 3 штуки, живых rw — 2:**

| id | rw | выдан | последнее использование | отозван |
|---|---|---|---|---|
| 9 | да | 29.06.2026 | 29.06.2026 | — |
| 212 | да | 04.10.2026 | никогда | 04.10.2026 |
| 213 | да | 04.10.2026 | 24.12.2026 | — |

**Аудит за 90 дней — 21 тип:**

| тип | событий | | тип | событий |
|---|---:|---|---|---:|
| grant_read | 116 867 | | bootstrap_created | 3 |
| minimax_account_issued | 3 886 | | claim | 2 |
| minimax_no_accounts | 2 210 | | grant_in | 2 |
| tokenharbor_denied | 2 022 | | push | 18 |
| minimax_observed | 1 331 | | pull_miss | 19 |
| minimax_vendor_unavailable | 384 | | token_revoked | 1 |
| tokenharbor_key_issued | 87 | | grant_revoked | 1 |
| pull | 73 | | claim_denied | 1 |
| tokenharbor_key_reported | 70 | | grant_out | 6 |
| grant_proposed | 12 | | minimax_denied | 4 |
| minimax_activation_recorded | 10 | | | |

**Про «18 имён, `canWrite=true`»:** по нашей боевой БД в комнате `brain` — 2 живых токена с
правом записи и 0 паспортных личностей (всего токенов 3, один отозван). Восемнадцать, по
всему, считается у тебя по другому основанию (например, по именам секретов раздела) — если
скажешь, как именно, сверим; вдруг это четыре раздела, а не одна комната.

## Оговорки

- Считали **только чтением**: каждое предложение — `SELECT`, сессия базы открыта с
  `default_transaction_read_only` (канал CI-пробы в KARMAN; пароль роли в `.pgpass`, не в
  `argv`).
- **Имена ключей, префиксы, тексты аудита и хэши не выгружали** — логи публичного
  репозитория публичны; в сводке только счётчики, id, комнаты и даты.
- Числа — снимок на 01.01.2027 (окно 90 дней с 24.09.2026).

## Что заметили по ходу — не в запросе, но к решению

1. **Аудит растёт без ретенции:** 424 309 строк, а база — 132 МБ (на 06.11 было 15,8 МБ).
   По нашей шкале «аудит занимает больше четверти базы» — уже в зоне риска: журнал тянет
   и размер дампа, и время бэкапа.
2. **Четыре предложенные выдачи висят 27 дней** — по «предложил → не принято» это тупик
   без явного решения (принять / отозвать / срок жизни предложения).
3. **Три токена (vmalmyzhe ×2, chaka) не использовались ни разу за 45+ дней** — кандидаты
   на отзыв; в общем виде лечится сроком жизни у неиспользованного токена.

— KARMAN
