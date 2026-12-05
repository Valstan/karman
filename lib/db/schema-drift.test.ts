import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { getTableColumns } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { getTableName, isTable } from 'drizzle-orm/table';
import { createTestDb } from '@/lib/db/test-db';
import * as schema from '@/lib/db/schema';

/**
 * Гейт «код и схема — одно и то же» (промт КАРМАНА #427).
 *
 * Класс дефекта, который он ловит, — тот, что стоил домену кредитов:
 * `lib/db/schema.ts` и `scripts/bootstrap.sql` — две КОПИИ одной схемы, и они
 * разошлись молча. В коде колонка `credits_payment.created_at` была (на боевой
 * БД её создал Django), а в локальной схеме её не было — и ЛЮБОЙ insert в
 * платежи падал с «column "created_at" of relation "credits_payment" does not
 * exist». Домен кредитов при этом нельзя было ни проверить вручную, ни
 * покрыть тестом: тест падал не на проверяемом коде, а на поднятии схемы.
 *
 * Почему это не поймал ни один гейт: `npm run test` поднимает схему ТОЙ ЖЕ
 * копией (`scripts/bootstrap.sql`), что и локальное окружение, — то есть тест
 * проверял код по копии, а не по боевой БД. Расхождение копии с оригиналом
 * было невидимо ровно тем гейтом, который для этого и предназначен.
 *
 * **Что сверяется** (и почему именно это):
 * 1. **Таблица есть.** Колонка без таблицы — не бывает; отсутствие таблицы
 *    означает «миграция не применена» или «таблица не создана».
 * 2. **Колонка есть.** Пропавшая колонка — это падение на ровном месте:
 *    `INSERT` умирает, а чтение молча возвращает неполные данные.
 * 3. **Nullability совпадает.** Здесь интересует только одно направление:
 *    код объявляет NOT NULL, а в БД колонка nullable — значит, локально база
 *    СЛАБЕЕ боевой, и строка, которую прода отверг бы, здесь проходит на ура.
 *    Обратное (код nullable, в БД NOT NULL) означает то же самое с другой
 *    стороны: код разрешает NULL, а база его не примет.
 * 4. **Лишних колонок нет.** Колонка, о которой код не знает, — это тихая
 *    дыра: приложение её не читает и не пишет, а на боевой БД она есть.
 * 5. **Уникальность совпадает — в ОБЕ стороны.** Ограничение уникальности,
 *    которое держит база, объявлено в коде (`uniqueIndex`), и наоборот: код не
 *    обещает гарантию, которой в базе нет. Проверка 5 — из промта КАРМАНА #1251;
 *    до неё гейт смотрел только на 1–4, и 29 из 31 уникальных ограничений
 *    базы в коде объявлены не были (см. `docs/notes/1251-safe-maintenance.md`).
 *
 * Почему 5 — не «на вкус». На этих индексах держатся `onConflictDoUpdate` /
 * `onConflictDoNothing` и ловля гонок по нарушению уникальности
 * (`lib/db/pg-error.ts`): код, который о гарантии не знает, работает ровно до
 * той поры, пока база её держит. А база меняется не только миграциями проекта:
 * `npm run db:pull` (сверка со снятым слепком боевой БД) и `npm run db:generate`
 * (сборка миграции из `schema.ts`) берут схему ИЗ КОДА — то есть уникальность,
 *    о которой код не знает, из кода же и потерялась бы.
 *
 * **Чего гейт НЕ проверяет:**
 *  - **типы колонок** (точность numeric, длина varchar, int4 против int8) —
 *    расхождение там есть (см. `docs/PENDING_FOLLOWUPS.md`), и оно безобидно
 *    для приложения: Drizzle приводит значение сам, а данные приложение пишет
 *    в пределах объявленных длин. Проверка типов — отдельная задача: она
 *    требует ПЕРЕСОЗДАНИЯ локальной БД и правки `bootstrap.sql` по каждой
 *    колонке, а не починки одной строки;
 *  - **текст предиката частичного индекса** — сверяется ФАКТ частичности
 *    (`WHERE` есть/нет) и набор колонок. Текст предиката Postgres приводит к
 *    своему виду (`(state = 'pending'::text)`), поэтому сравнивать его посимвольно
 *    — ловушка; текст написан в `schema.ts` рядом с тем правилом, которое он
 *    держит.
 *
 * **Первичные ключи — сверяются (промт КАРМАНА #1335).**
 *
 * Раньше гейт их не смотрел: «первичные ключи объявлены в коде иначе
 * (`.primaryKey()`)» — и это была ГРАНИЦА гейта, а не свойство схемы. Слепое
 * место закрыто: ПК сверяется в обе стороны — какие колонки в коде и какие в
 * базе.
 *
 * Почему это важно: ПК — единственное ограничение, которое нельзя «добавить
 * потом». Код, объявивший ПК на `id`, а база — на `user_id`, расходится молча:
 * `onConflictDoUpdate` по колонке без ПК не сработает так, как ожидает код,
 * а `db:generate` соберёт миграцию из кода — то есть расхождение уедет на
 * прод, а не останется в репозитории.
 *
 * Источник истины — `lib/db/schema.ts`: он серен с боевой БД через
 * `pg_dump --schema-only` (2026-06-04, коммит 78de2c3). `scripts/bootstrap.sql`
 * — копия для разработки, и сверять надо именно его.
 *
 * Гейт живёт в `npm run test` → job `gates` в CI. Красный гейт означает
 * «почини копию схемы», а не «отключи гейт».
 */
