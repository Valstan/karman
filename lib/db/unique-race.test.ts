import { describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import { getTableColumns } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { getTableName, isTable } from 'drizzle-orm/table';
import * as schema from '@/lib/db/schema';

/**
 * Подмена БД для поведенческой части гейта: вставка отказывает нарушением
 * уникальности, как это делает Postgres при гонке.
 */
const refs = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock('@/lib/db/client', () => ({
  get db() {
    return refs.current;
  },
}));

/**
 * Гейт «отказ уникального индекса должен ловиться» (промт КАРМАНА #1335).
 *
 * ## Что ловит
 *
 * **1. Предпроверка ≠ гарантия.**
 *
 * «А нет ли уже такой строки?» (SELECT) и сама вставка (INSERT) — две разные
 * операции, и между ними успевает вставить параллельный запрос. Правило
 * проекта записано в `lib/db/pg-error.ts`: предпроверка нужна ради ВНЯТНОГО
 * текста ошибки, а корректность даёт индекс, и его отказ НАДО ловить.
 *
 * Место, где отказ не ловится, выглядит снаружи так, будто сломался Postgres:
 * человек получает 500 и «Application error», хотя база отвела ровно так, как
 * обещала. А владелец в это время видит «ошибка сервера» вместо «этот человек
 * уже в круге» — и не понимает, что произошло.
 *
 * **2. Правило ловли — одно (`isUniqueViolation`).**
 *
 * Разбор ошибки по SQLSTATE живёт в `lib/db/pg-error.ts` и одинаков для всех
 * мест. Копия разбора в другом модуле — та же ловушка, что и копия правила:
 * правка одной не трогает другую.
 *
 * ## Что считается «отказ пойман»
 *
 * Кандидат — функция, которая:
 *
 *  - вставляет в таблицу с уникальным индексом, задавая ВСЕ колонки индекса
 *    (только такая вставка может конфликтовать с ним), и
 *  - делает ПРЕДПРОВЕРКУ по этой же таблице (SELECT из неё) — то есть
 *    сознательно опирается на «такой строки нет».
 *
 * Дальше допустимы три исхода:
 *
 *  - `onConflictDo*` — конфликт гасит сама база;
 *  - `isUniqueViolation` в самой функции — отказ превращается в внятный ответ;
 *  - вызывающий код ловит ошибку целиком (`try/catch` вокруг вызова) — тогда
 *    отказ не уходит наружу, а попадает в отчёт о сбое (как в обходе
 *    ежесуточного забора: один сбойный аккаунт не должен ронять весь обход).
 *
 * Всё остальное — красный гейт: отказ уйдёт наружу 500-кой.
 *
 * ## Границы
 *
 * Область — весь код, который пишет в БД: `lib/services/`, `lib/actions/`,
 * `app/`. Роуты и компоненты в базу не пишут, но вызывают сервисы — и их
 * «try/catch вокруг вызова» тоже считается ловлей.
 */

const ROOT = join(__dirname, '..', '..');
const SCAN_DIRS = ['lib/services', 'lib/actions', 'app'];

/** Уникальный индекс таблицы: имя и колонки (имена ПОЛЕЙ в коде). */
type UniqueIndex = { name: string; columns: string[] };

/** Таблица схемы: имя переменной в коде и её уникальные индексы. */
type SchemaTable = { variable: string; table: string; uniques: UniqueIndex[] };

/** Таблицы с уникальными индексами — по `lib/db/schema.ts`. */
function schemaTables(): SchemaTable[] {
  const out: SchemaTable[] = [];
  for (const [variable, value] of Object.entries(schema)) {
    if (!isTable(value)) continue;
    const config = getTableConfig(value);
    // Имя колонки в индексе — это ИМЯ В БАЗЕ (`user_id`), а вставляемые значения
    // пишутся по имени ПОЛЯ в коде (`userId`). Мост — карта колонок таблицы.
    const byDbName = new Map<string, string>();
    for (const [property, column] of Object.entries(getTableColumns(value))) {
      byDbName.set(column.name, property);
    }
    const uniques: UniqueIndex[] = [];
    for (const index of config.indexes ?? []) {
      if (index.config.unique !== true) continue;
      const columns = index.config.columns
        .map((column) => (column as { name?: string }).name)
        .filter((name): name is string => typeof name === 'string')
        .map((name) => byDbName.get(name) ?? name);
      uniques.push({ name: index.config.name ?? '', columns });
    }
    for (const column of Object.values(config.columns)) {
      if ((column as { isUnique?: boolean }).isUnique !== true) continue;
      uniques.push({ name: '', columns: [byDbName.get(column.name) ?? column.name] });
    }
    if (uniques.length > 0) out.push({ variable, table: config.name, uniques });
  }
  return out;
}

const TABLES = schemaTables();

/** Может ли вставка с такими полями нарушить этот индекс. */
function violatesIndex(unique: UniqueIndex, keys: string[]): boolean {
  if (unique.columns.length === 0) return false;
  return unique.columns.every((column) => keys.includes(column));
}

/** Имена полей, которые задаёт `.values({...})`. */
function propertyKeys(obj: ts.ObjectLiteralExpression): string[] {
  const out: string[] = [];
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
      const name = prop.name;
      if (ts.isIdentifier(name) || ts.isStringLiteral(name)) out.push(name.text);
    }
  }
  return out;
}

