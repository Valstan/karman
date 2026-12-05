import { describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { makeRoom } from './counter-map';

/**
 * Гейт «карта счётчиков не обнуляется целиком» (промт КАРМАНА #1358).
 *
 * ## Что ловит
 *
 * **1. Переполнение обнуляло ВСЕ счётчики — и защита переставала работать.**
 *
 * Правило «карта счётчиков ограничена, и место под новый ключ освобождается
 * ВЫТЕСНЕНИЕМ одной записи» было написано в двух модулях:
 *
 * - `lib/secrets/rate-limit.ts` — лимит запросов к vault;
 * - `lib/auth/login-guard.ts` — счётчик неудачных попыток входа.
 *
 * В нитке #1308 починили ПЕРВУЮ копию (лимит запросов), а вторая осталась со
 * старым поведением: при переполнении карта обнулялась целиком (`store.clear()`),
 * то есть стирались счётчики всех ключей — включая те, чья блокировка перебора
 * уже действовала.
 *
 * Переполнить карту мог кто угодно и без всяких прав: ключ счётчика задаёт сам
 * клиент (`логин|IP` и отдельно `логин`), ключей — сколько угодно, и 20 001
 * запрос с разными логинами переполняли карту. Дальше карта обнулялась — и
 * блокировку перебора можно было «потратить» заново сколько угодно раз.
 *
 * Блок-преролик, который нельзя исчерпать, — это не блокировка.
 *
 * **2. Третья копия правила.**
 *
 * Правило живёт в одном месте (`lib/limits/counter-map.ts`), а гейт
 * `lib/security/one-source.test.ts` следит, чтобы реализация не расползлась.
 * Здесь — вторая половина: **в проекте нет карты, которая обнуляется целиком.**
 * Обход всего проекта: `.clear()` на карте/множестве в исходниках — красный.
 *
 * ## Почему это структурный гейт
 *
 * Поведением дубли не поймать: пока обе копии ведут себя одинаково, код
 * «правильный». Ловится сравнением исходников — тем же приёмом, что и остальные
 * структурные гейты проекта (`lib/security/one-source.test.ts`,
 * `lib/security/write-paths.test.ts`).
 *
 * ## Красный прогон
 *
 * Показан на СТАРОМ коде счётчика входа (`git stash push -- lib/auth/login-guard.ts`):
 * гейт краснеет на кейсе «живая блокировка переживает переполнение карты»
 * (`expected false to be true`) и на кейсе «в проекте нет обнуления карт целиком»
 * (`lib/auth/login-guard.ts: … store.clear()`).
 */

const ROOT = join(__dirname, '..', '..');

/** Каталоги проекта, где может лежать карта счётчиков. */
const SCOPE_DIRS = ['lib', 'components', 'app', 'scripts'] as const;

/**
 * Исключения: обнуление карты целиком — разрешено только здесь, и у каждого
 * исключения записана причина.
 *
 * Список пуст не значит «правило не проверяется»: правило проверяется ВСЕГДА, а
 * пустой список означает, что исключений нет. Исключение, о котором не помнят, —
 * это тихая дыра, поэтому список объявлен явно (как `OWNER_PINNED` в
 * `lib/validation/update-schema.test.ts`).
 */
const ALLOWED_WHOLE_CLEAR: Record<string, string> = {};

/** Исходник без комментариев: объяснение правила в комментарии — не обнуление. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
}

/** Все исходники проекта — без тестов и без артефактов сборки. */
function projectSources(): { file: string; source: string }[] {
  const out: { file: string; source: string }[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current)) {
      if (entry === 'node_modules' || entry === '.next' || entry === 'tmp') continue;
      const full = join(current, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.(ts|tsx|mjs|js)$/.test(entry)) continue;
      if (/\.(test|spec)\.[tj]sx?$/.test(entry)) continue;
      out.push({
        file: relative(ROOT, full).split(sep).join('/'),
        source: readFileSync(full, 'utf8'),
      });
    }
  };
  for (const dir of SCOPE_DIRS) walk(join(ROOT, dir));
  return out;
}

