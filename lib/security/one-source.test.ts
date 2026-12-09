import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * Гейт «правило живёт в одном месте» (промт КАРМАНА #557).
 *
 * ## Что ловит
 *
 * Правило, написанное в двух модулях, разъезжается МОЛЧА: правка одной копии
 * не трогает вторую, и расхождение видно только по последствиям — разными
 * числами на разных экранах или разным ответом одного и того же запроса.
 *
 * Три правила, которые в проекте были написаны в двух-трёх местах:
 *
 * - **граница операционных суток** (`OPERATIONAL_DAY_HOUR`) — одна копия
 *   считала день отчётности, вторая — день леджера;
 * - **PKCE S256** (`codeChallenge`) — две реализации RFC 7636, одна для входа
 *   через ЕСА, другая для device-flow MiniMax;
 * - **строка аудита vault** (`logAudit`) — три копии одной вставки в
 *   `secrets_audit`;
 * - **отметка «токен использован»** (`touchToken`) — две копии одной строки
 *   `last_used_at`: в `lib/services/secrets.ts` и в `lib/services/secrets/policy.ts`.
 *
 * ## Почему это структурный гейт
 *
 * Поведением дубли не поймать: пока обе копии дают один результат, код
 * «правильный», и гейт на поведении был бы зелёным. Ловится только сравнением
 * исходников — тем же приёмом, что и остальные гейты проекта
 * (`lib/security/write-paths.test.ts`, `lib/security/backup-tables.test.ts`).
 *
 * Ожидаемое место объявления зафиксировано: правило не должно «уехать» молча.
 *
 * ## Область гейта — его контракт (промт КАРМАНА #1197)
 *
 * Правило «дублей нет» проверяет ФАЙЛЫ, а не смысл: гейт, следящий за дублями,
 * не видит дубль, если дубль лежит не в том каталоге, который гейт перечислил.
 * Именно так это и случилось с пределом файлов на документ: копия жила в
 * `components/app/document-files-panel.tsx`, а гейт смотрел только на `lib/`
 * (разбор — `docs/notes/931-safe-maintenance.md`, письмо мозгу от 03.12).
 *
 * Теперь ВСЕ проверки этого файла смотрят на `lib/`, `components/` и `app/` —
 * то есть на весь проект. Границы объявлены явно (`GATE_SCOPE_DIRS`), и гейт
 * на границу есть: сузь область до `lib/` — и проверка ниже покраснеет.
 *
 * Что ВНЕ области: `scripts/` (там правила на TS-символы не живут — скрипты
 * на bash/mjs) и `docs/` (документация правило не объявляет).
 */

const ROOT = join(__dirname, '..', '..');

type Rule = {
  /** Имя символа. */
  name: string;
  /** Что за правило — для сообщения об ошибке. */
  what: string;
  /** Модуль, где правило объявлено (единственное место). */
  expected: string;
};

const RULES: Rule[] = [
  {
    name: 'OPERATIONAL_DAY_HOUR',
    what: 'граница операционных суток (05:00 МСК)',
    expected: 'lib/accounts/accounting.ts',
  },
  {
    name: 'codeChallenge',
    what: 'PKCE S256 (RFC 7636)',
    expected: 'lib/auth/oidc-pkce.ts',
  },
  {
    name: 'logAudit',
    what: 'строка аудита vault (secrets_audit)',
    expected: 'lib/services/secrets/internal.ts',
  },
  {
    name: 'touchToken',
    what: 'отметка «токен использован» (secrets_token.last_used_at)',
    expected: 'lib/services/secrets/internal.ts',
  },
  {
    name: 'paidAmountSql',
    what: 'оплачено по кредитам (Σ amount по paid)',
    expected: 'lib/services/credits.ts',
  },
  {
    name: 'remainingAmountSql',
    what: 'остаток к погашению (Σ amount по scheduled+overdue)',
    expected: 'lib/services/credits.ts',
  },
  {
    name: 'paymentsTotalSql',
    what: 'всего платежей по кредиту',
    expected: 'lib/services/credits.ts',
  },
  {
    name: 'paymentsPaidSql',
    what: 'платежей оплачено',
    expected: 'lib/services/credits.ts',
  },
  {
    name: 'paymentsScheduledSql',
    what: 'платежей запланировано',
    expected: 'lib/services/credits.ts',
  },
  {
    name: 'paymentsOverdueSql',
    what: 'платежей просрочено',
    expected: 'lib/services/credits.ts',
  },
  {
    name: 'myCredit',
    what: 'владение кредитом (credits_credit.user_id = мой id)',
    expected: 'lib/services/credits.ts',
  },
  {
    name: 'myPayment',
    what: 'владение платежом (наследуется от кредита)',
    expected: 'lib/services/payments.ts',
  },
  {
    name: 'myAccount',
    what: 'владение аккаунтом (accounts_account.user_id = мой id)',
    expected: 'lib/services/accounts.ts',
  },
  {
    name: 'myReminder',
    what: 'владение напоминанием (reminder.user_id = мой id)',
    expected: 'lib/services/reminders.ts',
  },
  {
    name: 'myCard',
    what: 'владение карточкой секрета (наследуется от комнаты)',
    expected: 'lib/services/secrets/cards.ts',
  },
  {
    name: 'myCardField',
    what: 'владение полем карточки (наследуется от карточки)',
    expected: 'lib/services/secrets/cards.ts',
  },
  {
    name: 'formatIsoDate',
    what: 'разбор даты YYYY-MM-DD → DD.MM.YYYY',
    expected: 'lib/format.ts',
  },
  {
    name: 'formatMoscowInstant',
    what: 'печать московского времени (ДД.ММ.ГГГГ ЧЧ:ММ)',
    expected: 'lib/moscow.ts',
  },
  {
    name: 'formatMoscowShortInstant',
    what: 'печать московского времени (ДД.ММ ЧЧ:ММ)',
    expected: 'lib/moscow.ts',
  },
  {
    name: 'plural',
    what: 'русское окончание по числу (1 клетка / 2 клетки / 5 клеток)',
    expected: 'lib/format.ts',
  },
  {
    name: 'parseAnnualRatePercent',
    what: 'разбор годовой ставки в процентах (пусто/мусор → ставка неизвестна)',
    expected: 'lib/services/schedule.ts',
  },
  {
    name: 'activationNumberView',
    what: 'номер клетки активации, который показывают владельцу',
    expected: 'lib/accounts/activation-number.ts',
  },
  {
    name: 'activationIndexDiffers',
    what: 'пора ли показывать кнопку «Записать N-й номер»',
    expected: 'lib/accounts/activation-number.ts',
  },
  {
    name: 'activationNumberNote',
    what: 'фраза о номере клетки за сегодняшний чек-ин',
    expected: 'lib/accounts/activation-number.ts',
  },
  {
    name: 'makeRoom',
    what: 'вытеснение одной записи при переполнении карты счётчиков',
    expected: 'lib/limits/counter-map.ts',
  },
  {
    name: 'sweepExpired',
    what: 'уборка просроченных записей карты счётчиков',
    expected: 'lib/limits/counter-map.ts',
  },
  {
    name: 'COUNTER_SWEEP_INTERVAL_MS',
    what: 'как часто вычищается карта счётчиков (не чаще раза в секунду)',
    expected: 'lib/limits/counter-map.ts',
  },
  {
    name: 'bearerMatches',
    what: 'сверка Bearer-токена с секретом машинного канала',
    expected: 'lib/api/bearer.ts',
  },
  {
    name: 'hashSecret',
    what: 'SHA-256-хэш секретной строки (hex) — то, что лежит в БД',
    expected: 'lib/secrets/secret-key.ts',
  },
  {
    name: 'looksLikePrefixed',
    what: 'отсев значения по префиксу и длине (быстрый отсев до запроса в БД)',
    expected: 'lib/secrets/secret-key.ts',
  },
  {
    name: 'isForeignKeyViolation',
    what: 'отказ внешнего ключа (человек исчез гонкой между проверкой владения и записью)',
    expected: 'lib/db/pg-error.ts',
  },
  {
    name: 'ciEq',
    what: 'сравнение строк без учёта регистра (lower(колонка) = lower(значение))',
    expected: 'lib/db/case-insensitive.ts',
  },
  {
    name: 'nextSessionEpoch',
    what: 'рост поколения сессии (session_epoch + 1)',
    expected: 'lib/services/twofactor.ts',
  },
  {
    name: 'promptChannelGuard',
    what: 'вход в машинный канал промтов (секрет → лимит → живой владелец)',
    expected: 'lib/prompts/channel.ts',
  },
  {
    name: 'NO_STORE',
    what: 'заголовок «ответ не кэшируется»',
    expected: 'lib/api/no-store.ts',
  },
];

/**
 * Текст правила: ищется по исходникам, а не по имени символа.
 *
 * Копия может выглядеть иначе (другое имя, другой порядок полей) и тогда
 * проверка «символ объявлен один раз» её не увидит. Поэтому для денежных
 * правил по платежам ловится сам текст выражения: сколько раз в проекте
 * написано «остаток к погашению» — столько и должно быть раз: один.
 */
const SQL_RULES: { text: string; what: string }[] = [
  {
    text: "FILTER (WHERE ${creditsPayment.status} IN ('scheduled', 'overdue'))",
    what: 'остаток к погашению (Σ amount по scheduled+overdue)',
  },
  {
    text: "FILTER (WHERE ${creditsPayment.status} = 'paid'), 0)::text",
    what: 'оплачено (Σ amount по paid)',
  },
  {
    text: 'COUNT(${creditsPayment.id})::int',
    what: 'всего платежей',
  },
  {
    text: "COUNT(${creditsPayment.id}) FILTER (WHERE ${creditsPayment.status} = 'paid')::int",
    what: 'платежей оплачено',
  },
  {
    text: "COUNT(${creditsPayment.id}) FILTER (WHERE ${creditsPayment.status} = 'scheduled')::int",
    what: 'платежей запланировано',
  },
  {
    text: "COUNT(${creditsPayment.id}) FILTER (WHERE ${creditsPayment.status} = 'overdue')::int",
    what: 'платежей просрочено',
  },
];

/** Все исходники одного каталога — без тестов и без артефактов сборки. */
function sourcesIn(dir: string): { file: string; source: string }[] {
  const out: { file: string; source: string }[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current)) {
      if (entry === 'node_modules' || entry === '.next') continue;
      const full = join(current, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (
        (!entry.endsWith('.ts') && !entry.endsWith('.tsx')) ||
        entry.endsWith('.test.ts') ||
        entry.endsWith('.test.tsx')
      ) {
        continue;
      }
      out.push({ file: relative(ROOT, full).split(sep).join('/'), source: readFileSync(full, 'utf8') });
    }
  };
  walk(dir);
  return out;
}

