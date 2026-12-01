import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { getTableColumns } from 'drizzle-orm';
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
 *
 * **Чего гейт НЕ проверяет** — типы колонок (точность numeric, длина
 * varchar, int4 против int8). Расхождение там есть (см.
 * `docs/PENDING_FOLLOWUPS.md`), и оно безобидно для приложения: Drizzle
 * приводит значение сам, а данные приложение пишет в пределах объявленных
 * длин. Проверка типов — отдельная задача: она требует ПЕРЕСОЗДАНИЯ локальной
 * БД и правки `bootstrap.sql` по каждой колонке, а не починки одной строки.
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