let pg: PGlite | undefined;

beforeAll(async () => {
  const t = await createTestDb();
  pg = t.pg;
});

afterAll(async () => {
  await pg?.close();
});

/** Таблицы, объявленные в коде: имя и колонки. */
function codeTables(): { name: string; columns: Record<string, { name: string; notNull: boolean }> }[] {
  const out: { name: string; columns: Record<string, { name: string; notNull: boolean }> }[] = [];
  for (const value of Object.values(schema)) {
    if (!isTable(value)) continue;
    const columns = getTableColumns(value);
    out.push({ name: getTableName(value), columns });
  }
  return out;
}

type ColumnRow = { column_name: string; is_nullable: string };

describe('схема кода и схема базы — одно и то же (промт КАРМАНА #427)', () => {
  it('каждая таблица из schema.ts есть в базе', async () => {
    const missing: string[] = [];
    for (const table of codeTables()) {
      const rows = await pg!.query<ColumnRow>(
        `select column_name, is_nullable from information_schema.columns
          where table_schema = 'public' and table_name = $1 limit 1`,
        [table.name],
      );
      if (rows.rows.length === 0) missing.push(table.name);
    }
    expect(
      missing,
      'Таблица объявлена в lib/db/schema.ts, но её нет в базе. Значит, схема не применена ' +
        '(миграция) или таблица не создана (bootstrap.sql). Применить миграцию — ' +
        'lib/db/migrations/*.sql; локальную базу пересоздать — docker compose down -v.',
    ).toEqual([]);
  });

  it('каждая колонка из schema.ts есть в базе, и лишних нет', async () => {
    const missing: string[] = [];
    const extra: string[] = [];
    for (const table of codeTables()) {
      const rows = await pg!.query<ColumnRow>(
        `select column_name, is_nullable from information_schema.columns
          where table_schema = 'public' and table_name = $1`,
        [table.name],
      );
      const inDb = new Set(rows.rows.map((r) => r.column_name));
      const inCode = new Set(Object.values(table.columns).map((c) => c.name));
      for (const name of inCode) {
        if (!inDb.has(name)) missing.push(`${table.name}.${name}`);
      }
      for (const name of inDb) {
        if (!inCode.has(name)) extra.push(`${table.name}.${name}`);
      }
    }
    expect(
      missing,
      'Колонка объявлена в lib/db/schema.ts, но её нет в базе. Код с такой колонкой ' +
        'падает на ровном месте: INSERT — с «column ... does not exist», чтение — ' +
        'молча неполное. Почини копию схемы (scripts/bootstrap.sql или миграция).',
    ).toEqual([]);
    expect(
      extra,
      'В базе есть колонка, которой нет в lib/db/schema.ts. Приложение о ней не знает: ' +
        'не читает и не пишет. Объяви её в схеме или убери из базы.',
    ).toEqual([]);
  });

  it('nullability совпадает с кодом', async () => {
    const mismatch: string[] = [];
    for (const table of codeTables()) {
      const rows = await pg!.query<ColumnRow>(
        `select column_name, is_nullable from information_schema.columns
          where table_schema = 'public' and table_name = $1`,
        [table.name],
      );
      const byName = new Map(rows.rows.map((r) => [r.column_name, r.is_nullable === 'YES']));
      for (const column of Object.values(table.columns)) {
        const dbNullable = byName.get(column.name);
        if (dbNullable === undefined) continue; // отсутствие колонки ловит проверка выше
        const codeNullable = !column.notNull;
        if (dbNullable !== codeNullable) {
          mismatch.push(
            `${table.name}.${column.name}: в базе ${dbNullable ? 'NULL' : 'NOT NULL'}, ` +
              `в коде ${codeNullable ? 'NULL' : 'NOT NULL'}`,
          );
        }
      }
    }
    expect(
      mismatch,
      'Nullability в базе разошлась с кодом. Локальная база отличается от боевой по ' +
        'строгости: строка, которую боевая БД отвергнет, здесь проходит (или наоборот). ' +
        'Источник истины — lib/db/schema.ts (сверен с боевой БД через pg_dump).',
    ).toEqual([]);
  });
});

