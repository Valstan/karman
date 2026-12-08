import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * Гейт «владение строкой выражено каноном» — вне древа семьи (промт КАРМАНА #1478).
 *
 * ## Что ловит
 *
 * Правило «моя ли это строка» в проекте объявлено ОДИН раз — `ownership(user,
 * T.userId)` (`lib/auth/rbac.ts`); решение владельца 2026-09-03: без исключений, в
 * том числе для суперпользователя. В модулях сервисов то же правило было написано
 * РУКАМИ — `eq(T.userId, user.id)`:
 *
 * | модуль | вручную | каноном |
 * |---|---|---|
 * | `lib/services/prompts.ts` | 12 | 7 (в том же файле!) |
 * | `lib/services/profile.ts` | 1 | 0 |
 * | `lib/services/accounts.ts` | 1 | 15 (в том же файле!) |
 *
 * Копия разъезжается молча: правка канона (например, решение владельца про
 * исключение для суперпользователя) не тронет ни одну из них. И это не «вкус»:
 * в `prompts.ts` и `accounts.ts` **оба способа стоят в одном файле** — то есть
 * внутри модуля правило выражено двумя способами сразу.
 *
 * ## Почему гейт СТРУКТУРНЫЙ, а не поведенческий
 *
 * Поведением копию не поймать: пока ручное `eq(T.userId, user.id)` и канон
 * `ownership(...)` дают один и тот же ответ, код «правильный» — гейт на поведении
 * был бы зелёным на старом коде (то есть перестал бы быть гейтом). Проверять
 * пришлось ФОРМУ: владение выражено каноном, а не написано руками.
 *
 * ## Границы гейта (честно)
 *
 * - Гейт ловит форму `eq(<таблица>.userId, user.id)` — ту, что писали руками.
 *   Другие формы (переменная не `user`, `owner.id`, параметр `userId`) он не ловит:
 *   в круге (`lib/services/circle.ts`) вопрос ДРУГОЙ («открыл ли мне этот человек
 *   доступ»), и это прямо написано в шапке модуля — там исключение объявлено
 *   с причиной, и гейт на него не ругается.
 * - Тестовые файлы (`*.test.ts`) из области гейта исключены: это данные, а не
 *   правило (в них лежат образцы для негативных контролей).
 */
const ROOT = join(__dirname, '..', '..');

/** Область скана — весь проект: `lib/`, `app/` и `components/`. */
const GATE_SCOPE_DIRS = ['lib', 'app', 'components'] as const;

/**
 * Ручное владение строкой — мимо канона.
 *
 * След именно такой: `eq(<таблица>.userId, user.id)`. Имя колонки — любая
 * идентификатор, но `user.id` — именно сессионный пользователь: у сессии он
 * один, и вопрос «моя ли это строка» именно про него.
 */
const MANUAL_OWNERSHIP = /eq\(\s*[A-Za-z_][A-Za-z0-9_]*\.userId\s*,\s*user\.id\s*\)/g;

/**
 * Модули, где владение выражено каноном. В каждом гейт ждёт НЕ только «ручного
 * владения нет», но и «канон тут реально применяется» — иначе гейт прошёл бы
 * на файле, из которого условие владения выкинули.
 */
const CANON_MODULES = [
  'lib/services/prompts.ts',
  'lib/services/profile.ts',
  'lib/services/accounts.ts',
] as const;

/**
 * Модули, где ручное владение — ЗАКОННО, с причиной.
 *
 * Исключение без причины — тихая дыра: правило «исключения не пустеют молча» в
 * проекте уже есть (`lib/validation/update-schema.test.ts`,
 * `lib/family/person-fields.test.ts`), и здесь оно то же самое.
 */
const ALLOWED_MANUAL: Record<string, string> = {
  'lib/services/circle.ts':
    'другой вопрос: «открыл ли мне этот человек доступ» — пара согласий в круге, ' +
    'а не владение строкой; написано в шапке модуля',
};

/** Исходник без комментариев: объяснение в комментарии — не код. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
}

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
      out.push({
        file: relative(ROOT, full).split(sep).join('/'),
        source: readFileSync(full, 'utf8'),
      });
    }
  };
  walk(dir);
  return out;
}

/** Ручные владения в исходнике — сколько и где. */
function manualOwnershipSites(source: string): string[] {
  return [...withoutComments(source).matchAll(MANUAL_OWNERSHIP)].map((m) => m[0]);
}

describe('владение строкой выражено каноном ownership()', () => {
  const sources = GATE_SCOPE_DIRS.flatMap((dir) => sourcesIn(join(ROOT, dir)));
  const byFile = new Map(sources.map((mod) => [mod.file, mod.source]));

  it('область гейта — весь проект', () => {
    const dirs = new Set(sources.map((mod) => mod.file.split('/')[0]));
    expect([...dirs].sort()).toEqual(['app', 'components', 'lib']);
  });

  it('ручного владения в модулях нет — кроме объявленных исключений', () => {
    const offenders: string[] = [];
    for (const mod of sources) {
      const sites = manualOwnershipSites(mod.source);
      if (sites.length === 0) continue;
      if (mod.file in ALLOWED_MANUAL) continue;
      offenders.push(
        `${mod.file}: владение строкой написано руками (${sites.length}× ` +
          `${sites[0]}) — вырази его каноном ownership(user, <таблица>.userId) ` +
          '(`lib/auth/rbac.ts`)',
      );
    }
    expect(
      offenders,
      'Владение строкой написано руками. Правило объявлено один раз — каноном ' +
        '`ownership()`; копия разъезжается молча, и правка канона её не тронет.',
    ).toEqual([]);
  });

  it('исключения объявлены с причиной (правило не пустеет молча)', () => {
    for (const [file, reason] of Object.entries(ALLOWED_MANUAL)) {
      expect(reason.length, `у исключения ${file} нет причины`).toBeGreaterThan(20);
    }
  });

  it('исключения не протухли: в них правда есть такой след', () => {
    for (const file of Object.keys(ALLOWED_MANUAL)) {
      const source = byFile.get(file);
      expect(source, `разрешённого файла ${file} нет в области гейта`).toBeDefined();
      expect(
        manualOwnershipSites(source!).length,
        `файл ${file} разрешён, но такого следа в нём нет — исключение протухло, ` +
          'убери его из ALLOWED_MANUAL',
      ).toBeGreaterThan(0);
    }
  });

  it('в каждом переведённом модуле канон реально применяется (гейт не проверяет вхолостую)', () => {
    for (const file of CANON_MODULES) {
      const source = byFile.get(file);
      expect(source, `модуля ${file} нет в области гейта`).toBeDefined();
      expect(
        source!.includes('ownership(user,'),
        `в ${file} канон не применяется: гейт прошёл бы на файле, из которого ` +
          'выкинули условие владения',
      ).toBe(true);
    }
  });

  it('канон — это ровно eq(column, user.id), без исключений (обещание «поведение не изменилось»)', () => {
    const rbac = readFileSync(join(ROOT, 'lib', 'auth', 'rbac.ts'), 'utf8');
    const clean = withoutComments(rbac);
    // Тело канона — не весь файл: в файле есть тип `SessionUser` с полем
    // `isSuperuser`, и это НЕ развилка в правиле владения.
    const start = clean.indexOf('export function ownership(');
    expect(start, 'в `lib/auth/rbac.ts` нет функции `ownership`').toBeGreaterThan(-1);
    const body = clean.slice(start, clean.indexOf('\n}', start));
    expect(
      body.includes('return eq(column, user.id);'),
      'канон владения перестал быть ровно `eq(column, user.id)` — замена копий на ' +
        'канон тогда меняет поведение, и это решение владельца, а не рефакторинг',
    ).toBe(true);
    expect(
      body.includes('isSuperuser'),
      'в каноне появилась развилка по суперпользователю: решение владельца ' +
        '(2026-09-03) — без исключений',
    ).toBe(false);
  });

  it('детектор видит старую форму (негативный контроль)', () => {
    const copy = [
      'const rows = await db.select().from(prompt)',
      '  .where(and(eq(prompt.id, id), eq(prompt.userId, user.id)));',
    ].join('\n');
    expect(manualOwnershipSites(copy).length, 'детектор не видит ручное владение').toBe(1);
  });

  it('детектор не ловит законные формы (негативный контроль на широту)', () => {
    // Владелец РАЗДЕЛА, а не сессии: другой вопрос, другой переменной.
    expect(manualOwnershipSites('eq(prompt.userId, owner.id)')).toEqual([]);
    // Параметр функции, а не сессионный пользователь.
    expect(manualOwnershipSites('eq(accountsDailyBonus.userId, userId)')).toEqual([]);
    // Канон — не ручной владение.
    expect(manualOwnershipSites('ownership(user, prompt.userId)')).toEqual([]);
    // Запись значения, а не предикат.
    expect(manualOwnershipSites('values({ userId: user.id })')).toEqual([]);
  });
});