/**
 * Область гейта — весь проект: `lib/`, `components/` и `app/`.
 *
 * Список — часть КОНТРАКТА гейта, а не деталь реализации: сузить его молча
 * нельзя, на это есть проверка ниже («область гейта — весь проект»).
 */
const GATE_SCOPE_DIRS = ['lib', 'components', 'app'] as const;

/**
 * Исходники всего проекта: `lib/`, `components/` и `app/`.
 *
 * Нужны там, где копия правила может оказаться в КЛИЕНТСКОМ коде: гейт,
 * смотрящий только на `lib/`, такую копию не видит. Так было с пределом
 * файлов на документ — он был написан и в серверном модуле, и в клиентской
 * панели, а гейт на «правило живёт в одном месте» смотрел только на `lib/`.
 */
function projectSources(): { file: string; source: string }[] {
  return GATE_SCOPE_DIRS.flatMap((dir) => sourcesIn(join(ROOT, dir)));
}

/**
 * Исходник без комментариев: объявление правила в комментарии — не
 * объявление, а объяснение, и гейт не должен на нём спотыкаться.
 */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
}

/**
 * Где объявлено правило: объявление константы или функции.
 *
 * ## Почему регулярки БЕЗ флага `g`
 *
 * У глобальной регулярки `test` помнит `lastIndex` между вызовами: после
 * удачного совпадения следующий `test` начинает искать **с места прошлого
 * совпадения**, а не с начала. Регулярки здесь переиспользуются по всем
 * файлам обхода — значит объявление в СЛЕДУЮЩЕМ файле, стоящее ВЫШЕ
 * оставшегося смещения, не находилось вовсе: `test` возвращал `false`, и
 * дубль правила проходил гейт молча.
 *
 * Ловушка в проекте известна и в двух других гейтах снята сразу:
 * `lib/security/harness-one-place.test.ts` и `lib/reminders/spec-build.test.ts`
 * — там флаг `g` убран и стоит примечание. Здесь он был забыт, а гейт — самый
 * большой из трёх (21 + 4 + 4 правила, обход `lib/`, `components/`, `app/`).
 *
 * Поведение для нынешнего кода то же: правил-дублей в проекте нет, значит и
 * набор найденных файлов не меняется. Проверка — в блоке «гейт не теряет
 * дубль» ниже.
 */
function declarationsOf(sources: { file: string; source: string }[], name: string): string[] {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Без флага `g`: иначе `test` помнит lastIndex между вызовами, и объявление
  // в следующем файле «теряется» (см. шапку функции).
  const constRe = new RegExp(`(?:export\\s+)?const\\s+${escaped}\\b`);
  const fnRe = new RegExp(`(?:export\\s+)?(?:async\\s+)?function\\s+${escaped}\\b`);
  const found: string[] = [];
  for (const mod of sources) {
    const source = withoutComments(mod.source);
    if (constRe.test(source) || fnRe.test(source)) found.push(mod.file);
  }
  return found;
}

/**
 * Где объявлен ТИП: объявление типа или интерфейса.
 *
 * Отдельный приём от `declarationsOf`: форма факта (какие поля у «состояния
 * суток» или у «сводки по бонусам») — это тоже правило, и копия такой формы
 * разъезжается так же молча, как копия функции. Пере-экспорт
 * (`export type { X } from …`) объявлением НЕ считается: он не описывает
 * форму, а ссылается на чужую.
 */
function typeDeclarationsOf(sources: { file: string; source: string }[], name: string): string[] {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Объявление — это `type X =` / `type X extends` / `interface X {`.
  // Импорт (`import { type X }`) объявлением НЕ считается: там после имени
  // идёт запятая или закрывающая скобка, а не знак «=».
  // Без флага `g` — та же причина, что в `declarationsOf` (lastIndex).
  const typeRe = new RegExp(`(?:export\\s+)?type\\s+${escaped}\\s*(?:=|<|extends\\b)`);
  const ifaceRe = new RegExp(`(?:export\\s+)?interface\\s+${escaped}\\s*(?:extends\\b|\\{)`);
  const found: string[] = [];
  for (const mod of sources) {
    const source = withoutComments(mod.source);
    if (typeRe.test(source) || ifaceRe.test(source)) found.push(mod.file);
  }
  return found;
}

describe('правило живёт в одном месте', () => {
  // Область — ВЕСЬ проект (см. `GATE_SCOPE_DIRS`): копия правила в клиентском
  // коде видна гейту так же, как в серверном.
  const sources = projectSources();

  for (const rule of RULES) {
    it(`${rule.name} (${rule.what}) объявлено ровно в одном модуле`, () => {
      const found = declarationsOf(sources, rule.name);
      expect(
        found,
        `${rule.name}: правило должно быть объявлено ровно один раз — в ${rule.expected}`,
      ).toEqual([rule.expected]);
    });
  }

  it('правило не «уехало» из ожидаемого модуля', () => {
    for (const rule of RULES) {
      const found = declarationsOf(sources, rule.name);
      expect(found.length, `${rule.name}: объявлений ${found.length}`).toBe(1);
    }
  });
});

/**
 * Область гейта — ВЕСЬ проект (промт КАРМАНА #1197).
 *
 * ## Что было сломано
 *
 * Двадцать одно правило из `RULES` (граница суток, PKCE, аудит vault, владение
 * строкой, разбор даты, печать московского времени, русское окончание, разбор
 * ставки) проверялись ТОЛЬКО по `lib/`. То есть копия любого из них в
 * `components/` или `app/` — а это клиентский код, нормальная часть
 * приложения — прошла бы гейт молча.
 *
 * Это ровно тот класс, который уже случался с проектом: предел файлов на
 * документ был написан и в серверном модуле, и в клиентской панели, а гейт на
 * «правило живёт в одном месте» смотрел только на `lib/` (разбор нитки #931,
 * письмо мозгу от 03.12: «гейт, следящий за дублями, не видел дубль, потому
 * что дубль лежал не в том каталоге, который гейт перечислил»).
 *
 * ## Почему это проверка, а не разовая правка
 *
 * Область — свойство гейта, и оно может быть сужено снова тем же способом:
 * «перечислю каталоги, которые сейчас нужны». Поэтому область объявлена
 * (`GATE_SCOPE_DIRS`) и на неё есть проверка: сузь до `lib/` — покраснеет
 * здесь. И негативный контроль: копия объявления в клиентском каталоге
 * обязана быть ВИДНА гейту (гейт, который ничего не находит, неотличим от
 * гейта, который проверяет и не находит).
 */
describe('область гейта — весь проект', () => {
  const sources = projectSources();

  it('гейт смотрит на lib/, components/ и app/ — не только на серверный код', () => {
    const dirs = new Set(sources.map((mod) => mod.file.split('/')[0]));
    expect(
      [...dirs].sort(),
      'область гейта сузилась: копия правила в клиентском коде снова пройдёт молча',
    ).toEqual(['app', 'components', 'lib']);
  });

  it('копия правила в клиентском коде видна гейту (негативный контроль)', () => {
    const copy = [
      {
        file: 'components/app/копия-правила.tsx',
        source: 'export const formatIsoDate = (value: string) => value;',
      },
    ];
    expect(declarationsOf(copy, 'formatIsoDate')).toEqual(['components/app/копия-правила.tsx']);
    // И в настоящем коде проекта второго объявления быть не должно.
    expect(declarationsOf(sources, 'formatIsoDate')).toEqual(['lib/format.ts']);
  });

  it('форма факта тоже видна в клиентском коде (тот же приём — по типу)', () => {
    const copy = [{ file: 'components/app/копия-формы.tsx', source: 'type PanelState = { a: number };' }];
    expect(typeDeclarationsOf(copy, 'PanelState')).toEqual(['components/app/копия-формы.tsx']);
  });
});

/**
 * Денежные правила по платежам — текстом, а не по имени (промт КАРМАНА #917).
 *
 * «Остаток к погашению» и «оплачено» — это числа, которые показываются на
 * главной, в карточке кредита и по банкам. Правило было написано в четырёх
 * местах (три — в `dashboard.ts`, одно — в `credits.ts`), и оно разъезжалось
 * молча: пока все четыре копии дают один результат, код «правильный», а
 * правка одной копии не трогает остальные три.
 */
describe('денежные правила по платежам написаны в проекте один раз', () => {
  const sources = projectSources();

  for (const rule of SQL_RULES) {
    it(`${rule.what} — одно место`, () => {
      const hits = sources
        .filter((mod) => withoutComments(mod.source).includes(rule.text))
        .map((mod) => mod.file);
      expect(hits, `${rule.what} написан в нескольких местах`).toEqual(['lib/services/credits.ts']);
    });
  }
});

