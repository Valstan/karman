import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Гейт «область гейта — то, что в git» (промт КАРМАНА #903, приём брошенных PR).
 *
 * ## Что ловит
 *
 * Гейт ходит по **файловой системе**, а не по индексу git. Значит, он подхватывает
 * всё, что лежит рядом с репозиторием, — а рядом лежат каталоги из `.gitignore`:
 * черновики агента (`tmp/`, `.agents/`), кэши инструментов, рантайм-данные.
 *
 * Что из этого выходит — на своей шкуре, 03.12:
 *
 * - `npm run lint` краснел на `tmp/stress-family.mjs` — чужой черновик из
 *   gitignored-каталога; к проекту отношения не имеет;
 * - `npm run test` падал на `tmp/zod-semantics.test.ts` — «No test suite found»:
 *   файл-черновик подхвачен прогоном и валит его **без единого кейса**;
 * - `npm run typecheck` компилировал `tmp/*.test.ts` — то есть черновик с опечаткой
 *   в типах роняет и типизацию.
 *
 * Гейт, который краснеет на чужом черновике, **врёт о состоянии кода**: его красный
 * цвет ничего не значит, и агент начинает «чинить» то, что не сломано.
 *
 * ## Правило
 *
 * 1. **Покрытие.** Каждый каталог-паттерн из `.gitignore` (с `/` на конце) обязан быть
 *    исключён из всех трёх гейтов: `tsconfig.json` (exclude), `eslint.config.mjs`
 *    (globalIgnores), `vitest.config.ts` (exclude). Новое правило в `.gitignore` без
 *    правки гейтов — красный гейт, а не «потом поправлю».
 * 2. **Безопасность.** Исключать можно только то, чего в git нет: под исключённым
 *    каталогом не должно быть ни одного отслеживаемого файла — иначе исключение
 *    спрячет настоящий код от проверки.
 */

const ROOT = join(__dirname, '..', '..');

/**
 * Каталоги вне git, которых НЕТ в `.gitignore`, но которые тоже не должны попадать
 * в область гейтов.
 *
 * `.git/` — рабочий каталог САМОГО git: там лежат черновики агента (тела
 * коммитов и PR), и git не отслеживает его никогда. **Vitest по умолчанию туда НЕ
 * ходит** (в его умолчаниях есть правило на каталог `.git`), но проект задаёт
 * `exclude` в
 * `vitest.config.ts` ЦЕЛИКОМ — и умолчания стираются. Тогда черновик `*.test.ts`
 * в `.git/` подхватывается прогоном и валит его «No test suite found» — без
 * единого кейса: наша шкура 08.12 (единственный красный в прогоне, а в изоляции
 * файл проходит).
 *
 * TypeScript и ESLint в `.git/` сегодня НЕ заглядывают — проверено пробами 08.12
 * (`tsc --noEmit` и `eslint .` на файле с заведомой ошибкой — exit 0). Но список
 * исключений у них общий с vitest'овским, и правило проекта как раз «один список
 * во всех трёх гейтах»: остальные каталоги вне git (`.agents/`, `.codex/`,
 * `.gemini/`, `.idea/`, `.vscode/`, `.cursor-server/`) тоже перечислены во всех
 * трёх, хотя инструменты их и так пропускают. Значит и `.git` должен быть
 * **написан**, а не зависеть от того, что инструмент сегодня молча проходит мимо:
 * смена умолчаний инструмента не должна молча начать ломать прогоны.
 */
const OUTSIDE_GIT_DIRS = ['.git'];

/** Каталоги из `.gitignore`: паттерны с `/` на конце — это каталоги. */
function gitignoredDirs(): string[] {
  const raw = readFileSync(join(ROOT, '.gitignore'), 'utf8');
  const dirs: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const pattern = line.trim();
    if (!pattern || pattern.startsWith('#') || !pattern.endsWith('/')) continue;
    // `**/node_modules/` — тот же каталог, что и `node_modules/`; а `frontend/dist/`
    // остаётся путём (последний сегмент `dist` — другой каталог, не этот).
    const dir = pattern.replace(/\/+$/, '').replace(/^\*\*\//, '');
    if (dir && !dirs.includes(dir)) dirs.push(dir);
  }
  return dirs.sort();
}

/** `foo/**` и `foo` → `foo`. */
function normalize(dir: string): string {
  return dir.replace(/\/\*\*$/, '').replace(/\/+$/, '');
}

/** Все строковые литералы вида `каталог/**` из исходника конфига. */
function globDirs(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(/'([^']+)\/\*\*'/g)) {
    const dir = normalize(match[1] ?? '');
    if (dir && !found.includes(dir)) found.push(dir);
  }
  return found;
}