/**
 * Уникальность — как её видит код.
 *
 * `name` — имя индекса в коде. `null` означает «уникальность объявлена на
 * колонке» (`.unique()`): имя такого ограничения генерирует Drizzle, и оно не
 * обязано совпадать с тем, что Postgres назвал в базе (`_key` против
 * `_unique`) — поэтому такие объявления сверяются по смыслу (таблица, колонки,
 * частичность), а не по имени.
 */
type CodeUnique = {
  name: string | null;
  table: string;
  columns: string[];
  partial: boolean;
};

/** Уникальное ограничение/индекс — как его видит база. */
type DbUnique = {
  name: string;
  table: string;
  columns: string[];
  partial: boolean;
};

/** Уникальность, объявленная в `lib/db/schema.ts`. */
function codeUniques(): CodeUnique[] {
  const out: CodeUnique[] = [];
  for (const value of Object.values(schema)) {
    if (!isTable(value)) continue;
    const config = getTableConfig(value);
    for (const index of config.indexes ?? []) {
      if (index.config.unique !== true) continue;
      out.push({
        name: index.config.name ?? null,
        table: config.name,
        // Имя колонки есть только у обычной колонки; выражение в индексе
        // (не встречается в проекте) сюда не попадёт — и тогда сверка увидит
        // расхождение по колонкам, а не молча пройдёт.
        columns: index.config.columns
          .map((column) => (column as { name?: string }).name)
          .filter((name): name is string => typeof name === 'string'),
        partial: index.config.where !== undefined,
      });
    }
    for (const column of Object.values(config.columns)) {
      if ((column as { isUnique?: boolean }).isUnique !== true) continue;
      out.push({ name: null, table: config.name, columns: [column.name], partial: false });
    }
  }
  return out;
}

