import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * Правило «найти bash и прогнать харнесс» живёт в одном месте (промт КАРМАНА #1140).
 *
 * ## Что ловит
 *
 * Правило «как найти bash на этой машине» было написано **трижды, байт в байт**:
 * `lib/security/backup-upload.test.ts`, `lib/security/deploy-ssh-args.test.ts`,
 * `lib/security/prune-own-class.test.ts` — и **сам прогон харнесса** был тоже в трёх
 * копиях. Правка одной копии не трогала остальные, и читающий человек видел в трёх
 * файлах одно и то же, написанное трижды, — как три независимых решения.
 *
 * Теперь общее место — `lib/security/harness.ts` (`findBash` + `runHarness`), а гейт
 * не даёт копии вернуться.
 *
 * ## Почему это структурный гейт
 *
 * Поведением дубль не поймать: пока все копии дают один результат, код «правильный»,
 * и гейт на поведении был бы зелёным. Ловится только сравнением исходников — тем же
 * приёмом, что и остальные гейты проекта (`lib/security/one-source.test.ts`,
 * `lib/reminders/spec-build.test.ts`).
 *
 * ## Почему сканируются И ТЕСТЫ
 *
 * Копии жили именно в тестах-гейтах, а существующий приём (`projectSources` в
 * `lib/reminders/spec-build.test.ts`) тесты **исключает** — потому что там ищут
 * объявления ПРАВИЛ, а не дубли гейтов. Здесь наоборот: копия правила в тесте — это
 * ровно тот дефект, который ловится. Поэтому сканирование идёт по всем исходникам
 * `lib/`, включая тесты, и исключает только сам этот гейт (в нём имя функции есть
 * как проверяемая строка).
 */
const ROOT = join(__dirname, '..', '..');
const SELF = 'lib/security/harness-one-place.test.ts';

/** Все исходники `lib/` — включая тесты (копия правила живёт именно там). */
function libSources(): { file: string; source: string }[] {
  const out: { file: string; source: string }[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === '.next' || entry === 'tmp') continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.endsWith('.ts') && !entry.endsWith('.tsx')) continue;
      const file = relative(ROOT, full).split(sep).join('/');
      if (file === SELF) continue;
      out.push({ file, source: readFileSync(full, 'utf8') });
    }
  };
  walk(join(ROOT, 'lib'));
  return out;
}

/** Объявления функции по исходникам (комментарии не считаются). */
function declarationsOf(sources: { file: string; source: string }[], name: string): string[] {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Без флага `g`: у глобального регулярки `test` помнит lastIndex между
  // вызовами, и второе объявление того же правила могло бы «потеряться».
  const re = new RegExp(`(?:export\\s+)?(?:async\\s+)?function\\s+${escaped}\\b`);
  return sources
    .filter((mod) => {
      const source = mod.source.replace(/\/\*[\S\s]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
      return re.test(source);
    })
    .map((mod) => mod.file);
}

/** Гейты-харнессы — те, что зовут харнесс из `scripts/tests/`. */
function harnessGates(sources: { file: string; source: string }[]): string[] {
  return sources
    .filter((mod) => mod.file.endsWith('.test.ts') && mod.source.includes('scripts/tests/'))
    .map((mod) => mod.file);
}

describe('правило «найти bash и прогнать харнесс» живёт в одном месте', () => {
  const sources = libSources();

  it('findBash объявлена ровно в одном модуле — в общем', () => {
    expect(declarationsOf(sources, 'findBash')).toEqual(['lib/security/harness.ts']);
  });

  it('runHarness объявлена ровно в одном модуле — в общем', () => {
    expect(declarationsOf(sources, 'runHarness')).toEqual(['lib/security/harness.ts']);
  });

  it('гейты-харнессы не зовут execFileSync сами — прогон в общем месте', () => {
    const offenders = harnessGates(sources).filter((file) => {
      const source = sources.find((mod) => mod.file === file)!.source;
      return source.includes('execFileSync');
    });
    expect(
      offenders,
      'прогон харнесса — одно правило на проект: зови runHarness из lib/security/harness.ts',
    ).toEqual([]);
  });

  it('гейты-харнессы берут общее место, а не свою копию', () => {
    const gates = harnessGates(sources);
    expect(gates.length, 'гейты-харнессы должны находиться — иначе проверка ни о чём').toBeGreaterThan(0);
    for (const file of gates) {
      const source = sources.find((mod) => mod.file === file)!.source;
      expect(source, `${file}: прогон харнесса идёт через общее место`).toContain(
        "from './harness'",
      );
    }
  });
});
