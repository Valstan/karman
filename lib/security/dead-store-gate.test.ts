import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Гейт класса «мёртвое присваивание» — значение считается и не читается
 * (промт КАРМАНА #1123).
 *
 * ## Что ловит
 *
 * Мёртвый инициализатор читается как ЗАПИСАННОЕ ПРАВИЛО, а правило живёт в
 * другой строке. Найденное в проекте этим PR:
 *
 * - `lib/family/layout.ts` — формула центрирования детей в дереве семьи была
 *   написана в мёртвой строке, а работало правило ниже;
 * - `lib/services/secrets.ts` — `let accepted = false` читалось как «при сбое
 *   записи отвечаем 409», хотя при сбое пробрасывается ошибка;
 * - `lib/minimax/claim.ts` — состояние «ответа нет» было записано дважды.
 *
 * ## Почему это ДВА гейта, а не один
 *
 * 1. **Правило ESLint `no-useless-assignment`** в `eslint.config.mjs` — сам
 *    ловец класса. Он в git, и `npm run lint` гоняет CI (job `gates`), то есть
 *    класс ловится всегда, а не «когда агент посмотрит» (постulat #125,
 *    D-096). Часть 1 этого гейта проверяет, что правило ВКЛЮЧЕНО.
 *
 * 2. **Этот файл** — гейт на сам гейт. Правило живёт в конфиге, а конфиг — не
 *    код: его можно снять одной строкой, и класс вернётся молча, никто не
 *    заметит, потому что «всё зелёное». Поэтому здесь правило проверяется
 *    ЖИВОЙ ПРОБОЙ: ESLint гоняется на заведомо мёртвом фикстуре, и гейт
 *    требует, чтобы ошибка была. Проба ломается, если правило выключили, —
 *    и это единственный способ узнать про выключение, не читая git.
 *
 * ## Честно о границе пробы
 *
 * Фикстура лежит в `tmp/` — каталог из `.gitignore`, поэтому ни один гейт
 * проекта (`lint`, `typecheck`, `test`) его не видит и красным от leftovers он
 * не сделает. `--no-ignore` нужен ровно для этого: иначе ESLint не полезет в
 * игнорируемый каталог.
 */

const ROOT = join(__dirname, '..', '..');
const CONFIG = join(ROOT, 'eslint.config.mjs');
const ESLINT_BIN = join(ROOT, 'node_modules', 'eslint', 'bin', 'eslint.js');
const FIXTURE_DIR = join(ROOT, 'tmp');
const FIXTURE = join(FIXTURE_DIR, 'dead-store-fixture.ts');

/** Фикстура с заведомо мёртвым присваиванием: значение `dead` не читается. */
const FIXTURE_SOURCE = [
  'export function deadStoreFixture(): number {',
  '  let dead = 0;',
  '  dead = 1;',
  '  return dead;',
  '}',
  '',
].join('\n');

describe('класс «мёртвое присваивание» — под гейтом', () => {
  it('правило no-useless-assignment включено в eslint.config.mjs', () => {
    const source = readFileSync(CONFIG, 'utf8');
    // Правило должно быть именно `error`: при `warn` гейт `eslint . --max-warnings 0`
    // всё равно покраснел бы, но при `off` класс вернулся бы молча.
    expect(
      source,
      'правило no-useless-assignment должно быть включено в eslint.config.mjs как error — ' +
        'иначе класс «значение считается и не читается» не ловится ничем',
    ).toMatch(/'no-useless-assignment'\s*:\s*'error'/);
  });

  it('ESLint действительно ловит мёртвое присваивание (живая проба на фикстуре)', () => {
    mkdirSync(FIXTURE_DIR, { recursive: true });
    writeFileSync(FIXTURE, FIXTURE_SOURCE, 'utf8');
    try {
      const run = spawnSync(
        process.execPath,
        [ESLINT_BIN, FIXTURE, '--no-ignore', '--format', 'json'],
        { cwd: ROOT, encoding: 'utf8' },
      );
      // ESLint выходит с кодом 1, когда нашёл ошибку, — это ожидаемый исход,
      // поэтому код выхода не проверяем, а разбираем ВЫВОД.
      const report = JSON.parse(run.stdout || '[]') as {
        messages: { ruleId: string | null; severity: number }[];
      }[];
      const rules = report.flatMap((r) => r.messages.map((m) => m.ruleId));
      expect(
        rules,
        'ESLint не сообщил о мёртвом присваивании на фикстуре — правило выключено ' +
          'или не применилось к файлам проекта',
      ).toContain('no-useless-assignment');
    } finally {
      rmSync(FIXTURE, { force: true });
    }
  });
});
