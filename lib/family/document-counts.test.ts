import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import { documentsDocument } from '@/lib/db/schema';
import { getFamilyTree } from '@/lib/services/family';
import type { SessionUser } from '@/lib/auth/rbac';
import { countForPerson, documentCountsFromRows, holderNames } from './document-counts';

/**
 * Гейт словаря «чей документ» (промт КАРМАНА #1478).
 *
 * ## Что ловит
 *
 * **Счётчик документов в древе семьи терял имя «чей документ».** Ключ словаря —
 * свободная строка, которую задаёт человек (`documents_document.holder`, пусто —
 * «мой»), и на объекте такие имена не выживают: `__proto__` уходит в сеттер
 * `Object.prototype` и ТЕРЯЕТСЯ МОЛЧА — документ с таким владельцем не считался,
 * а в списке «чей документ» его не было.
 *
 * На узле древа было хуже: `documentCounts[p.holder] ?? 0` отдавал не число, а
 * сам прототип (`?? 0` его не гасит), и `docs > 0` был ложен — то есть счётчик
 * не показывался никогда.
 *
 * ## Почему гейт проверяет и форму словаря, а не только поведение
 *
 * Поведением копию не поймать: пока словарь — обычный объект и имя `__proto__`
 * в нём потеряно, «счётчик потерян» — это свойство ИМЕНИ, а не кода. Проверять
 * пришлось форму: словарь — `Map`, имя ключа в нём данные.
 *
 * И это не «на вкус»: граница RSC (сервер → клиентский компонент) ведёт себя со
 * «своим» `__proto__` по-разному — замер на машине владельца
 * (`react-server-dom-webpack`, dev и prod, webpack и Turbopack):
 *
 * - объект СО СВОИМ свойством `__proto__` React **отказывается сериализовать**
 *   («Expected not to serialize an object with own property `__proto__`») — в dev
 *   это ошибка в потоке страницы, в prod ключ молча выбрасывается;
 * - `Map` переживает границу целиком: клиент получает настоящий `Map`, а имя
 *   `__proto__` остаётся ключом.
 *
 * ## Что проверяет
 *
 * 1. **Поведение канона:** имя ключа не теряется; правило «сколько документов у
 *    человека» одно на обе вкладки древа (схема и печатный текст).
 * 2. **Поведение сервиса:** `getFamilyTree` отдаёт словарь, в котором имя
 *    «чей документ» — ключ, и счётчик по нему находится.
 * 3. **Структура:** сервис собирает словарь каноном, а читает его клиент — тоже
 *    каноном; присваивания в объект и чтения по скобкам в production-коде нет.
 * 4. **Негативные контроли** на детекторы: на старой форме кода они срабатывают.
 */
const ROOT = join(__dirname, '..', '..');

const refs = vi.hoisted(() => ({ current: undefined as TestDb | undefined }));
vi.mock('@/lib/db/client', () => ({
  get db() {
    return refs.current;
  },
}));

let pg: PGlite | undefined;

/** Владелец (admin из сида bootstrap.sql, id=1). */
const owner: SessionUser = {
  id: 1,
  username: 'admin',
  email: '',
  firstName: '',
  lastName: '',
  isSuperuser: true,
};

/**
 * Присваивание в объект по ключу — след «словарь собран не каноном».
 * Именно так имя ключа терялось: `documentCounts['__proto__'] = n` уходило в
 * сеттер прототипа, и own-свойства не оставалось.
 */
const PLAIN_OBJECT_ASSIGN = /documentCounts\s*\[[^\]]+\]\s*=/;