/** Вставки внутри функции: переменная таблицы и заданные поля. */
function insertedTables(fn: ts.Node): { variable: string; keys: string[] }[] {
  const out: { variable: string; keys: string[] }[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'insert' &&
      node.arguments.length > 0 &&
      ts.isIdentifier(node.arguments[0]!)
    ) {
      const variable = node.arguments[0]!.text;
      let keys: string[] = [];
      let chain: ts.Node = node;
      while (ts.isPropertyAccessExpression(chain.parent) || ts.isCallExpression(chain.parent)) {
        chain = chain.parent;
        if (
          ts.isCallExpression(chain) &&
          ts.isPropertyAccessExpression(chain.expression) &&
          chain.expression.name.text === 'values' &&
          chain.arguments.length > 0 &&
          ts.isObjectLiteralExpression(chain.arguments[0]!)
        ) {
          keys = propertyKeys(chain.arguments[0]!);
          break;
        }
      }
      out.push({ variable, keys });
    }
    ts.forEachChild(node, visit);
  };
  visit(fn);
  return out;
}

/** Есть ли в функции SELECT из этой таблицы (предпроверка). */
function readsTable(fn: ts.Node, variable: string): boolean {
  let found = false;
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'from' &&
      node.arguments.length > 0 &&
      ts.isIdentifier(node.arguments[0]!) &&
      node.arguments[0]!.text === variable
    ) {
      found = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(fn);
  return found;
}

/** Есть ли в функции разбор отказа уникального индекса. */
function catchesUniqueViolation(fn: ts.Node): boolean {
  let found = false;
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && node.text === 'isUniqueViolation') found = true;
    ts.forEachChild(node, visit);
  };
  visit(fn);
  return found;
}

/** Гасит ли функция конфликт сама (`onConflictDo*`). */
function handlesConflictItself(fn: ts.Node): boolean {
  let found = false;
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text.startsWith('onConflictDo')
    ) {
      found = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(fn);
  return found;
}

/**
 * Держит ли функция замок на строке (`for('update')`).
 *
 * Замок делает предпроверку честной: второй запрос по той же строке ждёт и
 * после ожидания видит уже вставленную строку. Без замка предпроверка — это
 * предположение, и оно ломается гонкой.
 */
function holdsRowLock(fn: ts.Node): boolean {
  let found = false;
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'for' &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0]!) &&
      node.arguments[0]!.text === 'update'
    ) {
      found = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(fn);
  return found;
}

/** Локальные функции файла (объявленные в нём). */
function localFunctionNames(sf: ts.SourceFile): Set<string> {
  const out = new Set<string>();
  for (const statement of sf.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name) out.add(statement.name.text);
  }
  return out;
}

/** Функция, внутри которой стоит вызов. */
function isFunctionLike(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node)
  );
}

/** Имя функции (для отчёта). */
function functionName(node: ts.Node, sf: ts.SourceFile): string {
  if (ts.isFunctionDeclaration(node) && node.name) return node.name.text;
  if (ts.isMethodDeclaration(node) && node.name) return node.name.getText(sf);
  return '(внутри)';
}

/** Разбор импортов файла: локальное имя → путь модуля. */
function importsOf(sf: ts.SourceFile, file: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.importClause) continue;
    const specifier = statement.moduleSpecifier;
    if (!ts.isStringLiteral(specifier)) continue;
    const modulePath = specifier.text;
    const clause = statement.importClause;
    const bindings: ts.ImportClause['namedBindings'] = clause.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        const local = element.name.text;
        const imported = element.propertyName?.text ?? local;
        out.set(local, resolveModule(file, modulePath, imported));
      }
    }
  }
  return out;
}

/** Путь модуля по импорту: '@/…' или относительный. */
function resolveModule(fromFile: string, modulePath: string, imported: string): string {
  if (modulePath.startsWith('@/')) {
    return join(ROOT, modulePath.slice(2), `${imported}.ts`).split(sep).join('/');
  }
  if (modulePath.startsWith('.')) {
    return resolve(dirname(fromFile), modulePath, `${imported}.ts`).split(sep).join('/');
  }
  return '';
}

