import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Гейт синхронизации линзы проекта (`docs/PROJECT_LENS.md`, промт КАРМАНА #194).
 *
 * Линза — живой документ: правило «изменился проект — изменилась карта» записано в
 * `AGENTS.md`, но правило в файле — это обещание, а не проверка. Класс дефекта, который
 * ловит этот гейт, ровно тот, ради которого правило и писалось:
 *
 * 1. **Путь из линзы не существует.** В карте модуль переименован или удалён, а карта
 *    осталась прежней: читатель линзы идёт по несуществующему пути и решает, что модуля
 *    нет.
 * 2. **Модуль появился, а в карте его нет.** Новая подсистема не описана — карта молча
 *    устарела, и это самый частый исход: код меняют чаще, чем документ.
 * 3. **Роль выпала из реестра.** Реестр экспертов заводится один раз и обновляется; если
 *    роль вычеркнули, совет перестаёт быть советом, и это тоже должно быть видно
 *    гейтом, а не заметкой в переписке.
 *
 * Намеренно НЕ проверяем, что описание модуля верное по смыслу, — это читается глазами.
 * Здесь ловится только расхождение формы: путь ↔ код, роль ↔ реестр.
 *
 * Гейт живёт в `npm run test` → job `gates` в CI. Красный гейт означает «правь линзу»,
 * а не «отключи гейт».
 */
const ROOT = join(__dirname, '..', '..');
const LENS_PATH = join(ROOT, 'docs', 'PROJECT_LENS.md');
const REGISTRY_PATH = join(ROOT, 'docs', 'EXPERT_COUNCIL.md');

/** Префиксы, которые считаются путями репозитория. Остальное (команды, имена) — нет. */
const PATH_PREFIXES = [
  'lib/',
  'app/',
  'components/',
  'scripts/',
  'docs/',
  'mailbox/',
  '.claude/',
  '.github/',
];

/**
 * Роли, которые обязаны быть в реестре. Список — здесь, а не в самом реестре: иначе
 * проверка «в реестре есть все роли» проверяла бы саму себя.
 */
const REQUIRED_ROLES = [
  'Координатор',
  'Программист',
  'Разведчик',
  'Критик',
  'Тестер',
  'Эксперт по антропогенезу',
  'Шут',
  'Эксперт по эффективности',
  'Эксперт по нужности',
] as const;

/**
 * Пути, которые лежат в ДРУГИХ репозиториях: их нет в этом дереве, и требовать их
 * существования бессмысленно. Каждый — с записанной причиной, иначе исключение
 * превращается в тихую дыру.
 */
const FOREIGN_PATHS: Record<string, string> = {
  'docs/map': 'каталог в репозитории Мозга: вкладки карты проектов лежат там, КАРМАН читает их оттуда (docs/ecosystem-map.md)',
};

/**
 * Пути репозитория, упомянутые в документе. Извлекаются из обратных кавычек: автор
 * пишет путь в тексте, и гейт проверяет именно его — иначе проверять нечего.
 *
 * Шаблонные пути (`<YYYY-MM-DD>-<слаг>`) и wildcards (`lib/services/*`) пропускаются:
 * это не существующие пути, а способы их назвать.
 */
function pathTokens(markdown: string): string[] {
  const out: string[] = [];
  for (const match of markdown.matchAll(/`([^`\n]+)`/g)) {
    const raw = match[1]!.trim();
    if (!PATH_PREFIXES.some((prefix) => raw.startsWith(prefix))) continue;
    if (/[<>{}*?$|]/.test(raw)) continue;
    const normalized = raw.replace(/\/+$/, '');
    if (normalized) out.push(normalized);
  }
  return [...new Set(out)];
}

/** Каталоги и файлы кода, которые обязаны быть видны в линзе. */
function codeEntries(): string[] {
  const entries: string[] = [];
  const collect = (dir: string, files: boolean): void => {
    for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      if (entry.isDirectory()) entries.push(`${dir}/${entry.name}`);
      else if (files && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
        entries.push(`${dir}/${entry.name}`);
      }
    }
  };
  collect('lib', true);
  collect('app', false);
  collect('app/(app)', false);
  collect('app/api', false);
  collect('components', false);
  return entries;
}

describe('линза проекта совпадает с кодом (промт КАРМАНА #194)', () => {
  const lens = readFileSync(LENS_PATH, 'utf8');
  const registry = readFileSync(REGISTRY_PATH, 'utf8');

  it('документы мозга проекта на месте', () => {
    expect(existsSync(LENS_PATH)).toBe(true);
    expect(existsSync(REGISTRY_PATH)).toBe(true);
  });

  it('каждый путь, упомянутый в линзе и реестре, существует', () => {
    const missing: string[] = [];
    for (const doc of [lens, registry]) {
      for (const path of pathTokens(doc)) {
        if (path in FOREIGN_PATHS) continue;
        if (!existsSync(join(ROOT, path))) missing.push(path);
      }
    }
    expect(
      missing,
      'Путь из линзы или реестра не существует. Правило «изменился проект — изменилась ' +
        'карта»: правь docs/PROJECT_LENS.md (и docs/EXPERT_COUNCIL.md) тем же заданием, ' +
        'что меняет код.',
    ).toEqual([]);
  });

  it('исключения для чужих репозиториев не протухли', () => {
    const stale = Object.keys(FOREIGN_PATHS).filter((path) => existsSync(join(ROOT, path)));
    expect(
      stale,
      'Путь, помеченный как чужой, появился в нашем дереве: исключение протухло — ' +
        'убери его из FOREIGN_PATHS, пусть проверяет обычное правило.',
    ).toEqual([]);
  });

  it('каждый модуль и раздел кода описан в линзе', () => {
    const described = new Set(pathTokens(lens));
    const missing = codeEntries().filter((entry) => !described.has(entry));
    expect(
      missing,
      'Новый модуль или раздел не попал в линзу. Карта обязана расти вместе с кодом — ' +
        'иначе линза устаревает тихо (правило в AGENTS.md → «Система мозга проекта»).',
    ).toEqual([]);
  });

  it('в реестре на месте все роли совета', () => {
    const headings = [...registry.matchAll(/^#{2,4}\s+(?:3\.\d+\.\s+)?(.+)$/gm)].map((m) =>
      m[1]!.trim(),
    );
    const missing = REQUIRED_ROLES.filter(
      (role) => !headings.some((heading) => heading.includes(role)),
    );
    expect(
      missing,
      'Роль выпала из реестра экспертов. Реестр заводится один раз и обновляется, а не ' +
        'пересоздаётся под каждое задание.',
    ).toEqual([]);
  });
});