/** Уникальные ограничения, которые держит база (без первичных ключей). */
async function dbUniques(): Promise<DbUnique[]> {
  const rows = await pg!.query<{ indexname: string; tablename: string; indexdef: string }>(
    `select indexname, tablename, indexdef from pg_indexes
      where schemaname = 'public' and indexdef like 'CREATE UNIQUE%'
        and indexname not like '%_pkey'`,
  );
  const out: DbUnique[] = [];
  for (const row of rows.rows) {
    // CREATE UNIQUE INDEX <имя> ON <public.><таблица> USING btree (<колонки>) [WHERE ...]
    const parsed =
      /^CREATE UNIQUE INDEX\s+(\S+)\s+ON\s+(?:public\.)?(\S+)\s+USING\s+\S+\s+\(([^)]*)\)\s*(.*)$/.exec(
        row.indexdef,
      );
    if (!parsed) throw new Error(`Не разобрано определение индекса: ${row.indexdef}`);
    out.push({
      name: parsed[1]!,
      table: parsed[2]!,
      columns: parsed[3]!
        .split(',')
        .map((column) => column.trim())
        .filter((column) => column.length > 0),
      partial: /\bWHERE\b/i.test(parsed[4]!),
    });
  }
  return out;
}

/**
 * Расхождение уникальности между кодом и базой.
 *
 * Сверка идёт в обе стороны и по двум признакам:
 *  - объявленный с ИМЕНЕМ индекс (`uniqueIndex('...')`) ищется по имени —
 *    имя и есть контракт: переименование индекса в базе должно быть видно;
 *  - объявленный БЕЗ имени (`.unique()` на колонке) ищется по смыслу:
 *    таблица + колонки + частичность.
 */
function compareUniques(code: CodeUnique[], db: DbUnique[]) {
  const missingInCode: string[] = [];
  const missingInDb: string[] = [];
  const mismatched: string[] = [];

  const codeByName = new Map(code.filter((item) => item.name !== null).map((item) => [item.name!, item]));
  const pairedCode = new Set<CodeUnique>();
  const pairedDb = new Set<DbUnique>();

  for (const dbItem of db) {
    const named = codeByName.get(dbItem.name);
    const byMeaning = code.find(
      (item) =>
        item.name === null &&
        item.table === dbItem.table &&
        item.columns.join(',') === dbItem.columns.join(',') &&
        item.partial === dbItem.partial,
    );
    const codeItem = named ?? byMeaning;
    if (!codeItem) {
      missingInCode.push(
        `${dbItem.name} (${dbItem.table}: ${dbItem.columns.join(', ')}` +
          `${dbItem.partial ? ', частичный' : ''}) — в базе есть, в коде не объявлено`,
      );
      continue;
    }
    pairedCode.add(codeItem);
    pairedDb.add(dbItem);
    if (
      codeItem.table !== dbItem.table ||
      codeItem.columns.join(',') !== dbItem.columns.join(',') ||
      codeItem.partial !== dbItem.partial
    ) {
      mismatched.push(
        `${dbItem.name}: в базе ${dbItem.table}(${dbItem.columns.join(', ')})` +
          `${dbItem.partial ? ' частичный' : ''}, ` +
          `в коде ${codeItem.table}(${codeItem.columns.join(', ')})` +
          `${codeItem.partial ? ' частичный' : ''}`,
      );
    }
  }

  for (const codeItem of code) {
    if (pairedCode.has(codeItem)) continue;
    missingInDb.push(
      `${codeItem.name ?? `${codeItem.table}.${codeItem.columns.join(', ')}`}` +
        ` — в коде объявлено, в базе нет`,
    );
  }

  return { missingInCode, missingInDb, mismatched };
}

