import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/**
 * Гейт: `.mjs`, которые импортируют тесты, не несут shebang (промт КАРМАНА #381).
 *
 * ## Что это ловит
 *
 * Класс отказа **молчаливый и машинно-зависимый**. На виндовой рабочей копии
 * (`core.autocrlf=true`) `.mjs` приходит с CRLF. vite-node срезает hashbang
 * регуляркой, которая `\r` не терпит, — и `#!...` остаётся в теле модуля: V8
 * падает с «SyntaxError: Invalid or unexpected token», а тест-файл не выполняет
 * НИ ОДНОГО кейса (в выводе — «0 test»).
 *
 * Почему это не видели: CI гоняет гейты на Linux, где checkout даёт LF и всё
 * зелёное. Красным был только гейт на машине владельца — ровно тот случай, когда
 * «проверка живёт только в CI» и потому ничего не проверяет (постулат 1
 * `AGENTS.md`).
 *
 * Живой случай (30.11, PR #380): `scripts/vault-passport-step.mjs` с shebang'ом
 * ронял `npm run test` на Windows, пока в CI тот же файл был зелёным.
 *
 * ## Почему правило узкое
 *
 * Запрещается shebang **у модулей, которые импортирует vitest** — там отказ
 * реально ломает гейт. Shebang в `.mjs`, который никто не импортирует, гейту не
 * мешает (его читает `node`, а `node` hashbang понимает и с CRLF).
 *
 * ## Почему shebang здесь не нужен
 *
 * Все `.mjs` репозитория запускаются как `node <файл>` (см. ИСПОЛЬЗОВАНИЕ в самих
 * файлах и вызовы в воркфлоу). Потребителю, которому шаг нужен как исполняемый
 * файл, shebang ставится в ЕГО копии.
 */
const ROOT = join(__dirname, '..', '..');

/** Каталоги, где лежат тесты (vitest ищет по всему репозиторию). */
const SOURCE_DIRS = ['app', 'components', 'lib', 'scripts'];

/** Импорт `.mjs` из теста: `from './x.mjs'` и `import('./x.mjs')`. */
const MJS_IMPORT = /(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+\.mjs)['"]/g;

function collectFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full, out);
    else out.push(full);
  }
  return out;
}

const testFiles = SOURCE_DIRS.flatMap((dir) =>
  collectFiles(join(ROOT, dir)).filter((f) => /\.test\.tsx?$/.test(f)),
);

/** `.mjs`, которые импортируют тесты: абсолютный путь → путь от корня репозитория. */
const importedMjs = new Map<string, string>();
for (const file of testFiles) {
  const src = readFileSync(file, 'utf8');
  for (const match of src.matchAll(MJS_IMPORT)) {
    const target = resolve(dirname(file), match[1]!);
    if (!existsSync(target)) continue;
    importedMjs.set(target, target.slice(ROOT.length + 1).replace(/\\/g, '/'));
  }
}

describe('shebang у .mjs, которые импортируют тесты (промт КАРМАНА #381)', () => {
  it('гейт проверяет не пустоту: .mjs, импортируемые тестами, есть', () => {
    expect(
      importedMjs.size,
      'Ни одного .mjs не импортируется из тестов — гейт ничего не проверяет. Если тесты ' +
        'перестали импортировать .mjs, гейт надо переписать под новое правило, а не оставить.',
    ).toBeGreaterThan(0);
  });

  it('у импортируемых .mjs нет shebang', () => {
    const offenders: string[] = [];
    for (const [absolute, relative] of importedMjs) {
      const firstLine = readFileSync(absolute, 'utf8').split('\n')[0]!.trimStart();
      if (firstLine.startsWith('#!')) offenders.push(relative);
    }
    expect(
      offenders,
      'У .mjs, который импортирует тест, есть shebang. На виндовой рабочей копии файл ' +
        'приходит с CRLF, vite-node не срезает hashbang — модуль не импортируется, и гейт ' +
        'падает с «SyntaxError: Invalid or unexpected token», не выполнив ни одного кейса. ' +
        'Шаг запускается как `node <файл>`, shebang не нужен.',
    ).toEqual([]);
  });
});