/** Файлы области гейта. */
function scannedFiles(): string[] {
  const out: string[] = [];
  for (const dir of SCAN_DIRS) {
    const root = join(ROOT, dir);
    const walk = (current: string) => {
      for (const entry of readdirSync(current)) {
        const full = join(current, entry);
        if (statSync(full).isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.endsWith('.ts') || entry.endsWith('.test.ts')) continue;
        out.push(full.split(sep).join('/'));
      }
    };
    walk(root);
  }
  return out;
}

type Violation = {
  file: string;
  line: number;
  function: string;
  table: string;
  index: string;
};

/** Нарушения по всем файлам области гейта. */
function violations(): Violation[] {
  const out: Violation[] = [];
  const files = scannedFiles();

  // Кто пойман вызывающим: вызов функции внутри try/catch — отказ не уходит наружу.
  const guarded = new Set<string>();
  // Кто ловит отказ сам или гасит конфликт сам.
  const selfCaught = new Set<string>();

  const parsed = files.map((file) => {
    const source = readFileSync(file, 'utf8');
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    return { file, sf, imports: importsOf(sf, file), locals: localFunctionNames(sf) };
  });

  for (const { file, sf, imports, locals } of parsed) {
    const rel = relative(ROOT, file).split(sep).join('/');
    // Функции, которые ловят отказ сами или гасят конфликт.
    const visitFn = (node: ts.Node) => {
      if (isFunctionLike(node)) {
        const name = functionName(node, sf);
        if (catchesUniqueViolation(node) || handlesConflictItself(node)) {
          selfCaught.add(`${file}:${name}`);
        }
      }
      ts.forEachChild(node, visitFn);
    };
    visitFn(sf);

    // Вызовы внутри try/catch: вызывающая сторона ловит ошибку целиком.
    const visitTry = (node: ts.Node) => {
      if (ts.isTryStatement(node)) {
        const visitCall = (child: ts.Node) => {
          if (
            ts.isCallExpression(child) &&
            ts.isIdentifier(child.expression) &&
            child.arguments.length > 0
          ) {
            const target = imports.get(child.expression.text);
            if (target) guarded.add(`${target}:${child.expression.text}`);
            // Вызов ЛОКАЛЬНОЙ функции того же файла — тоже «вызывающий ловит».
            if (locals.has(child.expression.text)) {
              guarded.add(`${file}:${child.expression.text}`);
            }
          }
          ts.forEachChild(child, visitCall);
        };
        node.tryBlock.forEachChild(visitCall);
      }
      ts.forEachChild(node, visitTry);
    };
    visitTry(sf);

    // Кандидаты: предпроверка по таблице + вставка в неё.
    const visitCandidate = (node: ts.Node) => {
      if (isFunctionLike(node)) {
        const name = functionName(node, sf);
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        for (const insert of insertedTables(node)) {
          const target = TABLES.find((item) => item.variable === insert.variable);
          if (!target) continue;
          if (!readsTable(node, insert.variable)) continue; // нет предпроверки
          const protectedHere =
            catchesUniqueViolation(node) ||
            handlesConflictItself(node) ||
            holdsRowLock(node) ||
            selfCaught.has(`${file}:${name}`) ||
            guarded.has(`${file}:${name}`);
          if (protectedHere) continue;
          for (const unique of target.uniques) {
            if (!violatesIndex(unique, insert.keys)) continue;
            out.push({
              file: rel,
              line: line + 1,
              function: name,
              table: target.table,
              index: unique.name || '(на колонке)',
            });
          }
        }
      }
      ts.forEachChild(node, visitCandidate);
    };
    visitCandidate(sf);
  }

  return out;
}