/**
 * Русское окончание по числу — одно место (промт КАРМАНА #1166).
 *
 * ## Что было дублем
 *
 * Правило русского счёта («1 клетка / 2 клетки / 5 клеток») было написано дважды:
 *
 * - объявлением `plural` в `lib/accounts/pool-stats.ts`;
 * - встроенной строкой в калькуляторе досрочного погашения
 *   (`components/app/early-repayment-calculator.tsx` — «1 год / 2 года / 5 лет»).
 *
 * Две копии разъезжаются молча: правка одной не трогает вторую. Правило теперь
 * одно — `plural` в `lib/format.ts` (рядом с `formatNumber`, который печатает
 * само число).
 *
 * ## Почему гейт ловит и ВСТРОЕННУЮ форму
 *
 * Проверка «символ объявлен один раз» (см. `RULES` выше) видит только
 * объявления. Копия, написанная строкой, — не объявление, и такой гейт её
 * пропустил бы. Поэтому здесь ловится ТЕКСТ правила: «остаток от деления на 10
 * равен 1, а остаток от деления на 100 не равен 11» — в любом написании
 * (`mod10`/`mod100` или `x % 10`/`x % 100`).
 */
const PLURAL_RULE_TEXT =
  /(?:\bmod10\b|\w+\s*%\s*10)\s*===\s*1\s*&&\s*(?:\bmod100\b|\w+\s*%\s*100)\s*!==\s*11\b/;

describe('правило русского окончания написано в проекте один раз', () => {
  const sources = projectSources();

  it('текст правила встречается ровно в одном модуле — в каноне', () => {
    const hits = sources
      .filter((mod) => PLURAL_RULE_TEXT.test(withoutComments(mod.source)))
      .map((mod) => mod.file);
    expect(
      hits,
      'Правило русского окончания написано ещё где-то своей копией — оно живёт в ' +
        'lib/format.ts (plural), и копия разъезжается молча.',
    ).toEqual(['lib/format.ts']);
  });
});

/**
 * Правила домена «Документы» — по всему проекту (промт КАРМАНА #931).
 *
 * - **чтение полей и файлов документов** — было написано трижды (круг, свои
 *   документы, карточка документа) и разъезжалось молча;
 * - **предел файлов на документ** — был написан и в серверном модуле, и в
 *   клиентской панели (`MAX_FILES = 20` против `MAX_FILES_PER_DOCUMENT = 20`).
 *   Числа совпадали, поэтому копия выглядела безобидно, пока одна из них не
 *   разошлась с другой.
 *
 * Гейт смотрит на `lib/`, `components/` и `app/` — иначе копия в клиентском
 * коде от него ускользает.
 */
const PROJECT_RULES: Rule[] = [
  {
    name: 'loadDocumentParts',
    what: 'чтение полей и файлов документов',
    expected: 'lib/services/documents/parts.ts',
  },
  {
    name: 'groupFieldsByDocument',
    what: 'разложение полей документа по документам',
    expected: 'lib/services/documents/parts.ts',
  },
  {
    name: 'groupFilesByDocument',
    what: 'разложение файлов документа по документам',
    expected: 'lib/services/documents/parts.ts',
  },
  {
    name: 'MAX_FILES_PER_DOCUMENT',
    what: 'предел файлов на документ',
    expected: 'lib/documents/limits.ts',
  },
];

describe('правила домена «Документы» живут в одном месте', () => {
  const sources = projectSources();

  for (const rule of PROJECT_RULES) {
    it(`${rule.name} (${rule.what}) объявлено ровно в одном модуле`, () => {
      const found = declarationsOf(sources, rule.name);
      expect(found, `${rule.name} объявлено в нескольких местах`).toEqual([rule.expected]);
    });
  }

  it('предел файлов на документ не написан вторым числом', () => {
    // `MAX_FILES_PER_DOCUMENT` — каноническое имя, и `\b` после `MAX_FILES`
    // его не задевает (следующий символ — «_», тоже знак слова). Значит
    // standalone `MAX_FILES` — это ровно та копия, которую ищем.
    const hits = sources
      .filter((mod) => /\bMAX_FILES\b/.test(withoutComments(mod.source)))
      .map((mod) => mod.file);
    expect(hits, 'предел файлов на документ объявлен ещё где-то').toEqual([]);
  });

  it('выборка полей документа с id документа — одно место', () => {
    // Так выглядела копия чтения: поле выбирается вместе с id документа, по
    // которому потом и раскладывается по документам. Смена текста правила
    // без смены места роняет гейт — молча уехать не даёт.
    const hits = sources
      .filter((mod) => withoutComments(mod.source).includes('documentId: documentField.documentId'))
      .map((mod) => mod.file);
    expect(hits, 'выборка полей документа написана в нескольких местах').toEqual([
      'lib/services/documents/parts.ts',
    ]);
  });
});

/**
 * Владение платежом — одно место (промт КАРМАНА #964).
 *
 * Правило «платёж мой тогда и только тогда, когда мой кредит, которому он
 * принадлежит» было написано в проекте в ДВУХ видах: предварительным
 * SELECT'ом (`ownsCredit` — своя копия) и предикатом `exists(...)`, размазанным
 * по UPDATE и DELETE платежа. Два вида — две копии одного решения: правка одной
 * не трогала другую.
 *
 * Гейт смотрит на ТЕКСТ правила, а не только на имя: копия может выглядеть
 * иначе (другое имя, другой порядок условий), и проверка «символ объявлен один
 * раз» её тогда не увидит.
 */
describe('владение платежом написано в проекте один раз', () => {
  const sources = projectSources();

  it('старое написание правила (своя копия в UPDATE и DELETE) больше не встречается', () => {
    const hits = sources
      .filter((mod) =>
        withoutComments(mod.source).includes(
          'eq(creditsCredit.id, creditsPayment.creditId), ownership(user, creditsCredit.userId)',
        ),
      )
      .map((mod) => mod.file);
    expect(
      hits,
      'владение платежом написано ещё где-то своей копией — правило живёт в двух местах ' +
        'и разъезжается молча',
    ).toEqual([]);
  });

  it('каноническое правило используется ровно в одном модуле', () => {
    const hits = sources
      .filter((mod) => withoutComments(mod.source).includes('myCredit(user, creditsPayment.creditId)'))
      .map((mod) => mod.file);
    expect(
      hits,
      'владение платежом выражено каноническим правилом в нескольких местах',
    ).toEqual(['lib/services/payments.ts']);
  });
});

/**
 * Владение — В ПРЕДИКАТЕ ЗАПИСИ, а не предварительным SELECT'ом
 * (промт КАРМАНА #1102).
 *
 * ## Что было сломано
 *
 * Три домена — «Аккаунты», «Напоминания», «Карточки секретов» — проверяли
 * владение строкой ОТДЕЛЬНЫМ SELECT'ом, а запись делали по одному лишь id:
 * `.where(eq(<таблица>.id, ...))`. Между проверкой и записью строка успевает
 * исчезнуть, и тогда UPDATE не задевал НИ ОДНОЙ строки, а метод возвращал
 * `true`: человек видел «сохранено» при записи, которой не было, а удаление
 * карточки вдобавок писало ложный след в аудите.
 *
 * ## Почему это структурный гейт
 *
 * Поведением дубли не поймать: пока строка жива, оба варианта кода ведут себя
 * одинаково. Ловится только сравнением исходников — тем же приёмом, что и
 * остальные правила этого файла.
 *
 * Гейт смотрит на ТЕКСТ записи: «`.where(eq(...))` по одному id» — это и есть
 * старая форма правила, а канон выражен именем (`myAccount`, `myReminder`,
 * `myCard`, `myCardField`). Проверка идёт по нормализованному тексту (пробелы
 * схлопнуты), чтобы перенос строки не прятал копию от гейта.
 */
describe('владение строкой живёт в предикате записи, а не в отдельной проверке', () => {
  const sources = projectSources();

  /** Текст без комментариев и с нормализованными пробелами. */
  function flat(source: string): string {
    return withoutComments(source).replace(/\s+/g, ' ').trim();
  }

  /**
   * Старая форма правила: запись по одному лишь id.
   *
   * Список — по доменам, где владение должно быть в предикате. Каждая строка
   * — точный вид старой записи; в новой коде её быть не должно.
   */
  const OLD_FORM: { file: string; text: string }[] = [
    { file: 'lib/services/accounts.ts', text: '.where(eq(accountsAccount.id, input.id))' },
    { file: 'lib/services/accounts.ts', text: '.where(eq(accountsAccount.id, accountId))' },
    { file: 'lib/services/reminders.ts', text: '.where(eq(reminder.id, id))' },
    { file: 'lib/services/secrets/cards.ts', text: '.where(eq(secretsCard.id, input.id))' },
    { file: 'lib/services/secrets/cards.ts', text: '.where(eq(secretsCard.id, cardId))' },
    { file: 'lib/services/secrets/cards.ts', text: '.where(eq(secretsCard.id, input.cardId))' },
    {
      file: 'lib/services/secrets/cards.ts',
      text: '.delete(secretsCardField).where(eq(secretsCardField.id, fieldId))',
    },
  ];

  it('старое написание (запись по одному id) больше не встречается', () => {
    for (const rule of OLD_FORM) {
      const mod = sources.find((m) => m.file === rule.file);
      expect(mod, `${rule.file} не найден`).toBeDefined();
      expect(
        flat(mod!.source),
        `${rule.file}: владение строкой написано ещё раз отдельной проверкой (${rule.text}) — ` +
          'правило живёт в двух местах и разъезжается молча. Владение должно быть В ' +
          'ПРЕДИКАТЕ записи (myAccount / myReminder / myCard / myCardField)',
      ).not.toContain(rule.text);
    }
  });

  it('каноническое правило стоит в самой записи', () => {
    const expectations: [string, string][] = [
      ['lib/services/accounts.ts', '.where(myAccount(user,'],
      ['lib/services/reminders.ts', '.where(myReminder(user,'],
      ['lib/services/secrets/cards.ts', '.where(myCard(user,'],
      ['lib/services/secrets/cards.ts', '.where(myCardField(user,'],
    ];
    for (const [file, rule] of expectations) {
      const mod = sources.find((m) => m.file === file);
      expect(mod, `${file} не найден`).toBeDefined();
      expect(
        flat(mod!.source),
        `${file} не берёт канон владения в записи (${rule})`,
      ).toContain(rule);
    }
  });
});

