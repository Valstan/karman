import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import { idValue } from '@/lib/validation/common';
import type { SessionUser } from '@/lib/auth/rbac';

/**
 * Гейт правила «id из клиента» (промт КАРМАНА #557).
 *
 * ## Что ловит
 *
 * Server Action зовут POST'ом по собственному идентификатору из чужого
 * браузера, поэтому её аргументы — ввод клиента, а не доверенные данные.
 * Тип `id: number` в TypeScript — обещание компилятору, а не проверка: в
 * рантайме туда приходит что угодно.
 *
 * До правки в действиях проверки не было вовсе: нечисловой id доходил до
 * SQL-предиката и ронял запрос ошибкой Postgres («invalid input syntax for
 * type bigint») вместо внятного отказа. Правило «положительный целый id»
 * при этом было написано в проекте в сорока с лишнем местах — в схемах, в
 * роутах, — и не было написано там, где вход приходит от человека.
 *
 * ## Три свойства
 *
 * 1. **Правило одно и строгое.** `idValue()` принимает число или его
 *    строковую запись; `true`, `null`, массив и объект — отказ (под
 *    `z.coerce.number()` из мусора получался id).
 * 2. **Проверка стоит везде, где id приходит от клиента.** Действие с
 *    параметром-идентификатором обязано звать `idValue()`.
 * 3. **Поведение прежнее для правильного id.** Проверка стоит ДО записи и
 *    не меняет ни контракт действия, ни его успешный исход.
 */

const refs = vi.hoisted(() => ({ current: undefined as TestDb | undefined }));
vi.mock('@/lib/db/client', () => ({
  get db() {
    return refs.current;
  },
}));

const OWNER: SessionUser = {
  id: 1,
  username: 'admin',
  email: 'admin@example.com',
  firstName: 'Владелец',
  lastName: '',
  isSuperuser: true,
};

vi.mock('@/lib/actions/_internal', () => ({
  currentUserOrNull: async () => OWNER,
  revalidateAll: () => {},
  requireSecretsAccess: async () => ({ user: OWNER, error: null }),
}));

let pg: PGlite | undefined;

/** Модули действий — только те, что помечены `'use server'`. */
function actionModules(): { file: string; source: string }[] {
  const dir = join(__dirname, '..', '..', 'lib', 'actions');
  return readdirSync(dir)
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    .map((name) => ({ file: name, source: readFileSync(join(dir, name), 'utf8') }))
    .filter((mod) => mod.source.trimStart().startsWith("'use server'"));
}

/** Параметры экспортированной async-функции + её тело. */
type ActionFn = { name: string; params: string; body: string };

function exportedActions(source: string): ActionFn[] {
  const out: ActionFn[] = [];
  const re = /^export\s+async\s+function\s+(\w+)\s*\(/gm;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    const name = match[1] ?? '';
    const open = source.indexOf('(', match.index);
    let depth = 0;
    let close = open;
    for (let i = open; i < source.length; i += 1) {
      if (source[i] === '(') depth += 1;
      else if (source[i] === ')') {
        depth -= 1;
        if (depth === 0) {
          close = i;
          break;
        }
      }
    }
    const params = source.slice(open + 1, close);
    const next = re.exec(source);
    re.lastIndex = next ? next.index : source.length;
    const body = source.slice(close + 1, re.lastIndex);
    out.push({ name, params, body });
  }
  return out;
}

/** Параметр-идентификатор: имя заканчивается на `Id`/`id`, тип — число. */
function clientIdParams(params: string): string[] {
  const found: string[] = [];
  for (const raw of params.split(',')) {
    const param = raw.trim();
    if (!param) continue;
    const m = /^(\w+)(\??)\s*:\s*(.+)$/.exec(param);
    if (!m) continue;
    const name = m[1] ?? '';
    const type = (m[3] ?? '').trim();
    if (!/(^|[a-z])Id$/.test(name) && name !== 'id') continue;
    if (!/^number\b/.test(type)) continue;
    found.push(name);
  }
  return found;
}

describe('правило «id из клиента» — одно и строгое', () => {
  it('принимает число и его строковую запись', () => {
    expect(idValue().safeParse(5).success).toBe(true);
    expect(idValue().safeParse('5').success).toBe(true);
    expect(idValue().safeParse(' 5 ').success).toBe(true);
  });

  it('отвергает всё, что не положительное целое', () => {
    for (const bad of ['abc', '', ' ', '5.5', 0, -1, 5.5, null, undefined, true, [], ['5'], {}]) {
      expect(idValue().safeParse(bad).success, `принят мусор: ${JSON.stringify(bad)}`).toBe(false);
    }
  });

  it('сообщение правила — по-русски, а не «Invalid input»', () => {
    const parsed = idValue().safeParse('abc');
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.message).toBe('Некорректный id');
  });
});

describe('действия: id из клиента проверяется до записи', () => {
  it('у каждого действия с параметром-идентификатором есть проверка', () => {
    const offenders: string[] = [];
    for (const mod of actionModules()) {
      for (const action of exportedActions(mod.source)) {
        const ids = clientIdParams(action.params);
        if (ids.length === 0) continue;
        if (!action.body.includes('idValue(')) {
          offenders.push(`${mod.file} → ${action.name}(${ids.join(', ')})`);
        }
      }
    }
    expect(offenders, 'действия с клиентским id без проверки').toEqual([]);
  });

  it('гейт ловит забытую проверку (негативный контроль)', () => {
    const synthetic = [
      "'use server';",
      'export async function goodAction(id: number) {',
      '  const parsedId = idValue().safeParse(id);',
      '  if (!parsedId.success) return { ok: false };',
      '  return { ok: true };',
      '}',
      'export async function forgottenAction(id: number) {',
      '  await writeIt(id);',
      '  return { ok: true };',
      '}',
    ].join('\n');
    const offenders = exportedActions(synthetic)
      .filter((action) => clientIdParams(action.params).length > 0)
      .filter((action) => !action.body.includes('idValue('))
      .map((action) => action.name);
    expect(offenders).toEqual(['forgottenAction']);
  });
});

describe('действие с мусорным id отвечает, а не роняет запрос', () => {
  beforeEach(async () => {
    const t = await createTestDb();
    pg = t.pg;
    refs.current = t.db;
  });

  afterEach(async () => {
    await pg?.close();
    refs.current = undefined;
  });

  it('удаление документа: нечисловой id — внятный отказ, а не ошибка Postgres', async () => {
    const { deleteDocumentAction } = await import('@/lib/actions/documents');
    const result = await deleteDocumentAction('abc' as unknown as number);
    expect(result).toEqual({ ok: false, error: 'Некорректный id' });
  });

  it('удаление платежа: то же самое', async () => {
    const { deletePaymentAction } = await import('@/lib/actions/payments');
    const result = await deletePaymentAction('abc' as unknown as number);
    expect(result).toEqual({ ok: false, error: 'Некорректный id' });
  });

  it('правильный id ведёт себя как раньше: «не найдено», а не «некорректный id»', async () => {
    const { deleteDocumentAction } = await import('@/lib/actions/documents');
    const result = await deleteDocumentAction(999_999);
    expect(result).toEqual({ ok: false, error: 'Документ не найден' });
  });
});