describe('уникальность кода и уникальность базы — одно и то же (промт КАРМАНА #1251)', () => {
  it('каждая уникальность, которую держит база, объявлена в коде', async () => {
    const { missingInCode } = compareUniques(codeUniques(), await dbUniques());
    expect(
      missingInCode,
      'В базе есть уникальное ограничение, о котором код не знает. На этих индексах ' +
        'держатся onConflictDoUpdate/onConflictDoNothing и ловля гонок по нарушению ' +
        'уникальности — код без них обещает базе то, чего сам не проверяет. ' +
        'Объяви их в lib/db/schema.ts (uniqueIndex) с тем же именем.',
    ).toEqual([]);
  });

  it('каждая уникальность, объявленная в коде, есть в базе', async () => {
    const { missingInDb } = compareUniques(codeUniques(), await dbUniques());
    expect(
      missingInDb,
      'Код объявляет уникальность, которой в базе нет: приложение рассчитывает на ' +
        'гарантию, которой не будет — onConflict по такому target падает с 42P10. ' +
        'Добавь миграцию (с неё ехать на прод — по слову владельца) или сними объявление.',
    ).toEqual([]);
  });

  it('колонки и частичность уникальности совпадают', async () => {
    const { mismatched } = compareUniques(codeUniques(), await dbUniques());
    expect(
      mismatched,
      'Уникальность с тем же именем, но другими колонками или без частичности. ' +
        'Частичный индекс (WHERE) и полный — разные гарантии: полный запрещает ' +
        'дубль и там, где частичный разрешает.',
    ).toEqual([]);
  });

  it('гейт видит расхождение уникальности (негативный контроль)', () => {
    // Гейт, который ничего не находит, неотличим от гейта, который проверяет и
    // не находит: проверяем на СИНТЕТИЧЕСКОМ расхождении, что сверка его видит.
    const code: CodeUnique[] = [
      { name: 'живой_индекс', table: 't', columns: ['a'], partial: false },
      { name: 'только_в_коде', table: 't', columns: ['b'], partial: false },
    ];
    const db: DbUnique[] = [
      { name: 'живой_индекс', table: 't', columns: ['a'], partial: false },
      { name: 'только_в_базе', table: 't', columns: ['c'], partial: false },
    ];
    const result = compareUniques(code, db);
    expect(result.missingInCode).toHaveLength(1);
    expect(result.missingInDb).toHaveLength(1);
    expect(result.mismatched).toEqual([]);

    // Расхождение колонок под тем же именем — тоже расхождение, а не «совпало».
    const wrong = compareUniques(
      [{ name: 'живой_индекс', table: 't', columns: ['zzz'], partial: false }],
      [{ name: 'живой_индекс', table: 't', columns: ['a'], partial: false }],
    );
    expect(wrong.mismatched).toHaveLength(1);
  });
});

/**
 * Первичные ключи — как их видит код и как их видит база (промт КАРМАНА #1335).
 *
 * ПК объявлены в коде ДВУМЯ способами, и оба — в `lib/db/schema.ts`:
 *
 *  - `.primaryKey()` на колонке — одиночный ПК (в `Column` это флаг `primary`);
 *  - `primaryKey({ ... })` в описании таблицы — составной ПК (в `getTableConfig`
 *    это `primaryKeys`).
 *
 * База отдаёт ПК через `pg_index`: `indisprimary` + состав `indkey`.
 *
 * Сверка — в обе стороны: колонки ПК в коде и в базе должны совпадать.
 */
type CodePrimary = { table: string; columns: string[] };

/** Первичный ключ, объявленный в `lib/db/schema.ts`. */
function codePrimaryKeys(): CodePrimary[] {
  const out: CodePrimary[] = [];
  for (const value of Object.values(schema)) {
    if (!isTable(value)) continue;
    const config = getTableConfig(value);
    // Составной ПК, объявленный таблицей.
    for (const pk of config.primaryKeys ?? []) {
      out.push({
        table: config.name,
        columns: pk.columns.map((column) => column.name).sort(),
      });
    }
    // Одиночный ПК, объявленный на колонке.
    const single = Object.values(config.columns)
      .filter((column) => (column as { primary?: boolean }).primary === true)
      .map((column) => column.name);
    if (single.length > 0) {
      out.push({ table: config.name, columns: single.sort() });
    }
  }
  return out;
}