/**
 * Правило «какой номер клетки активации показать» — одно место
 * (промт КАРМАНА #1270).
 *
 * ## Что было дублем
 *
 * Правило было написано в двух компонентах пятью строками, совпадавшими байт в
 * байт (`components/app/minimax-activate-dialog.tsx` ↔
 * `components/app/minimax-window.tsx`), и в обеих копиях стояло неверное условие
 * показа кнопки «Записать N-й номер»: `??` съедал случай «чек-ин есть, номера в
 * нём нет», и кнопка не появлялась никогда.
 *
 * ## Почему это структурный гейт
 *
 * Поведением дубли не поймать: пока обе копии дают один результат, код
 * «правильный». Ловится только сравнением исходников — тем же приёмом, что и
 * остальные правила этого файла. Гейт смотрит на ТЕКСТ старого написания: копия
 * может выглядеть иначе (другое имя, другой порядок), и проверка «символ
 * объявлен один раз» её тогда не увидит.
 *
 * ## Что ВНЕ области
 *
 * Серверные правила «какой номер ждём в выдаче» (`quota.nextIndex` в
 * `lib/accounts/pool.ts`, `lib/services/accounts.ts`, `lib/services/minimax.ts`) —
 * это ДРУГОЕ правило (что записать в журнал на сервере), и оно живёт своим
 * местом. Запрещено только написание UI-правила в компонентах.
 */
describe('правило «какой номер клетки активации показать» написано в проекте один раз', () => {
  const sources = projectSources();

  it('старое написание правила (своя копия в компонентах) больше не встречается', () => {
    const OLD_FORM = [
      'account.week.nextIndex ?? WEEKLY_ACTIVATION_LIMIT',
      'account.weekTodayIndex ??',
      'index !== (account.weekTodayIndex ?? index)',
    ];
    const hits: string[] = [];
    for (const mod of sources) {
      const body = withoutComments(mod.source);
      for (const text of OLD_FORM) {
        if (body.includes(text)) hits.push(`${mod.file} — ${text}`);
      }
    }
    expect(
      hits,
      'правило «какой номер клетки показать» написано ещё где-то своей копией — ' +
        'оно живёт в lib/accounts/activation-number.ts, и копия разъезжается молча',
    ).toEqual([]);
  });

  it('оба экрана берут канон, а не свою копию', () => {
    for (const file of ['components/app/minimax-window.tsx', 'components/app/minimax-activate-dialog.tsx']) {
      const mod = sources.find((m) => m.file === file);
      expect(mod, `${file} не найден`).toBeDefined();
      expect(
        withoutComments(mod!.source),
        `${file} не берёт канон правила (activationNumberView из ` +
          'lib/accounts/activation-number.ts)',
      ).toContain('activationNumberView(');
    }
  });
});

/**
 * Правила даты живут в одном месте (промт КАРМАНА #1037).
 *
 * ## Что было сломано
 *
 * - **Разбор даты** был написан дважды: канон `formatIsoDate` (`lib/format.ts`,
 *   строгий разбор `^ГГГГ-ММ-ДД$`) и своя копия `csvDate` (`lib/csv.ts`), которая
 *   делила строку по `-` без строгой проверки. Копия жила на трёх экспортных
 *   роутах, и на мусоре вела себя как та старая, уже исправленная копия:
 *   метка времени печаталась перевёрнутой (`03 05:44:50+00.09.2026`);
 * - **печать московского времени** была написана ЧЕТЫРЬМЯ копиями: полная
 *   подпись «ДД.ММ.ГГГГ ЧЧ:ММ» — в модуле напоминаний и в таблице напоминаний,
 *   короткая «ДД.ММ ЧЧ:ММ» — в «Текучке» и в обратном отсчёте. Копии разошлись
 *   в поведении: одна на мусорной метке времени отдавала «—», а три остальные
 *   падали (RangeError от `toISOString()` на NaN).
 *
 * ## Почему это структурный гейт
 *
 * Поведением дубли не поймать: пока все копии дают один результат, код
 * «правильный». Ловится только сравнением исходников — тем же приёмом, что и
 * остальные правила этого файла.
 */
describe('правила даты живут в одном месте', () => {
  const sources = projectSources();

  /**
   * Кому можно брать «сырой» московский момент (`utcToMoscowLocal`).
   *
   * Это календарные модули: им нужен момент как ДАННЫЕ (ключ суток, разбор
   * спецификации, конец ряда графика). Печать — это подпись для человека, и она
   * принадлежит канону (`lib/moscow.ts`). Список открытый, но добавление в него
   * — сознательное решение, а не побочный эффект правки.
   */
  const CALENDAR_MODULES = new Set([
    'lib/moscow.ts', // канон печати и сам московский календарь
    'lib/accounts/accounting.ts', // ключ операционных суток
    'lib/reminders/schedule.ts', // движок расписания (работает с 'YYYY-MM-DDTHH:MM')
    'lib/reminders/time.ts', // переэкспорт календаря + «следующий московский день»
    'components/app/minimax-activity-chart.tsx', // конец ряда графика — дата
    'components/app/minimax-daily-sums.tsx', // конец ряда сводки — дата
  ]);

  it('печать московского времени — только канон: сырой момент берут лишь календарные модули', () => {
    const violators = sources
      .filter((mod) => withoutComments(mod.source).includes('utcToMoscowLocal'))
      .map((mod) => mod.file)
      .filter((file) => !CALENDAR_MODULES.has(file));
    expect(
      violators,
      'печать московского времени пишут по-своему — правило живёт в нескольких местах ' +
        'и разъезжается молча. Подпись для человека — formatMoscowInstant / ' +
        'formatMoscowShortInstant из lib/moscow.ts; если модулю нужен московский момент ' +
        'как ДАННЫЕ (ключ суток, разбор спецификации) — это осознанно и в списке выше',
    ).toEqual([]);
  });

  it('места печати берут канон, а не пишут своё', () => {
    const expectations: [string, string][] = [
      ['lib/reminders/spec-display.ts', 'formatMoscowInstant'],
      ['components/app/reminders-table.tsx', 'formatMoscowInstant'],
      ['components/app/minimax-traffic.tsx', 'formatMoscowShortInstant'],
      ['components/app/minimax-countdown.tsx', 'formatMoscowShortInstant'],
    ];
    for (const [file, fn] of expectations) {
      const mod = sources.find((m) => m.file === file);
      expect(mod, `${file} не найден`).toBeDefined();
      expect(
        withoutComments(mod!.source),
        `${file} печатает московское время по-своему — канон: ${fn} (lib/moscow.ts)`,
      ).toContain(fn);
    }
  });

  it('разбор даты для выгрузки — канон formatIsoDate, а не своя копия', () => {
    const csv = sources.find((mod) => mod.file === 'lib/csv.ts');
    expect(csv, 'lib/csv.ts не найден').toBeDefined();
    const body = withoutComments(csv!.source);
    expect(body, 'csvDate обязан брать разбор даты у канона formatIsoDate').toContain(
      'formatIsoDate(',
    );
    expect(body, 'в lib/csv.ts снова появилась своя копия разбора даты').not.toContain(
      ".split('-')",
    );
  });
});

/**
 * ФОРМА факта описана в проекте один раз (промт КАРМАНА #1153).
 *
 * ## Что было сломано
 *
 * Два факта о «Минимаксе» были описаны в проекте дважды — и обе копии
 * разъезжались **молча**, потому что у копии был СВОЙ тип:
 *
 * - **состояние суток аккаунта**: `PanelState` (`lib/accounts/panel-state.ts`)
 *   и `DailyState` (`lib/services/minimax-daily.ts`) — те же восемь полей,
 *   те же имена, те же комментарии. Плюс перенос `toDailyState()` — «поле в
 *   поле», причём параметр был написан руками, а не `PanelState`, поэтому
 *   TypeScript лишние поля не проверял: добавленное в канон поле просто
 *   **терялось** по дороге, без ошибки компиляции;
 * - **сводка по бонусам**: `OperationalBonusStats` (форма) и `BonusStatsView`
 *   (`lib/accounts/pool-stats.ts`) — та же сводка, переписанная руками на 26
 *   полей, плюс третья копия — перенос «поле в поле» на странице раздела
 *   (`app/(app)/minimax/page.tsx`). Новое поле сводки в `BonusStatsView` не
 *   попадало, и панель показывала бы неполные данные — снова молча.
 *
 * ## Почему это структурный гейт
 *
 * Поведением дубли не поймать: пока обе копии дают один результат, код
 * «правильный». Ловится только сравнением исходников — тем же приёмом, что и
 * остальные правила этого файла.
 *
 * Гейт смотрит и на КОПИЮ (`DailyState` не должен вернуться), и на СПОСОБ
 * описания (`BonusStatsView` обязан быть ВЫВЕДЕН из канона, а не переписан
 * руками), и на перенос формы «поле в поле» (страница раздела отдаёт сводку
 * целиком).
 */