describe('отказ уникального индекса должен ловиться (промт КАРМАНА #1335)', () => {
  it('вставка, которая может нарушить уникальный индекс, ловит отказ', () => {
    const found = violations();
    expect(
      found.map((v) => `${v.file}:${v.line} ${v.function} → ${v.table} (${v.index})`),
      'Вставка может нарушить уникальный индекс, но отказ не ловится: ни ' +
        'onConflictDo*, ни isUniqueViolation в этой функции, и ни один вызов этой ' +
        'функции не обёрнут в try/catch. Между предпроверкой «а нет ли уже такой ' +
        'строки?» и вставкой успевает встать параллельный запрос — и тогда ' +
        'человек получает 500 вместо внятного ответа. Лови отказ через ' +
        'isUniqueViolation (lib/db/pg-error.ts).',
    ).toEqual([]);
  });

  it('гейт видит нарушение (негативный контроль)', () => {
    // Гейт, который ничего не находит, неотличим от гейта, который проверяет и
    // не находит: сверка обязана видеть нарушение на синтетическом примере.
    const circle = TABLES.find((item) => item.table === 'circle_member');
    expect(circle, 'в схеме нет circle_member').toBeDefined();
    const index = circle!.uniques[0]!;
    expect(index.columns.length, 'у circle_member нет колонок в уникальном индексе').toBeGreaterThan(1);

    // Вставка, задающая ВСЕ колонки индекса, — конфликт возможен.
    expect(violatesIndex(index, [...index.columns])).toBe(true);
    // Вставка, задающая лишь часть колонок, — конфликт НЕ возможен.
    expect(violatesIndex(index, index.columns.slice(0, 1))).toBe(false);
    // Совсем другие поля — тоже не конфликт.
    expect(violatesIndex(index, ['совсем', 'другие'])).toBe(false);
  });

  it('область гейта — код, пишущий в БД, и она не пустая', () => {
    expect(TABLES.length, 'в схеме не найдено таблиц с уникальными индексами').toBeGreaterThan(5);
    expect(SCAN_DIRS.length).toBeGreaterThan(1);
    expect(scannedFiles().length, 'область гейта пуста').toBeGreaterThan(10);
  });
});

/**
 * Поведенческая часть: отказ индекса должен давать ВНЯТНЫЙ ответ.
 *
 * Структурная проверка выше говорит «здесь ловят отказ». Эта говорит «ловят
 * ПРАВИЛЬНО»: человек получает внятный текст, а не 500.
 *
 * Подмена БД: SELECT отдаёт заданные строки, INSERT отказывает нарушением
 * уникальности (`23505` в `cause` — так оборачивает ошибку драйвера drizzle).
 */
function uniqueViolation(): Error {
  const error = new Error('duplicate key value violates unique constraint');
  return Object.assign(error, { cause: { code: '23505' } });
}

/** Подмена БД: строки по таблицам + вставка, которая всегда отказывает. */
function failingDb(rows: Record<string, unknown[]>) {
  const rejecting = {
    returning: () => rejecting,
    then: (_resolve: unknown, reject: (reason: unknown) => void) => reject(uniqueViolation()),
  };
  // Цепочка запроса: и `.limit(1)`, и голый `await` после `.where(...)` — в
  // проекте оба вида есть, и подмена обязана отдавать строки в обоих.
  const chain = (getRows: () => unknown[]) => {
    const built: Record<string, unknown> = {
      limit: async () => getRows(),
      where: () => built,
      orderBy: () => built,
      for: () => built,
      then: (resolve: (value: unknown) => void) => resolve(getRows()),
    };
    return built;
  };
  return {
    select: () => ({
      from: (table: unknown) => chain(() => rows[getTableName(table as never)] ?? []),
    }),
    insert: () => ({ values: () => rejecting }),
    update: () => ({ set: () => chain(() => []) }),
  };
}

describe('отказ индекса даёт внятный ответ, а не 500 (промт КАРМАНА #1335)', () => {
  it('приглашение в круг: «человек уже в круге», а не ошибка сервера', async () => {
    const { inviteToCircle } = await import('@/lib/services/circle');
    refs.current = failingDb({
      circle: [{ id: 1 }],
      auth_user: [{ id: 7, isActive: true }],
      circle_member: [],
    });
    const result = await inviteToCircle(
      { id: 1, username: 'owner', isSuperuser: true, isActive: true } as never,
      1,
      'guest',
    );
    expect(result).toEqual({ ok: false, error: 'Этот человек уже участвует в круге' });
  });

  it('связь в древе: «связь уже есть», а не ошибка сервера', async () => {
    const { addFamilyRelation } = await import('@/lib/services/family');
    refs.current = failingDb({ family_person: [{ id: 2 }, { id: 3 }], family_relation: [] });
    const result = await addFamilyRelation(
      { id: 1, username: 'owner', isSuperuser: true, isActive: true } as never,
      { kind: 'parent', fromId: 2, toId: 3, note: '' },
    );
    expect(result).toBe('exists');
  });

  it('аккаунт по приглашению: «логин уже занят», а не ошибка сервера', async () => {
    const { createAccount } = await import('@/lib/services/users');
    refs.current = failingDb({ auth_user: [] });
    const result = await createAccount(
      { id: 1, username: 'owner', isSuperuser: true, isActive: true } as never,
      { username: 'guest', email: '', firstName: '', lastName: '' },
    );
    expect(result).toEqual({ ok: false, error: 'Логин «guest» уже занят' });
  });
});