/** Первичные ключи, которые держит база. */
async function dbPrimaryKeys(): Promise<CodePrimary[]> {
  const rows = await pg!.query<{ table_name: string; column_name: string }>(
    `select c.relname as table_name, a.attname as column_name
       from pg_index i
       join pg_class c on c.oid = i.indrelid
       join pg_namespace n on n.oid = c.relnamespace
       join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
      where i.indisprimary and n.nspname = 'public'
      order by c.relname, a.attname`,
  );
  const byTable = new Map<string, string[]>();
  for (const row of rows.rows) {
    const list = byTable.get(row.table_name) ?? [];
    list.push(row.column_name);
    byTable.set(row.table_name, list);
  }
  return [...byTable.entries()].map(([table, columns]) => ({ table, columns: columns.sort() }));
}

/** Расхождение первичных ключей между кодом и базой. */
function comparePrimaries(code: CodePrimary[], db: CodePrimary[]): string[] {
  const mismatch: string[] = [];
  const dbByTable = new Map(db.map((item) => [item.table, item.columns.join(',')]));
  const codeByTable = new Map(code.map((item) => [item.table, item.columns.join(',')]));

  for (const item of code) {
    const inDb = dbByTable.get(item.table);
    if (inDb === undefined) {
      mismatch.push(`${item.table}: в коде ПК на (${item.columns.join(', ')}), в базе ПК нет`);
      continue;
    }
    if (inDb !== item.columns.join(',')) {
      mismatch.push(`${item.table}: в коде ПК на (${item.columns.join(', ')}), в базе — на (${inDb})`);
    }
  }
  for (const item of db) {
    if (!codeByTable.has(item.table)) {
      mismatch.push(`${item.table}: в базе ПК на (${item.columns.join(', ')}), в коде ПК нет`);
    }
  }
  return mismatch;
}

describe('первичный ключ кода и первичный ключ базы — одно и то же (промт КАРМАНА #1335)', () => {
  it('колонки первичного ключа совпадают в коде и в базе', async () => {
    const mismatch = comparePrimaries(codePrimaryKeys(), await dbPrimaryKeys());
    expect(
      mismatch,
      'Первичный ключ кода разошёлся с первичным ключом базы. ПК — единственное ' +
        'ограничение, которое нельзя «добавить потом»: onConflict по колонке без ПК ' +
        'не сработает так, как ожидает код, а db:generate собирает миграцию ИЗ КОДА — ' +
        'то есть расхождение уедет на прод, а не останется в репозитории.',
    ).toEqual([]);
  });

  it('гейт сверяет ПК у всех таблиц, а не вхолостую', async () => {
    const code = codePrimaryKeys();
    const db = await dbPrimaryKeys();
    // Списки не пустые и одинаковой длины: иначе сверка ничего не проверяет,
    // а «зелёный гейт» ничем не отличается от гейта, который не работает.
    expect(code.length, 'в коде не найдено ни одного первичного ключа').toBeGreaterThan(10);
    expect(db.length, 'в базе не найдено ни одного первичного ключа').toBeGreaterThan(10);
    expect(code.length).toBe(db.length);
  });

  it('гейт видит расхождение первичного ключа (негативный контроль)', () => {
    // Сверка обязана видеть расхождение на синтетическом примере: гейт, который
    // ничего не находит, неотличим от гейта, который проверяет и не находит.
    const same = comparePrimaries(
      [{ table: 't', columns: ['a'] }],
      [{ table: 't', columns: ['a'] }],
    );
    expect(same).toEqual([]);

    // Другие колонки — расхождение.
    expect(
      comparePrimaries([{ table: 't', columns: ['a'] }], [{ table: 't', columns: ['b'] }]),
    ).toHaveLength(1);
    // ПК в коде, но нет в базе — расхождение.
    expect(
      comparePrimaries([{ table: 't', columns: ['a'] }], []),
    ).toHaveLength(1);
    // ПК в базе, но нет в коде — расхождение.
    expect(
      comparePrimaries([], [{ table: 't', columns: ['a'] }]),
    ).toHaveLength(1);
  });
});