/** Где карту обнуляют целиком: файл и строка. */
function wholeClearSites(sources: { file: string; source: string }[]): string[] {
  const sites: string[] = [];
  for (const mod of sources) {
    const source = withoutComments(mod.source);
    const lines = source.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      if (/\.clear\s*\(/.test(lines[i]!)) {
        sites.push(`${mod.file}:${i + 1}  ${lines[i]!.trim()}`);
      }
    }
  }
  return sites;
}

/** Модуль счётчика входа — свежий (карта счётчиков живёт на уровне модуля). */
type Guard = typeof import('@/lib/auth/login-guard');

async function freshGuard(): Promise<Guard> {
  vi.resetModules();
  return await import('@/lib/auth/login-guard');
}

/**
 * Предел карты счётчиков входа — С ПРОВЕРКОЙ, что модуль его вообще отдаёт.
 *
 * Без этой проверки гейт проверял бы вхолостую: на старом модуле предела нет,
 * `undefined + 50` — это `NaN`, цикл флуда не выполняется НИ РАЗУ, блокировка
 * остаётся целой, и поведенческий кейс был бы ЗЕЛЁНЫМ на сломанном коде.
 *
 * То же и с функцией размера карты: её отсутствие означает, что гейт не может
 * проверить границу памяти, а не то, что память в порядке.
 */
function limitOf(guard: Guard): number {
  const limit = guard.LOGIN_GUARD_MAX_ENTRIES;
  expect(
    typeof limit,
    'модуль счётчика входа не отдаёт предел карты — гейт проверяет вхолостую',
  ).toBe('number');
  expect(limit, 'предел карты счётчиков должен быть положительным').toBeGreaterThan(0);
  expect(
    typeof guard.loginGuardEntryCount,
    'модуль счётчика входа не отдаёт размер карты — гейт не может проверить память',
  ).toBe('function');
  return limit;
}

/** Момент, от которого считаются окна (произвольный, но один на весь гейт). */
const T0 = 1_700_000_000_000;

describe('правило «предел + вытеснение» — одно место (промт КАРМАНА #1358)', () => {
  it('место есть — запись не вытесняется', () => {
    const store = new Map<string, number>([['ключ', 10]]);
    expect(makeRoom(store, { limit: 10, holds: (value) => value })).toBe(false);
    expect(store.size).toBe(1);
  });

  it('при нехватке места вытесняется РОВНО ОДНА запись — та, чья защита кончается раньше', () => {
    const store = new Map<string, number>([
      ['скоро-кончится', 10],
      ['позже', 20],
      ['ещё-позже', 30],
    ]);
    expect(makeRoom(store, { limit: 3, holds: (value) => value })).toBe(true);
    expect(store.size).toBe(2);
    expect(store.has('скоро-кончится')).toBe(false);
    expect(store.has('позже')).toBe(true);
    expect(store.has('ещё-позже')).toBe(true);
  });

  it('при нехватке места карта не растёт: вытеснение происходит на каждом новом ключе', () => {
    const store = new Map<string, number>();
    for (let i = 0; i < 100; i += 1) {
      makeRoom(store, { limit: 10, holds: (value) => value });
      store.set(`ключ-${i}`, i);
    }
    expect(store.size).toBe(10);
    // Вытеснены самые старые: порядок вставки — «старое» первым.
    expect(store.has('ключ-0')).toBe(false);
    expect(store.has('ключ-99')).toBe(true);
  });
});

