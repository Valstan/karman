import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { getTableColumns } from 'drizzle-orm';
import { familyPerson } from '@/lib/db/schema';
import { familyPersonSchema, familyPersonUpdateSchema } from '@/lib/validation/family';
import {
  FAMILY_PERSON_DEFAULTS,
  FAMILY_PERSON_FIELDS,
  emptyPersonValues,
  pickPersonFields,
} from './person-fields';

/**
 * Гейт «набор полей человека древа объявлен один раз» (промт КАРМАНА #1371).
 *
 * ## Что ловит
 *
 * Правило «из каких полей состоит человек древа» было написано в проекте
 * ДЕВЯТЬЮ копиями, и гейт на «одно место» (`lib/security/one-source.test.ts`)
 * их не видел: он следит за СИМВОЛАМИ, а набор полей — это список имён в
 * объектном литерале. Сверять такие списки было нечем; сверяли их две
 * проверки, и обе — про одну пару копий в одном файле.
 *
 * Копия правила разъезжается молча, и теряется не косметика:
 *
 * - поле добавлено в СХЕМУ, но не в запись → значение принимается, проверяется
 *   и **молча не пишется** в БД;
 * - поле добавлено в форму, но не в запись → правка его не поставит;
 * - поле добавлено в таблицу, но не в канон → колонка есть, а данных в ней
 *   никто не пишет.
 *
 * ## Что проверяет
 *
 * 1. **Канон.** Список полей — один, без повторов; пустые значения — по тому
 *    же списку.
 * 2. **Схемы.** Набор полей схемы создания и схемы правки — тот же, что в
 *    каноне. Поле в схеме, которого нет в каноне, — это поле, которое молча
 *    потеряется при записи (проверка 2 — обратная сторона проверки 5).
 * 3. **Таблица.** Колонки `family_person` — те же поля плюс служебные.
 * 4. **Форма.** В карточке есть поле формы для КАЖДОГО поля канона: иначе
 *    поле нельзя ни показать, ни поправить.
 * 5. **Запись и чтение.** Взять поля по именам — значит взять все и без
 *    подстановки умолчаний: отсутствующее поле — это «не передали», а не
 *    «стёрли».
 * 6. **Структурно.** В production-коде нет ВТОРОГО перечисления набора:
 *    файл, где перечислено не меньше половины полей канона, обязан быть в
 *    перечне разрешённых — и у каждого разрешения есть причина.
 *
 * ## Почему порог «половина»
 *
 * Набор — 17 полей. Порог 8 — половина: копия, потерявшая половину полей,
 * всё ещё набор, и её надо видеть. Ниже порога — совпадение ИМЁН в другом
 * домене: у участника круга своя карточка (`lastName`, `firstName`,
 * `middleName`, `birthPlace`, `notes`, `holder` — шесть имён), и это не
 * человек древа.
 *
 * ## Чего гейт НЕ ловит
 *
 * - Перечисление полей МАССИВОМ имён (`['lastName', …]`): массив имён сам по
 *   себе ничего не пишет и не показывает — копируется не правило, а список.
 * - Файлы тестов (`*.test.ts`): это данные, а не правило.
 * - Схемы Zod и таблицу — они объявлены руками (у каждого поля свой тип и
 *   своё умолчание), но их наборы сверяются с каноном проверками 2 и 3.
 */
const ROOT = join(__dirname, '..', '..');

/** Набор полей — 17 штук. */
const CANON = [...FAMILY_PERSON_FIELDS];

/** Порог «файл перечисляет набор полей». */
const LIST_THRESHOLD = 8;

/**
 * Файлы, в которых набор полей ПЕРЕЧИСЛЯТЬСЯ можно — с причиной.
 *
 * Исключение без причины — тихая дыра: правило «исключения не пустеют» в
 * проекте уже есть (`lib/validation/update-schema.test.ts`), и здесь оно то
 * же самое.
 */
const ALLOWED_LISTS: Record<string, string> = {
  'lib/family/person-fields.ts': 'канон: набор полей объявлен здесь, в одном месте',
  'lib/validation/family.ts':
    'схемы создания и правки: у каждого поля свой тип и своё умолчание, вывести их из списка имён нельзя',
  'lib/db/schema.ts': 'таблица family_person: физическая правда о колонках',
};

/** Служебные колонки таблицы `family_person` — не поля человека. */
const SERVICE_COLUMNS = ['id', 'userId', 'sortOrder', 'createdAt', 'updatedAt'] as const;

/** Область скана — весь проект: `lib/`, `components/` и `app/`. */
const GATE_SCOPE_DIRS = ['lib', 'components', 'app'] as const;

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

/** Исходник без комментариев: объявление в комментарии — не объявление. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
}

/**
 * Поля канона, перечисленные в файле как элементы объекта или типа.
 *
 * Именно «элемент с именем и двоеточием» (`lastName: …`, `lastName?: string`),
 * а не любое упоминание имени: форма человека древа обязана упоминать каждое
 * поле (`register('lastName')`), и это НЕ перечисление набора.
 */
function listedFields(source: string): string[] {
  const clean = withoutComments(source);
  const found = new Set<string>();
  for (const match of clean.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*\??\s*:/g)) {
    const name = match[1]!;
    if ((CANON as string[]).includes(name)) found.add(name);
  }
  return [...found];
}