describe('форма факта описана в проекте один раз', () => {
  const sources = projectSources();

  it('состояние суток аккаунта объявлено ровно в одном модуле', () => {
    expect(
      typeDeclarationsOf(sources, 'PanelState'),
      'PanelState: форма состояния суток объявлена в нескольких местах — правило ' +
        'разъезжается молча. Канон — lib/accounts/panel-state.ts',
    ).toEqual(['lib/accounts/panel-state.ts']);
  });

  it('вторая копия формы состояния суток не вернулась', () => {
    expect(
      typeDeclarationsOf(sources, 'DailyState'),
      'DailyState: снова появилась вторая форма состояния суток. Форма одна — ' +
        'PanelState (lib/accounts/panel-state.ts)',
    ).toEqual([]);
  });

  it('форма сводки по бонусам объявлена ровно в одном модуле', () => {
    expect(
      typeDeclarationsOf(sources, 'OperationalBonusStats'),
      'OperationalBonusStats: форма сводки по бонусам объявлена в нескольких ' +
        'местах. Канон — lib/accounts/accounting.ts',
    ).toEqual(['lib/accounts/accounting.ts']);
  });

  it('вид сводки выведен из канона, а не переписан руками', () => {
    const mod = sources.find((m) => m.file === 'lib/accounts/pool-stats.ts');
    expect(mod, 'lib/accounts/pool-stats.ts не найден').toBeDefined();
    const body = withoutComments(mod!.source);
    expect(
      body,
      'BonusStatsView обязан быть выведен из канона (Omit<OperationalBonusStats, …>), ' +
        'а не переписан руками: переписанная форма разъезжается с каноном молча',
    ).toContain('Omit<');
  });

  it('страница раздела не переписывает сводку по полям', () => {
    const page = sources.find((m) => m.file === 'app/(app)/minimax/page.tsx');
    expect(page, 'app/(app)/minimax/page.tsx не найден').toBeDefined();
    expect(
      withoutComments(page!.source),
      'страница раздела переписывает сводку по полям — это третья копия формы. ' +
        'Сводка отдаётся целиком (bonusStats={bonus})',
    ).not.toContain('bonusStats={{');
  });
});

/**
 * САМ гейт не должен терять дубль (промт КАРМАНА #1177).
 *
 * ## Что было сломано
 *
 * `declarationsOf` и `typeDeclarationsOf` собирали регулярки С ФЛАГОМ `g` и
 * переиспользовали их по всем файлам обхода. У глобальной регулярки `test`
 * помнит `lastIndex` между вызовами: после удачного совпадения следующий
 * `test` начинает искать **с места прошлого совпадения**, а не с начала.
 *
 * Значит объявление в СЛЕДУЮЩЕМ по обходу файле, стоящее ВЫШЕ оставшегося
 * смещения, просто не находилось: `test` возвращал `false`, файл не попадал
 * в список — и дубль правила проходил гейт МОЛЧА.
 *
 * Ловушка в проекте известна и в двух других гейтах снята сразу:
 * `lib/security/harness-one-place.test.ts` и `lib/reminders/spec-build.test.ts`
 * — там флаг `g` убран и стоит примечание. Здесь он был забыт, а гейт — самый
 * большой из трёх (21 + 4 + 4 правила, обход `lib/`, `components/`, `app/`).
 *
 * ## Почему это тот же класс, что «гейт проходит вхолостую»
 *
 * Гейт существует затем, чтобы ловить дубль правила. Если он сам дубль не
 * видит, он выдаёт не «я не заметил проблему», а **ложную санкцию**
 * «проблемы нет» (см. `docs/gates.md`).
 *
 * ## Кейс синтетический и детерминированный
 *
 * Канон объявлен ПОЗДНО в первом файле, дубль — РАННО во втором. На старой
 * реализации (с флагом `g`) второй файл не виден вовсе; размеры отступов
 * заданы так, чтобы остаток смещения заведомо перекрывал позицию дубля.
 */
describe('гейт «правило живёт в одном месте» не теряет дубль', () => {
  /** Исходник-кандидат: объявление правила в начале или в конце файла. */
  function fileWith(
    name: string,
    declaration: string,
    at: 'start' | 'end',
  ): { file: string; source: string } {
    const padding = 'x'.repeat(300);
    const source = at === 'end' ? `${padding}\n${declaration}\n` : `${declaration}\n${padding}\n`;
    return { file: `${name}.ts`, source };
  }

  it('дубль объявления константы в следующем файле виден', () => {
    const canonical = fileWith('lib/a', 'export const myRule = 1;', 'end');
    const duplicate = fileWith('lib/b', 'export const myRule = 1;', 'start');
    expect(
      declarationsOf([canonical, duplicate], 'myRule'),
      'гейт потерял дубль объявления: регулярка с флагом `g` помнит lastIndex между ' +
        'вызовами и в следующем файле ищет уже после прошлого совпадения',
    ).toEqual(['lib/a.ts', 'lib/b.ts']);
  });

  it('дубль объявления функции в следующем файле виден', () => {
    const canonical = fileWith('lib/a', 'export function myRule() {}', 'end');
    const duplicate = fileWith('lib/b', 'export function myRule() {}', 'start');
    expect(
      declarationsOf([canonical, duplicate], 'myRule'),
      'гейт потерял дубль объявления функции — та же причина (lastIndex у глобальной регулярки)',
    ).toEqual(['lib/a.ts', 'lib/b.ts']);
  });

  it('дубль объявления типа в следующем файле виден', () => {
    const canonical = fileWith('lib/a', 'export type MyRule = string;', 'end');
    const duplicate = fileWith('lib/b', 'export type MyRule = string;', 'start');
    expect(
      typeDeclarationsOf([canonical, duplicate], 'MyRule'),
      'гейт потерял дубль объявления типа — та же причина (lastIndex у глобальной регулярки)',
    ).toEqual(['lib/a.ts', 'lib/b.ts']);
  });
});

/**
 * ФОРМАТ строки аудита выдачи — одно место (промт КАРМАНА #1234).
 *
 * ## Что было дублем
 *
 * Строка выдачи в аудите vault (`secrets_audit`, действие `minimax_account_issued`)
 * пишется в одном месте (`lib/services/minimax.ts`) и читается в ДВУХ:
 *
 * - канон — `parseIssueDetail` (`lib/accounts/traffic.ts`): его берёт «Текучка»;
 * - своя копия — двумя регулярками в `lib/services/minimax-consumer-tiers.ts`
 *   (статистика тысячных): свой класс (`/класс (points_[0-9]+)/`) и свои очки
 *   (`/очки ([0-9]+)/`).
 *
 * Копии разъезжаются МОЛЧА, и разъехались уже: канон отдаёт «не знаем» (`null`),
 * а копия — ноль; класс канон читает как `([a-z0-9_]+)`, а копия — только как
 * `points_<цифры>`. Гейта на это правило не было вовсе.
 *
 * ## Почему гейт ловит ТЕКСТ, а не только имя
 *
 * Проверка «символ объявлен один раз» видит только объявления. Копия могла
 * выглядеть как угодно (другое имя, другая регулярка) — и тогда гейт по имени
 * её бы не увидел. Поэтому ловится ТЕКСТ правила: «очки (», «клетка (»,
 * «класс (» — сколько раз в проекте написано разбор поля выдачи, столько и
 * должно быть раз: один.
 */
describe('формат строки аудита выдачи живёт в одном месте', () => {
  const sources = projectSources();

  it('строку выдачи пишет один модуль', () => {
    const hits = sources
      .filter((mod) => withoutComments(mod.source).includes('выдан аккаунт #'))
      .map((mod) => mod.file);
    expect(
      hits,
      'строку аудита выдачи пишут в нескольких местах — формат разъезжается молча',
    ).toEqual(['lib/services/minimax.ts']);
  });

  it('разбор строки объявлен ровно в одном модуле — в каноне', () => {
    const found = declarationsOf(sources, 'parseIssueDetail');
    expect(
      found,
      'разбор строки аудита выдачи должен быть объявлен ровно один раз — ' +
        'в lib/accounts/traffic.ts',
    ).toEqual(['lib/accounts/traffic.ts']);
  });

  it('разбор полей строки написан текстом ровно в одном модуле', () => {
    // Слово перед скобкой — граница слова: «карточки (» не есть «очки (».
    for (const text of ['очки', 'клетка', 'класс']) {
      const re = new RegExp(`(?<![\\p{L}])${text} \\(`, 'u');
      const hits = sources
        .filter((mod) => re.test(withoutComments(mod.source)))
        .map((mod) => mod.file);
      expect(
        hits,
        `разбор поля «${text}» строки аудита написан в нескольких местах — правило ` +
          'живёт в двух копиях и разъезжается молча. Канон — parseIssueDetail ' +
          '(lib/accounts/traffic.ts)',
      ).toEqual(['lib/accounts/traffic.ts']);
    }
  });
});

/**
 * Правила входа машинных каналов — в проекте по одному разу (промт КАРМАНА #1390).
 *
 * ## Что было дублем
 *
 * Правило «достать токен из `Authorization` и сравнить его с секретом за
 * постоянное время» было написано в ЧЕТЫРЁХ модулях:
 *
 *  - `lib/hotline/auth.ts` → `checkHotlineBearer` (relay Телефона);
 *  - `lib/prompts/auth.ts` → `checkPromptsBearer` (канал Мозга);
 *  - `lib/prompts/section-auth.ts` → `resolveSectionByToken` (раздел библиотеки);
 *  - `lib/telegram/config.ts` → `checkInternalBearer` (Telegram и напоминания) —
 *    и эта копия была САМОЙ ОПАСНОЙ: у неё не было своего объявления
 *    `bearerValue`/`secretsEqual`, поэтому гейт PR #445, искавший объявления
 *    символов, её не увидел. Правка контракта разъехалась бы молча.
 *
 * Ответ «канал не настроен» (503) был написан в шести местах роутов.
 *
 * ## Почему гейт ловит не по имени символа
 *
 * Копия правила может выглядеть как угодно: другое имя, свой разбор, своя
 * сверка. Поэтому здесь гейт смотрит на СЛЕДЫ правила, а не на объявление:
 *
 *  - `timingSafeEqual` — сверка за постоянное время живёт в одном модуле;
 *  - литерал `'Bearer '` — строгий разбор заголовка живёт в одном модуле;
 *  - `await runtimeSecret(` — «взять рантайм-секрет и сверить» живёт в одном
 *    модуле;
 *  - тексты ответа «не настроен» — в одном модуле, и роуты своего ответа не
 *    пишут.
 *
 * Это тот же приём, что и в остальных правилах этого файла: ловится ТЕКСТ
 * правила, потому что копия может называться как угодно.
 */

