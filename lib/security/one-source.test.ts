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

/** Все исходники `lib/` — без тестов и без артефактов сборки. */
function libSources(): { file: string; source: string }[] {
  return sourcesIn(join(ROOT, 'lib'));
}

/**
 * Исходники всего проекта: `lib/`, `components/` и `app/`.
 *
 * Нужны там, где копия правила может оказаться в КЛИЕНТСКОМ коде: гейт,
 * смотрящий только на `lib/`, такую копию не видит. Так было с пределом
 * файлов на документ — он был написан и в серверном модуле, и в клиентской
 * панели, а гейт на «правило живёт в одном месте» смотрел только на `lib/`.
 */
function projectSources(): { file: string; source: string }[] {
  return ['lib', 'components', 'app'].flatMap((dir) => sourcesIn(join(ROOT, dir)));
}

/**
 * Исходник без комментариев: объявление правила в комментарии — не
 * объявление, а объяснение, и гейт не должен на нём спотыкаться.
 */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
}

/** Где объявлено правило: объявление константы или функции. */
function declarationsOf(sources: { file: string; source: string }[], name: string): string[] {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const constRe = new RegExp(`(?:export\\s+)?const\\s+${escaped}\\b`, 'g');
  const fnRe = new RegExp(`(?:export\\s+)?(?:async\\s+)?function\\s+${escaped}\\b`, 'g');
  const found: string[] = [];
  for (const mod of sources) {
    const source = withoutComments(mod.source);
    if (constRe.test(source) || fnRe.test(source)) found.push(mod.file);
  }
  return found;
}

describe('правило живёт в одном месте', () => {
  const sources = libSources();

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
 * Денежные правила по платежам — текстом, а не по имени (промт КАРМАНА #917).
 *
 * «Остаток к погашению» и «оплачено» — это числа, которые показываются на
 * главной, в карточке кредита и по банкам. Правило было написано в четырёх
 * местах (три — в `dashboard.ts`, одно — в `credits.ts`), и оно разъезжалось
 * молча: пока все четыре копии дают один результат, код «правильный», а
 * правка одной копии не трогает остальные три.
 */
describe('денежные правила по платежам написаны в проекте один раз', () => {
  const sources = libSources();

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
  const sources = libSources();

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