/** Каталоги из `required`, которых нет в списке исключений. */
function missingDirs(excluded: string[], required: string[]): string[] {
  const norm = excluded.map(normalize);
  return required.filter((dir) => !norm.includes(dir));
}

describe('область гейта — то, что в git', () => {
  const gitignored = gitignoredDirs();

  it('каталоги из .gitignore найдены', () => {
    // Если список пуст, гейт молча проверяет пустоту — а это «зелёный» гейт,
    // который ничего не держит.
    expect(gitignored.length).toBeGreaterThan(5);
    expect(gitignored).toContain('tmp');
    expect(gitignored).toContain('.agents');
  });

  it('tsconfig.json исключает все каталоги из .gitignore', () => {
    const tsconfig = JSON.parse(readFileSync(join(ROOT, 'tsconfig.json'), 'utf8')) as {
      exclude?: string[];
    };
    const excluded = (tsconfig.exclude ?? []).map(normalize);
    const missing = gitignored.filter((dir) => !excluded.includes(dir));
    expect(missing, `tsconfig.json не исключает: ${missing.join(', ')}`).toEqual([]);
  });

  it('eslint.config.mjs исключает все каталоги из .gitignore', () => {
    const source = readFileSync(join(ROOT, 'eslint.config.mjs'), 'utf8');
    const excluded = globDirs(source);
    const missing = gitignored.filter((dir) => !excluded.includes(dir));
    expect(missing, `eslint.config.mjs не исключает: ${missing.join(', ')}`).toEqual([]);
  });

  it('vitest.config.ts исключает все каталоги из .gitignore', () => {
    const source = readFileSync(join(ROOT, 'vitest.config.ts'), 'utf8');
    const excluded = globDirs(source);
    const missing = gitignored.filter((dir) => !excluded.includes(dir));
    expect(missing, `vitest.config.ts не исключает: ${missing.join(', ')}`).toEqual([]);
  });

  it('рабочий каталог инструмента (.git) исключён из всех трёх гейтов', () => {
    const tsconfig = JSON.parse(readFileSync(join(ROOT, 'tsconfig.json'), 'utf8')) as {
      exclude?: string[];
    };
    const eslintSource = readFileSync(join(ROOT, 'eslint.config.mjs'), 'utf8');
    const vitestSource = readFileSync(join(ROOT, 'vitest.config.ts'), 'utf8');

    const missingVitest = missingDirs(globDirs(vitestSource), OUTSIDE_GIT_DIRS);
    expect(
      missingVitest,
      'vitest.config.ts не исключает .git — черновик `*.test.ts` в .git/ станет ' +
        'фантомным тестом и уронит прогон («No test suite found»). Причина находки ' +
        '08.12: проект задаёт exclude целиком и стирает умолчания vitest, а в них — ' +
        'правило на каталог `.git`. Черновики агента лежат именно в .git/.',
    ).toEqual([]);

    const missingTs = missingDirs(tsconfig.exclude ?? [], OUTSIDE_GIT_DIRS);
    expect(
      missingTs,
      'tsconfig.json не исключает .git — черновик агента в .git/ попадёт в типизацию',
    ).toEqual([]);

    const missingEslint = missingDirs(globDirs(eslintSource), OUTSIDE_GIT_DIRS);
    expect(
      missingEslint,
      'eslint.config.mjs не исключает .git — черновик агента в .git/ попадёт в линт',
    ).toEqual([]);
  });

  it('детектор ловит потерянное исключение (негативный контроль)', () => {
    expect(missingDirs(['node_modules', 'tmp'], OUTSIDE_GIT_DIRS)).toEqual(['.git']);
  });

  it('под исключённым каталогом нет ни одного файла в git', () => {
    const tsconfig = JSON.parse(readFileSync(join(ROOT, 'tsconfig.json'), 'utf8')) as {
      exclude?: string[];
    };
    const dirs = new Set<string>([
      ...(tsconfig.exclude ?? []).map(normalize),
      ...globDirs(readFileSync(join(ROOT, 'eslint.config.mjs'), 'utf8')),
      ...globDirs(readFileSync(join(ROOT, 'vitest.config.ts'), 'utf8')),
    ]);

    const tracked = execFileSync('git', ['ls-files', '-z'], {
      cwd: ROOT,
      encoding: 'utf8',
    })
      .split('\0')
      .filter(Boolean);

    // Каталог исключён → ни одного отслеживаемого файла под ним быть не должно.
    const hidden: string[] = [];
    for (const dir of dirs) {
      const prefix = `${dir}/`;
      for (const file of tracked) {
        if (file.startsWith(prefix)) hidden.push(file);
      }
    }
    expect(hidden, `исключение прячет код от гейта: ${hidden.join(', ')}`).toEqual([]);
  });
});