/** Чтение словаря по скобкам — след «словарь читают не каноном». */
const BRACKET_READ = /documentCounts\s*\[/;

/** Исходник без комментариев: объяснение в комментарии — не код. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
}

function sourceOf(...parts: string[]): string {
  return withoutComments(readFileSync(join(ROOT, ...parts), 'utf8'));
}

beforeAll(async () => {
  const t = await createTestDb();
  pg = t.pg;
  refs.current = t.db;
  // Документы владельца: два с именем-членом прототипа, один обычный, один свой.
  await refs.current!.insert(documentsDocument).values([
    { title: 'Паспорт', userId: owner.id, categoryId: 1, holder: '__proto__' },
    { title: 'Водительское', userId: owner.id, categoryId: 1, holder: '__proto__' },
    { title: 'Свидетельство', userId: owner.id, categoryId: 1, holder: 'Жена' },
    { title: 'Свой документ', userId: owner.id, categoryId: 1, holder: '' },
  ]);
});

afterAll(async () => {
  refs.current = undefined;
  await pg?.close();
});

describe('словарь «чей документ» не теряет имя ключа', () => {
  it('имя ключа, заданное человеком, остаётся ключом', () => {
    const counts = documentCountsFromRows([
      { holder: '__proto__', n: 2 },
      { holder: 'Жена', n: 1 },
      { holder: '', n: 3 },
    ]);
    expect(counts.get('__proto__'), 'имя ключа потерялось — счётчик документов исчез').toBe(2);
    expect(counts.get('Жена')).toBe(1);
    expect(counts.get('')).toBe(3);
    expect(counts.size, 'в словаре должно быть три имени').toBe(3);
  });

  it('объект такое имя теряет — вот ради чего словарь на Map (контроль дефекта)', () => {
    const plain: Record<string, number> = {};
    plain['__proto__'] = 2;
    expect(
      Object.getOwnPropertyNames(plain),
      'имя ключа на объекте не выживает: это и есть молчаливая потеря счётчика',
    ).toEqual([]);
    expect(plain['__proto__']).not.toBe(2);
  });

  it('счётчик человека — по его имени «чей документ»', () => {
    const counts = documentCountsFromRows([
      { holder: '__proto__', n: 2 },
      { holder: 'Жена', n: 1 },
      { holder: '', n: 3 },
    ]);
    expect(countForPerson(counts, { holder: '__proto__', isSelf: false })).toBe(2);
    expect(countForPerson(counts, { holder: 'Жена', isSelf: false })).toBe(1);
    // Без имени — счётчик владельца, но только для «это я».
    expect(countForPerson(counts, { holder: '', isSelf: true })).toBe(3);
    expect(countForPerson(counts, { holder: '', isSelf: false })).toBe(0);
    // Чужого имени в словаре нет — счётчика нет, и это НЕ прототип.
    expect(countForPerson(counts, { holder: 'constructor', isSelf: false })).toBe(0);
    expect(countForPerson(counts, { holder: 'toString', isSelf: false })).toBe(0);
  });

  it('имена «чьих документов» — без пустого, по-русски', () => {
    const counts = documentCountsFromRows([
      { holder: 'Яна', n: 1 },
      { holder: '', n: 3 },
      { holder: 'Аня', n: 2 },
    ]);
    expect(holderNames(counts)).toEqual(['Аня', 'Яна']);
  });
});

describe('сервис отдаёт словарь, в котором имя — ключ', () => {
  it('счётчик по имени-члену прототипа находится', async () => {
    const tree = await getFamilyTree(owner);
    expect(
      tree.documentCounts instanceof Map,
      'словарь счётчиков должен быть `Map`: имя ключа задаёт человек, а на объекте ' +
        'имя `__proto__` уходит в сеттер прототипа и теряется',
    ).toBe(true);
    expect(tree.documentCounts.get('__proto__'), 'счётчик потерялся по дороге').toBe(2);
    expect(tree.documentCounts.get('Жена')).toBe(1);
    // Пустое имя — «мой»: два документа из сида `scripts/bootstrap.sql` и один свой.
    expect(tree.documentCounts.get('')).toBe(3);
    expect(
      countForPerson(tree.documentCounts, { holder: '__proto__', isSelf: false }),
      'по имени «чей документ» счётчик не находится',
    ).toBe(2);
  });
});

describe('словарь живёт в одном месте', () => {
  const service = sourceOf('lib', 'services', 'family.ts');
  const client = sourceOf('components', 'app', 'family-tree.tsx');

  it('сервис собирает словарь каноном, а не присваиванием в объект', () => {
    expect(
      PLAIN_OBJECT_ASSIGN.test(service),
      'Словарь счётчиков собран присваиванием в объект: имя ключа уйдёт в сеттер ' +
        '`Object.prototype` и потеряется. Собери его каноном ' +
        '`documentCountsFromRows` (`lib/family/document-counts.ts`).',
    ).toBe(false);
    expect(
      service.includes('documentCountsFromRows('),
      'сервис должен собирать словарь каноном `lib/family/document-counts.ts`',
    ).toBe(true);
  });

  it('клиент читает словарь каноном, а не по скобкам', () => {
    expect(
      BRACKET_READ.test(client),
      'Словарь читается по скобкам: имя-член прототипа вернёт не число, а сам ' +
        'прототип. Читай каноном `countForPerson` (`lib/family/document-counts.ts`).',
    ).toBe(false);
    expect(
      client.includes('countForPerson('),
      'клиент должен считать документы каноном `countForPerson`',
    ).toBe(true);
  });

  it('детекторы видят старую форму (негативный контроль)', () => {
    const oldService = [
      'const documentCounts: Record<string, number> = {};',
      'for (const c of counts) documentCounts[c.holder] = c.n;',
    ].join('\n');
    expect(PLAIN_OBJECT_ASSIGN.test(oldService), 'детектор не видит старую форму').toBe(true);

    const oldClient = 'const docs = p.holder ? (documentCounts[p.holder] ?? 0) : 0;';
    expect(BRACKET_READ.test(oldClient), 'детектор не видит чтение по скобкам').toBe(true);
  });

  it('детекторы не срабатывают на каноне (негативный контроль на широту)', () => {
    const newService = 'const documentCounts = documentCountsFromRows(counts);';
    expect(PLAIN_OBJECT_ASSIGN.test(newService)).toBe(false);

    const newClient = 'const docs = countForPerson(documentCounts, p);';
    expect(BRACKET_READ.test(newClient)).toBe(false);
  });
});