/** Модули, где встречается текст правила (без комментариев). */
function modulesWithText(sources: { file: string; source: string }[], text: string): string[] {
  return sources.filter((mod) => withoutComments(mod.source).includes(text)).map((mod) => mod.file);
}

/**
 * Модули, где встречается вызов по регулярке.
 *
 * Регулярки БЕЗ флага `g` — по той же причине, что и в `declarationsOf`:
 * глобальная регулярка помнит `lastIndex` между вызовами и в следующем файле
 * ищет уже после прошлого совпадения (см. шапку `declarationsOf`).
 */
function modulesWithPattern(sources: { file: string; source: string }[], re: RegExp): string[] {
  return sources.filter((mod) => re.test(withoutComments(mod.source))).map((mod) => mod.file);
}

/** Сверка за постоянное время: примитив `timingSafeEqual`. */
const TIMING_SAFE_EQUAL = /timingSafeEqual/;

/** Строгий разбор Bearer: литерал со схемой и ровно одним пробелом. */
const STRICT_BEARER_PREFIX = "'Bearer '";

/** «Взять рантайм-секрет» — вызов резолвера. */
const RUNTIME_SECRET_CALL = /await\s+runtimeSecret\s*\(/;

/**
 * Модули, где сверяют токен из заголовка `Authorization` с секретом.
 *
 * Условие — ДВА признака сразу: постоянное время И разбор заголовка. По
 * одному признаку правило было бы слишком широким: `timingSafeEqual` в
 * проекте есть ещё в трёх местах, и все три — ДРУГИЕ правила:
 *
 *  - `lib/auth/password.ts` → сверка хэшей пароля;
 *  - `lib/services/twofactor.ts` → сверка хэшей recovery-кода;
 *  - `lib/secrets/provision-key.ts` → сверка хэшей provisioning-ключа.
 *
 * Они сравнивают не токен из заголовка, а хэши, и длина у них может быть
 * разной — это осмысленно и менять нечего. Ловить надо именно СОВОКУПНОСТЬ
 * «разобрали Bearer → сверили с секретом».
 */
function modulesComparingBearer(sources: { file: string; source: string }[]): string[] {
  return sources
    .filter((mod) => TIMING_SAFE_EQUAL.test(withoutComments(mod.source)))
    .filter((mod) => withoutComments(mod.source).includes(STRICT_BEARER_PREFIX))
    .map((mod) => mod.file);
}

/** Тексты ответа «не настроен» — их видит владелец и Мозг. */
const NOT_CONFIGURED_TEXTS = [
  'hotline relay не настроен',
  'канал промтов не настроен',
  'канал промтов раздела не настроен',
];

describe('правила входа машинных каналов написаны в проекте один раз', () => {
  const sources = projectSources();

  it('сверка Bearer-токена с секретом живёт в одном модуле', () => {
    expect(
      modulesComparingBearer(sources),
      'сверка токена из заголовка Authorization с секретом написана ещё где-то своей ' +
        'копией — правило живёт в двух местах и разъезжается молча. Канон — lib/api/bearer.ts',
    ).toEqual(['lib/api/bearer.ts']);
  });

  it('строгий разбор Bearer живёт в одном модуле', () => {
    expect(
      modulesWithText(sources, STRICT_BEARER_PREFIX),
      'разбор заголовка Authorization (схема «Bearer » с одним пробелом) написан ещё ' +
        'где-то своей копией. Канон — lib/api/bearer.ts',
    ).toEqual(['lib/api/bearer.ts']);
  });

  it('«взять рантайм-секрет и сверить» живёт в одном модуле', () => {
    expect(
      modulesWithPattern(sources, RUNTIME_SECRET_CALL),
      'рантайм-секрет читает ещё кто-то свой копией — правило входа канала живёт в ' +
        'двух местах. Канон — lib/api/machine-channel.ts',
    ).toEqual(['lib/api/machine-channel.ts']);
  });

  it('тексты ответа «не настроен» живут в одном модуле', () => {
    for (const text of NOT_CONFIGURED_TEXTS) {
      expect(
        modulesWithText(sources, text),
        `ответ «${text}» написан ещё где-то своей копией — каналы начнут отвечать ` +
          'разными фразами на одно и то же состояние. Канон — lib/api/machine-channel.ts',
      ).toEqual(['lib/api/machine-channel.ts']);
    }
  });

  it('роут машинного канала не пишет свой ответ «не настроен»', () => {
    const inRoutes = sources
      .filter((mod) => mod.file.startsWith('app/api/'))
      .filter((mod) => withoutComments(mod.source).includes('не настроен'))
      .map((mod) => mod.file);
    expect(
      inRoutes,
      'роут отвечает «не настроен» сам — ответ живёт в одном месте ' +
        '(lib/api/machine-channel.ts), иначе правка одного канала не трогает другой',
    ).toEqual([]);
  });
});

/**
 * Гейт входа машинных каналов не должен быть слепым (промт КАРМАНА #1390).
 *
 * Гейт, который ничего не находит, неотличим от гейта, который проверяет и не
 * находит. Поэтому ниже — синтетические копии правила: каждая обязана быть
 * ВИДНА гейту. Форма копий — как у настоящей четвёртой копии, которую гейт
 * PR #445 пропустил: свой разбор заголовка и своя сверка, без объявления
 * примитивов.
 */
describe('гейт входа машинных каналов видит копию правила', () => {
  /** Копия правила «разобрать Bearer и сверить» — как была в `lib/telegram/config.ts`. */
  const copy = {
    file: 'components/app/копия-правила.tsx',
    source: [
      "import { timingSafeEqual } from 'node:crypto';",
      'export function checkSomething(authHeader: string | null): boolean {',
      "  const prefix = 'Bearer ';",
      '  if (!authHeader || !authHeader.startsWith(prefix)) return false;',
      '  const provided = Buffer.from(authHeader.slice(prefix.length));',
      '  const expected = Buffer.from(secret);',
      '  if (provided.length !== expected.length) return false;',
      '  return timingSafeEqual(provided, expected);',
      '}',
    ].join('\n'),
  };

  it('копия сверки видна гейту', () => {
    expect(modulesComparingBearer([copy])).toEqual([copy.file]);
    expect(modulesWithText([copy], STRICT_BEARER_PREFIX)).toEqual([copy.file]);
  });

  it('сверка ХЭШЕЙ — другое правило, гейт её не ловит', () => {
    // Негативный контроль на широту правила: `timingSafeEqual` в проекте есть
    // ещё в трёх местах (пароль, recovery-код, provisioning-ключ) — там
    // сравнивают хэши, а не токен из заголовка. Если правило начнёт ловить и
    // их, оно станет шумным, и его выключат.
    const hashCompare = {
      file: 'lib/auth/password.ts',
      source: [
        'function safeEqualStrings(left: string, right: string): boolean {',
        "  const a = crypto.createHash('sha256').update(left).digest();",
        "  const b = crypto.createHash('sha256').update(right).digest();",
        '  return crypto.timingSafeEqual(a, b);',
        '}',
      ].join('\n'),
    };
    expect(modulesComparingBearer([hashCompare])).toEqual([]);
  });

  it('копия разбора Bearer видна гейту', () => {
    expect(modulesWithText([copy], STRICT_BEARER_PREFIX)).toEqual([copy.file]);
  });

  it('копия чтения рантайм-секрета видна гейту', () => {
    const secretCopy = {
      file: 'lib/секрет-копия.ts',
      source: "const secret = await runtimeSecret('HOTLINE_RELAY_SECRET');",
    };
    expect(modulesWithPattern([secretCopy], RUNTIME_SECRET_CALL)).toEqual([secretCopy.file]);
  });

  it('свой ответ «не настроен» в роуте виден гейту', () => {
    const routeCopy = {
      file: 'app/api/чего-то/route.ts',
      source:
        "return NextResponse.json({ error: 'чего-то не настроен' }, { status: 503 });",
    };
    const inRoutes = [routeCopy].filter((mod) => mod.file.startsWith('app/api/'));
    expect(
      inRoutes
        .filter((mod) => withoutComments(mod.source).includes('не настроен'))
        .map((mod) => mod.file),
    ).toEqual([routeCopy.file]);
  });
});

/**
 * Правила о секретной строке — в проекте по одному разу (промт КАРМАНА #1421).
 *
 * ## Что было дублем
 *
 * Правило «секретная строка (токен комнаты, времянка) хэшируется SHA-256 в hex и
 * отсевается по форме ДО запроса в БД» было написано в двух модулях:
 *
 *  - `lib/secrets/token.ts` → `hashToken` / `looksLikeToken`;
 *  - `lib/secrets/bootstrap-code.ts` → `hashBootstrapCode` / `looksLikeBootstrapCode`.
 *
 * Тела совпадали побайтно — различалось только имя параметра. Две копии — значит
 * правка контракта разъезжается молча: правили одну, а на бою осталась вторая.
 * Канон — `lib/secrets/secret-key.ts`.
 *
 * ## Почему гейт ловит по СЛЕДУ, а не по имени
 *
 * Копия правила может называться как угодно: четвёртая копия правила Bearer
 * имела своих имён и прошла гейт, искавший объявления символов (нить #1390).
 * Поэтому здесь гейт смотрит на СЛЕДЫ:
 *
 *  - **хэш секрета** — sha256, сведённый к строке hex;
 *  - **отсев по форме** — «свой префикс И значение длиннее хвоста» (одно
 *    выражение: `startsWith(…) && … .length > …`).
 *
 * ## Что ещё ловит: словарь ключей — не объект
 *
 * Имя ключа секрета задаёт владелец комнаты, и законное env-имя может совпадать
 * с именем СВОЙСТВА `Object.prototype` (`constructor`, `toString`, `__proto__`).
 * Словарь выдачи на обычном объекте ломал два контракта: промах ключа проходил
 * как «есть» (тихий 200 вместо громкого 404 — G331), а секрет под именем
 * `__proto__` терялся целиком. Поэтому в vault-коде словарь ключей — `Map`,
 * и ниже гейт следит, чтобы словарь на объекте не появился снова.
 */

/** Канон правил о секретной строке. */
const CANON_SECRET_KEY = 'lib/secrets/secret-key.ts';

/** SHA-256 — модуль, где хэш считается. */
const SHA256_CALL = /createHash\(\s*['"]sha256['"]\s*\)/;

/** … и сведён к строке hex — модуль, где хэш кладётся в БД. */
const HEX_DIGEST = /digest\(\s*['"]hex['"]\s*\)/;

/**
 * Отсев по форме: «свой префикс И значение длиннее хвоста» — ОДНО выражение.
 *
 * Оба признака нужны: по одному правило слишком широкое (`startsWith` есть в
 * десятке модулей, `length >` — тем более).
 */
const PREFIX_FILTER_SHAPE = /startsWith\([^)]*\)[\s\S]{0,160}?&[\s\S]{0,160}?\.length\s*>/;

/** Словарь ключей, объявленный на объекте: `const secrets: Record<string, …> = {}`. */
const OBJECT_KEY_DICT = /(?:const|let|var)\s+\w+\s*:\s*Record<string,[^>]*>\s*=\s*\{/;

/** Та же мысль через `as`: `const secrets = {} as Record<string, …>`. */
const OBJECT_KEY_DICT_AS = /(?:const|let|var)\s+\w+\s*=\s*\{\s*as\s+Record<string,[^>]*>/;

/**
 * Исключения из правила «хэш секрета живёт в одном модуле».
 *
 * Список пуст не значит «правило не проверяется»: правило проверяется ВСЕГДА, а
 * пустой список означает, что исключений нет. Исключение, о котором не помнят, —
 * это тихая дыра, поэтому список объявлен явно (как `ALLOWED_WHOLE_CLEAR` в
 * `lib/limits/counter-map.test.ts`).
 */
const ALLOWED_SHA256_HEX: Record<string, string> = {
  'lib/auth/totp.ts':
    'легаси-хэш recovery-кода БЕЗ соли: KDF её не изменит, иначе старые коды перестали бы ' +
    'работать. Это ДРУГОЕ правило (KDF recovery-кода), а не хэш секрета',
};

/** Модули vault'а: там живут словари ключей и правила о секретной строке. */
function isVaultFile(file: string): boolean {
  return (
    file === 'lib/services/secrets.ts' ||
    file.startsWith('lib/services/secrets/') ||
    file.startsWith('lib/secrets/')
  );
}

/** Модули, где sha256-хэш сведён к строке hex. */
function modulesHashingToHex(sources: { file: string; source: string }[]): string[] {
  return sources
    .filter((mod) => SHA256_CALL.test(withoutComments(mod.source)))
    .filter((mod) => HEX_DIGEST.test(withoutComments(mod.source)))
    .map((mod) => mod.file);
}

/** Модули, где значение отсевается по префиксу И по длине. */
function modulesWithPrefixFilter(sources: { file: string; source: string }[]): string[] {
  return sources
    .filter((mod) => PREFIX_FILTER_SHAPE.test(withoutComments(mod.source)))
    .map((mod) => mod.file);
}

/** Модули vault'а, где словарь ключей собран на объекте. */
function modulesWithObjectKeyDict(sources: { file: string; source: string }[]): string[] {
  return sources
    .filter((mod) => isVaultFile(mod.file))
    .filter((mod) => {
      const source = withoutComments(mod.source);
      return OBJECT_KEY_DICT.test(source) || OBJECT_KEY_DICT_AS.test(source);
    })
    .map((mod) => mod.file);
}

describe('правила о секретной строке написаны в проекте один раз (промт КАРМАНА #1421)', () => {
  const sources = projectSources();

  it('хэш секрета (SHA-256 в hex) живёт в одном модуле', () => {
    const found = modulesHashingToHex(sources).filter((file) => !(file in ALLOWED_SHA256_HEX));
    expect(
      found,
      'хэш секрета посчитан ещё где-то своей копией — правило живёт в двух местах и ' +
        'разъезжается молча: правили одну копию, а вторая осталась со старым хэшем. ' +
        'Канон — lib/secrets/secret-key.ts. Если правило действительно другое — внеси его ' +
        'в ALLOWED_SHA256_HEX с причиной.',
    ).toEqual([CANON_SECRET_KEY]);
  });

  it('отсев значения по префиксу и длине живёт в одном модуле', () => {
    expect(
      modulesWithPrefixFilter(sources),
      'отсев секретной строки по форме написан ещё где-то своей копией — порог длины ' +
        'разъедется молча, и одна копия будет отсекать чужой класс строк. ' +
        'Канон — lib/secrets/secret-key.ts',
    ).toEqual([CANON_SECRET_KEY]);
  });

  it('в vault-коде нет словаря ключей на объекте', () => {
    expect(
      modulesWithObjectKeyDict(sources),
      'словарь ключей собран на обычном объекте: имя ключа задаёт владелец комнаты, и ' +
        'законное env-имя может совпадать с именем СВОЙСТВА Object.prototype ' +
        '(constructor, toString, __proto__). Промах такого ключа проходит как «есть» ' +
        '(тихий 200 вместо громкого 404 — G331), а значение под именем __proto__ теряется ' +
        'целиком. Словарь ключей — Map (канон — lib/secrets/secret-key.ts).',
    ).toEqual([]);
  });

  it('исключения объявлены с причиной', () => {
    for (const [file, reason] of Object.entries(ALLOWED_SHA256_HEX)) {
      expect(reason.length, `исключение ${file} объявлено без причины`).toBeGreaterThan(20);
    }
  });
});

/**
 * Гейт правил о секретной строке не должен быть слепым (промт КАРМАНА #1421).
 *
 * Гейт, который ничего не находит, неотличим от гейта, который проверяет и не
 * находит. Поэтому ниже — синтетические копии правил: каждая обязана быть ВИДНА
 * гейту, а правило, которое гейт ловить не должен, — обязано остаться незамеченным.
 */
describe('гейт правил о секретной строке видит копию правила', () => {
  /** Копия хэша секрета — как была в `lib/secrets/token.ts` и `bootstrap-code.ts`. */
  const hashCopy = {
    file: 'lib/secrets/копия-правила.ts',
    source: [
      "import { createHash } from 'node:crypto';",
      'export function hashCopy(value: string): string {',
      "  return createHash('sha256').update(value, 'utf8').digest('hex');",
      '}',
    ].join('\n'),
  };

  /** Копия отсева по форме — как была в `lib/secrets/bootstrap-code.ts`. */
  const filterCopy = {
    file: 'lib/secrets/копия-отсева.ts',
    source: [
      'export function looksLikeCopy(value: string, prefix: string): boolean {',
      '  return value.startsWith(prefix) && value.length > prefix.length + 20;',
      '}',
    ].join('\n'),
  };

  /** Словарь ключей на объекте — как был в `lib/services/secrets/token.ts`. */
  const dictCopy = {
    file: 'lib/services/secrets/копия-словаря.ts',
    source: [
      'export function copy(): Record<string, string> {',
      '  const secrets: Record<string, string> = {};',
      '  return secrets;',
      '}',
    ].join('\n'),
  };

  it('копия хэша видна гейту', () => {
    expect(modulesHashingToHex([hashCopy])).toEqual([hashCopy.file]);
  });

  it('копия отсева по форме видна гейту', () => {
    expect(modulesWithPrefixFilter([filterCopy])).toEqual([filterCopy.file]);
  });

  it('словарь ключей на объекте виден гейту', () => {
    expect(modulesWithObjectKeyDict([dictCopy])).toEqual([dictCopy.file]);
  });

  it('сверка ХЭШЕЙ (пароль) — другое правило, гейт её не ловит', () => {
    // Негативный контроль на широту: в проекте есть сверка хэшей пароля
    // (`lib/auth/password.ts`) — там sha256 сводится к БУФЕРУ, а не к строке hex.
    // Если правило начнёт ловить и её, оно станет шумным, и его выключат.
    const passwordCompare = {
      file: 'lib/auth/password.ts',
      source: [
        'function safeEqualStrings(left: string, right: string): boolean {',
        "  const a = crypto.createHash('sha256').update(left).digest();",
        "  const b = crypto.createHash('sha256').update(right).digest();",
        '  return crypto.timingSafeEqual(a, b);',
        '}',
      ].join('\n'),
    };
    expect(modulesHashingToHex([passwordCompare])).toEqual([]);
  });

  it('«непустое значение» — другое правило, гейт его не ловит', () => {
    // Негативный контроль на широту второго следа: `startsWith` без проверки
    // длины «хвоста» — это разбор, а не отсев по форме.
    const notAFilter = {
      file: 'lib/api/bearer.ts',
      source: [
        'export function bearerValue(authHeader: string | null): string | null {',
        "  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;",
        '  const value = authHeader.slice(7);',
        '  return value.length > 0 ? value : null;',
        '}',
      ].join('\n'),
    };
    expect(modulesWithPrefixFilter([notAFilter])).toEqual([]);
  });

  it('исключение по хэшу (легаси recovery-код) не считается нарушением', () => {
    const legacy = {
      file: 'lib/auth/totp.ts',
      source: [
        'export function hashRecoveryCode(code: string, salt: string | null): string {',
        '  if (!salt) {',
        "    return createHash('sha256').update(code, 'utf8').digest('hex');",
        '  }',
        "  return pbkdf2Sync(code, salt, 600000, 32, 'sha256').toString('hex');",
        '}',
      ].join('\n'),
    };
    const found = modulesHashingToHex([legacy]).filter((file) => !(file in ALLOWED_SHA256_HEX));
    expect(found).toEqual([]);
  });
});

/**
 * Гейт пути ЗАПИСИ секретов (промт КАРМАНА #1431).
 *
 * Чтение починили в нитке #1421: словарь выдачи — `Map`. Запись осталась на
 * обычном объекте: `z.record` в Zod v4 копирует ключи ПРИСВАИВАНИЕМ, и
 * `__proto__` уходил в сеттер прототипа — ключ ТЕРЯЛСЯ МОЛЧА: владелец просил
 * два секрета, записался один, а ответ сообщал `written: 1`.
 *
 * Гейт следит за СЛЕДОМ, а не за именем:
 *
 *  - тело записи собирает словарь КАНОНОМ (`secretKeyMapFromRecord`), а не
 *    `z.record` — Zod теряет имя-ключ из `Object.prototype`;
 *  - сигнатура `pushByToken` принимает `SecretKeyMap`, а не `Record<string, …>`.
 *
 * И негативный контроль: синтетическая копия прежнего кода обязана быть ВИДНА
 * гейту — гейт, который ничего не находит, неотличим от гейта, который
 * проверяет и не находит.
 */

/** Прежняя форма тела записи: `secrets: z.record(…)`. */
const OLD_WRITE_BODY = /secrets\s*:\s*z\s*\.\s*record\s*\(/;

/** Прежняя форма словаря записи: обычный объект вместо `Map`. */
const OLD_WRITE_PARAM = /secrets\s*:\s*Record<\s*string\s*,\s*string\s*>/;

/**
 * Текст объявления `pushByToken` — путь записи секретов.
 *
 * Отдельный срез нужен потому, что в том же модуле лежит ФОРМА ОТВЕТА выдачи
 * (`{ ok: true; secrets: Record<string, string> }`) — она законна: объект там
 * граница ответа, а не словарь записи. Срез по объявлению отличает одно от
 * другого, не заводя исключений на весь файл.
 */
function pushDeclaration(source: string): string {
  const at = source.indexOf('export async function pushByToken');
  if (at < 0) return '';
  const end = source.indexOf('): Promise<PushResult>', at);
  return end < 0 ? '' : source.slice(at, end);
}

describe('путь записи секретов: словарь ключей — Map (промт КАРМАНА #1431)', () => {
  const sources = projectSources();

  it('тело записи собирает словарь каноном, а не z.record', () => {
    const mod = sources.find((m) => m.file === 'lib/validation/secret.ts');
    expect(mod, 'lib/validation/secret.ts не найден').toBeDefined();
    const source = withoutComments(mod!.source);
    expect(
      source.includes('secretKeyMapFromRecord('),
      'тело записи не собирает словарь каноном lib/secrets/secret-key.ts — Zod копирует ' +
        'ключи ПРИСВАИВАНИЕМ, и имя ключа из Object.prototype (__proto__) теряется МОЛЧА: ' +
        'владелец просил два секрета, записался один, а ответ сообщал written: 1',
    ).toBe(true);
    expect(
      OLD_WRITE_BODY.test(source),
      'тело записи снова на z.record: имя ключа __proto__ потеряется по дороге',
    ).toBe(false);
  });

  it('служба записи принимает словарь ключей как Map', () => {
    const mod = sources.find((m) => m.file === 'lib/services/secrets/token.ts');
    expect(mod, 'lib/services/secrets/token.ts не найден').toBeDefined();
    const declaration = pushDeclaration(withoutComments(mod!.source));
    expect(declaration, 'объявление pushByToken не найдено').not.toBe('');
    expect(
      declaration.includes('SecretKeyMap'),
      'словарь ключей записи объявлен не как Map — имя ключа снова может стать свойством ' +
        'объекта, и ключ из Object.prototype потеряется по дороге',
    ).toBe(true);
    expect(
      OLD_WRITE_PARAM.test(declaration),
      'в сигнатуре записи снова обычный объект вместо Map',
    ).toBe(false);
  });
});

describe('гейт пути записи видит прежнюю форму', () => {
  /** Прежнее тело записи — как было в `lib/validation/secret.ts`. */
  const oldBody = {
    file: 'lib/validation/secret.ts',
    source: [
      "import { z } from 'zod';",
      'export const secretPushSchema = z.object({',
      '  secrets: z',
      '    .record(secretKeyName, secretValue)',
      "    .refine((m) => Object.keys(m).length >= 1, 'Пустой набор секретов'),",
      '});',
    ].join('\n'),
  };

  /** Прежняя сигнатура записи — как было в `lib/services/secrets/token.ts`. */
  const oldService = {
    file: 'lib/services/secrets/token.ts',
    source: [
      'export async function pushByToken(',
      '  rawToken: string,',
      '  ip: string | null,',
      '  secrets: Record<string, string>,',
      '): Promise<PushResult> {',
    ].join('\n'),
  };

  it('прежнее тело записи (z.record) — гейт его видит', () => {
    expect(OLD_WRITE_BODY.test(withoutComments(oldBody.source))).toBe(true);
  });

  it('прежняя сигнатура записи (Record<string, string>) — гейт её видит', () => {
    expect(OLD_WRITE_PARAM.test(pushDeclaration(withoutComments(oldService.source)))).toBe(true);
  });

  it('форма ОТВЕТА выдачи гейт не ловит (это объект на границе ответа, а не словарь записи)', () => {
    // Негативный контроль на широту: `Record<string, string>` в модуле записи
    // законен там, где объект — форма ответа. Если гейт начнёт ловить и его,
    // он станет шумным, и его выключают.
    //
    // Синтетический модуль содержит ОБА вида: форму ответа (объект) и запись
    // (`Map`). Гейт режет по объявлению `pushByToken` — значит, форма ответа
    // остаётся незамеченной, а не «гейт не нашёл ничего».
    const responseShape = {
      file: 'lib/services/secrets/token.ts',
      source: [
        'export type PullResult =',
        '  | { ok: true; secrets: Record<string, string> }',
        '  | { ok: false; status: 401 | 404; error: string };',
        '',
        'export async function pushByToken(',
        '  rawToken: string,',
        '  ip: string | null,',
        '  secrets: SecretKeyMap,',
        '): Promise<PushResult> {',
      ].join('\n'),
    };
    const declaration = pushDeclaration(withoutComments(responseShape.source));
    expect(declaration, 'объявление pushByToken не найдено').not.toBe('');
    expect(OLD_WRITE_PARAM.test(declaration)).toBe(false);
  });
});

/**
 * Правила, сведённые в одно место в раунде «промт КАРМАНА #0» (08-09.12.2026).
 *
 * ## Что ловит
 *
 * Четыре правила, которые были написаны в проекте копиями:
 *
 * - **регистронезависимое сравнение строк** — восемь строк `lower(…) = lower(…)`
 *   в пяти модулях (`ciEq`, `lib/db/case-insensitive.ts`);
 * - **рост поколения сессии** — четыре копии, из которых три обходили канон
 *   (`nextSessionEpoch`, `lib/services/twofactor.ts`);
 * - **вход в машинный канал промтов** — три роута с одинаковой цепочкой
 *   проверок (`promptChannelGuard`, `lib/prompts/channel.ts`);
 * - **заголовок «ответ не кэшируется»** — семнадцать написаний
 *   (`NO_STORE`, `lib/api/no-store.ts`).
 *
 * ## Почему это структурный гейт
 *
 * Поведением дубли не поймать: пока все копии дают один результат, код
 * «правильный» — ровно тот аргумент, что и у всего этого файла. Поэтому
 * ловится ТЕКСТ правила в исходниках — сравнением с каноном.
 *
 * ## Почему отдельно, а не в списке `RULES` выше
 *
 * Список `RULES` ловит копию ОБЪЯВЛЕНИЯ (`const`/`function` с тем же именем).
 * Копия правила, написанная строкой, объявлением не является — и такой гейт
 * её пропустил бы: так выглядели все четыре находки этого раунда, кроме
 * `NO_STORE`, где были и объявления, и инлайны.
 */
describe('правила раунда #0 написаны в проекте один раз', () => {
  const sources = projectSources();

  /** Файлы, где встречается текст правила (без комментариев). */
  function filesWithText(text: string): string[] {
    return sources
      .filter((mod) => withoutComments(mod.source).includes(text))
      .map((mod) => mod.file);
  }

  /** Текст, который должен встретиться РОВНО в одном файле — в каноне. */
  const ONCE: { text: string; what: string; expected: string }[] = [
    {
      text: 'lower(${',
      what: 'регистронезависимое сравнение строк',
      expected: 'lib/db/case-insensitive.ts',
    },
    {
      text: "'Cache-Control': 'no-store'",
      what: 'заголовок «ответ не кэшируется»',
      expected: 'lib/api/no-store.ts',
    },
    {
      text: "machineChannelGuard(req.headers.get('authorization'), 'prompts')",
      what: 'вход в машинный канал промтов',
      expected: 'lib/prompts/channel.ts',
    },
  ];

  /** Текст, который не должен встретиться НИГДЕ: копии правила убраны. */
  const NOWHERE: { text: string; what: string }[] = [
    {
      text: 'sessionEpoch: sql`',
      what: 'инлайн-рост поколения сессии (правило живёт в `nextSessionEpoch`)',
    },
  ];

  for (const rule of ONCE) {
    it(`${rule.what} — одно место`, () => {
      expect(
        filesWithText(rule.text),
        `${rule.what} написан в нескольких местах — правило должно жить в ${rule.expected}`,
      ).toEqual([rule.expected]);
    });
  }

  for (const rule of NOWHERE) {
    it(`${rule.what} — копий не осталось`, () => {
      expect(
        filesWithText(rule.text),
        `${rule.what}: копия правила вернулась в код`,
      ).toEqual([]);
    });
  }

  it('негативный контроль: гейт видит копию правила', () => {
    const copy = [
      { file: 'lib/dupe.ts', source: 'const q = sql`lower(${col}) = lower(${val})`;' },
    ];
    const hits = copy
      .filter((mod) => withoutComments(mod.source).includes('lower(${'))
      .map((mod) => mod.file);
    expect(hits, 'гейт потерял копию правила — он перестал бы быть гейтом').toEqual(['lib/dupe.ts']);
  });
});
