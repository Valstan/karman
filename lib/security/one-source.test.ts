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
];

/** Все исходники `lib/` — без тестов и без артефактов сборки. */
function libSources(): { file: string; source: string }[] {
  const dir = join(ROOT, 'lib');
  const out: { file: string; source: string }[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current)) {
      if (entry === 'node_modules' || entry === '.next') continue;
      const full = join(current, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.endsWith('.ts') || entry.endsWith('.test.ts')) continue;
      out.push({ file: relative(ROOT, full).split(sep).join('/'), source: readFileSync(full, 'utf8') });
    }
  };
  walk(dir);
  return out;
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
      expect(found, `${rule.name} объявлено в нескольких местах`).toEqual([rule.expected]);
    });
  }

  it('правило не «уехало» из ожидаемого модуля', () => {
    for (const rule of RULES) {
      const found = declarationsOf(sources, rule.name);
      expect(found.length, `${rule.name}: объявлений ${found.length}`).toBe(1);
    }
  });
});