describe('счётчик неудачных попыток входа переживает переполнение карты', () => {
  it('модуль отдаёт предел и размер карты — гейт не проверяет вхолостую', async () => {
    const guard = await freshGuard();
    expect(limitOf(guard)).toBeGreaterThan(0);
  });

  it('живая блокировка НЕ стирается флудом чужих логинов', async () => {
    const guard = await freshGuard();
    const limit = limitOf(guard);

    // Жертва: 10 неудач с одного места → блокировка действует.
    const victimKey = guard.loginGuardKey('victim', '203.0.113.7');
    for (let i = 0; i < 10; i += 1) {
      guard.registerFailure(victimKey, 'victim', T0);
    }
    expect(guard.loginAllowed(victimKey, 'victim', T0)).toBe(false);

    // Флуд: анонимный трафик с разными логинами переполняет карту счётчиков.
    // Ключ задаёт сам клиент, прав ничьих не нужно.
    for (let i = 0; i < limit + 50; i += 1) {
      guard.registerFailure(guard.loginGuardKey(`флуд-${i}`, '203.0.113.7'), `флуд-${i}`, T0);
    }

    expect(
      guard.loginAllowed(victimKey, 'victim', T0),
      'переполнение карты стёрло блокировку перебора — блокировку можно обойти флудом',
    ).toBe(false);
  });

  it('блокировка по логину (не по адресу) тоже переживает флуд', async () => {
    const guard = await freshGuard();
    const limit = limitOf(guard);

    // Предел по логину — тот, что переживает ротацию адресов.
    for (let i = 0; i < 50; i += 1) {
      guard.registerFailure(guard.loginGuardKey('victim', `10.0.0.${i}`), 'victim', T0);
    }
    expect(guard.loginAllowed(guard.loginGuardKey('victim', '10.9.9.9'), 'victim', T0)).toBe(false);

    for (let i = 0; i < limit + 50; i += 1) {
      guard.registerFailure(guard.loginGuardKey(`флуд-${i}`, '203.0.113.7'), `флуд-${i}`, T0);
    }

    expect(
      guard.loginAllowed(guard.loginGuardKey('victim', '10.9.9.9'), 'victim', T0),
      'переполнение карты стёрло блокировку по логину',
    ).toBe(false);
  });

  it('карта счётчиков не растёт выше предела — память ограничена', async () => {
    const guard = await freshGuard();
    const limit = limitOf(guard);
    for (let i = 0; i < limit + 50; i += 1) {
      guard.registerFailure(guard.loginGuardKey(`флуд-${i}`, '203.0.113.7'), `флуд-${i}`, T0);
      expect(
        guard.loginGuardEntryCount(),
        `карта выросла выше предела на ключе №${i + 1}`,
      ).toBeLessThanOrEqual(limit);
    }
  });
});

describe('в проекте нет карты, которая обнуляется целиком', () => {
  const sources = projectSources();

  it('обнуление карты целиком не встречается в исходниках проекта', () => {
    const sites = wholeClearSites(sources).filter((site) => {
      const file = site.split(':')[0]!;
      return !(file in ALLOWED_WHOLE_CLEAR);
    });
    expect(
      sites,
      'Обнуление карты целиком стирает счётчики ВСЕХ ключей, включая исчерпанные и ' +
        'заблокированные: предел, который нельзя исчерпать, — это не предел. Правило ' +
        '«предел + вытеснение» живёт в lib/limits/counter-map.ts. Если обнуление ' +
        'действительно нужно — внеси его в ALLOWED_WHOLE_CLEAR с причиной.',
    ).toEqual([]);
  });

  it('исключения объявлены с причиной', () => {
    for (const [file, reason] of Object.entries(ALLOWED_WHOLE_CLEAR)) {
      expect(reason.length, `исключение ${file} объявлено без причины`).toBeGreaterThan(20);
    }
  });

  it('гейт видит обнуление (негативный контроль)', () => {
    // Сканер, который ничего не находит, неотличим от сканера, который проверяет и
    // не находит. Значит, на синтетическом примере он ОБЯЗАН увидеть обнуление.
    const copy = [
      { file: 'lib/limits/подделка.ts', source: 'const store = new Map();\nstore.clear();\n' },
    ];
    expect(wholeClearSites(copy)).toEqual(['lib/limits/подделка.ts:2  store.clear();']);
  });

  it('область гейта — весь проект (а не один модуль)', () => {
    const dirs = new Set(sources.map((mod) => mod.file.split('/')[0]));
    expect([...dirs].sort()).toEqual(['app', 'components', 'lib', 'scripts']);
  });
});