describe('набор полей человека древа объявлен один раз', () => {
  it('канон: поля перечислены один раз, без повторов', () => {
    expect(new Set(CANON).size, 'в каноне есть повторяющееся поле').toBe(CANON.length);
    expect(CANON.length, 'набор полей человека изменился — правило гейта перечитать').toBe(17);
  });

  it('пустые значения — по тому же списку', () => {
    expect(Object.keys(FAMILY_PERSON_DEFAULTS).sort()).toEqual([...CANON].sort());
    const empty = emptyPersonValues();
    expect(Object.keys(empty).sort()).toEqual([...CANON].sort());
    expect(empty.isSelf, 'новый человек — не «это я»').toBe(false);
    for (const field of CANON) {
      if (field === 'isSelf') continue;
      expect(empty[field as keyof typeof empty], `поле ${field} должно быть пустым`).toBe('');
    }
  });

  it('схема создания: набор полей — тот же, что в каноне', () => {
    expect(
      Object.keys(familyPersonSchema.shape).sort(),
      'в схеме создания поле, которого нет в каноне: оно примет значение и молча его не запишет',
    ).toEqual([...CANON].sort());
  });

  it('схема правки: набор полей — тот же, что в каноне', () => {
    expect(
      Object.keys(familyPersonUpdateSchema.shape.person.shape).sort(),
      'в схеме правки поле, которого нет в каноне: правка его не поставит',
    ).toEqual([...CANON].sort());
  });

  it('таблица family_person: те же поля плюс служебные', () => {
    const columns = Object.keys(getTableColumns(familyPerson));
    const person = columns.filter((c) => !(SERVICE_COLUMNS as readonly string[]).includes(c));
    expect(
      person.sort(),
      'колонки таблицы разошлись с каноном: колонка без записи или запись без колонки',
    ).toEqual([...CANON].sort());
  });

  it('в карточке есть поле формы для каждого поля канона', () => {
    const dialog = readFileSync(
      join(ROOT, 'components', 'app', 'family-person-dialog.tsx'),
      'utf8',
    );
    const missing = CANON.filter(
      (field) =>
        !dialog.includes(`register('${field}')`) &&
        !dialog.includes(`name="${field}"`) &&
        !dialog.includes(`id="${field}"`),
    );
    expect(missing, 'поля канона нет в карточке — его нельзя ни показать, ни поправить').toEqual([]);
  });

  it('взять поля по именам — значит взять все и без умолчаний', () => {
    const source: Record<string, unknown> = { id: 7, sortOrder: 3, лишнее: 'не поле' };
    for (const field of CANON) source[field] = field === 'isSelf' ? true : `значение:${field}`;
    const picked = pickPersonFields(source) as Record<string, unknown>;
    expect(Object.keys(picked).sort(), 'взяты не те поля').toEqual([...CANON].sort());
    for (const field of CANON) {
      expect(picked[field], `поле ${field} потеряло значение`).toBe(
        field === 'isSelf' ? true : `значение:${field}`,
      );
    }
  });

  it('отсутствующее поле — «не передали», а не «стёрли» (умолчание не подставляется)', () => {
    const picked = pickPersonFields({ lastName: 'Иванов' }) as Record<string, unknown>;
    expect(picked.lastName).toBe('Иванов');
    expect(picked.nickname, 'пропавшее поле не должно получать умолчание').toBeUndefined();
    expect('nickname' in picked).toBe(true);
  });
});

describe('второго перечисления набора полей нет', () => {
  const sources = GATE_SCOPE_DIRS.flatMap((dir) => sourcesIn(join(ROOT, dir)));

  it('область гейта — весь проект', () => {
    const dirs = new Set(sources.map((mod) => mod.file.split('/')[0]));
    expect([...dirs].sort()).toEqual(['app', 'components', 'lib']);
  });

  it('перечисление набора живёт только в разрешённых местах', () => {
    const offenders: string[] = [];
    for (const mod of sources) {
      const listed = listedFields(mod.source);
      if (listed.length < LIST_THRESHOLD) continue;
      if (mod.file in ALLOWED_LISTS) continue;
      offenders.push(
        `${mod.file}: перечислено ${listed.length} полей человека (${listed.join(', ')}) — ` +
          'набор объявлен не в одном месте',
      );
    }
    expect(
      offenders,
      'Набор полей человека перечислён вне канона. Правь канон ' +
        '`lib/family/person-fields.ts` — иначе копия разъедется молча.',
    ).toEqual([]);
  });

  it('исключения объявлены с причиной (правило не пустеет молча)', () => {
    for (const [file, reason] of Object.entries(ALLOWED_LISTS)) {
      expect(reason.length, `у исключения ${file} нет причины`).toBeGreaterThan(20);
    }
  });

  it('разрешённые места действительно перечисляют набор (гейт не проверяет вхолостую)', () => {
    for (const file of Object.keys(ALLOWED_LISTS)) {
      const mod = sources.find((m) => m.file === file);
      expect(mod, `разрешённого файла ${file} нет в области гейта`).toBeDefined();
      expect(
        listedFields(mod!.source).length,
        `файл ${file} разрешён, но набор в нём не перечислен — исключение протухло`,
      ).toBeGreaterThanOrEqual(LIST_THRESHOLD);
    }
  });

  it('сканер видит перечисление (негативный контроль)', () => {
    const copy = [
      'export const copy = {',
      ...CANON.map((field) => `  ${field}: '',`),
      '};',
    ].join('\n');
    expect(listedFields(copy).length, 'сканер не видит копию набора').toBe(CANON.length);
  });

  it('сканер не считает набором одиночное поле (негативный контроль)', () => {
    const single = "export const one = { lastName: 'Иванов' };";
    expect(listedFields(single).length).toBe(1);
    expect(listedFields(single).length).toBeLessThan(LIST_THRESHOLD);
  });
});
