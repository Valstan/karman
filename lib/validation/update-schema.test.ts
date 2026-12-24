import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { z } from 'zod';
import { accountCreateSchema, accountUpdateSchema } from './account';
import { bankCreateSchema, bankUpdateSchema } from './bank';
import { creditCreateSchema, creditUpdateSchema } from './credit';
import { documentCreateSchema, documentUpdateSchema } from './document';
import { familyPersonSchema, familyPersonUpdateSchema } from './family';
import { paymentCreateSchema, paymentUpdateSchema } from './payment';
import { reminderCreateSchema, reminderUpdateSchema } from './reminder';
import {
  secretCardCreateSchema,
  secretCardUpdateSchema,
  secretProjectCreateSchema,
  secretProjectUpdateSchema,
} from './secret';

/**
 * Гейт «не передали ≠ стёрли» на весь слой валидации (промт КАРМАНА #1290).
 *
 * ## Что ловит
 *
 * **1. Схема правки не наследует умолчания схемы создания.**
 *
 * Умолчание — решение конкретной схемы, а не свойство поля:
 *
 * - **создание**: «нового человека заводят пустым» — умолчание уместно;
 * - **правка**: «не передали» ≠ «стёрли» — умолчание ЗАТИРАЕТ.
 *
 * В Zod v4 наследование схемы умолчаний НЕ снимает: `.partial()`,
 * `.extend()` и `.omit()` оставляют `.default()` на месте, и отсутствующий ключ
 * приходит ГОТОВЫМ значением (замерено на zod 4.6.7). Правка кредита это уже
 * пережила (промт КАРМАНА #964), правка напоминания — тоже (#1140), а древо
 * семьи обход не нашёл: его схема правки переиспользовала схему СОЗДАНИЯ, и
 * правка с неполным телом затирала человека целиком — вместе с флагом «это я»
 * (точка отсчёта родства).
 *
 * **2. Отсутствующий ключ остаётся отсутствующим (следствие, а не форма).**
 *
 * Первая проверка — про МЕХАНИЗМ (как схема построена). Вторая — про
 * СЛЕДСТВИЕ (что получилось на выходе). Обе нужны: гейт, который смотрит только
 * на форму, выдаёт ложную санкцию «проблемы нет» — это ровно тот класс, что
 * описан в письме мозга от 04.12 («гейт может быть верным по области и при этом
 * сверять форму вместо гарантий»).
 *
 * ## Почему гейт и структурный, и поведенческий
 *
 * Структурная часть обходит ВСЕ файлы `lib/validation/` и находит объявления
 * `*UpdateSchema` по исходнику — то есть новая схема правки попадает под
 * проверку сразу, без правки этого файла. Поведенческая часть проверяет
 * живые схемы по списку: для неё нужен минимальный валидный вход каждой
 * схемы, а он у каждой свой.
 *
 * ## Что НЕ ловит
 *
 * **Закреплённые решением владельца исключения.** Их ровно два, и оба записаны
 * в `docs/PENDING_FOLLOWUPS.md`:
 *
 * - `documentUpdateSchema` — правка документа затирает поля (миграция решения
 *   владельца, поведение держит гейт `lib/validation/form-boolean.test.ts`);
 * - флаги доставки в правке напоминания (`silent`, `businessDaysOnly`,
 *   `quietEnabled`) — то же решение, тот же бэклог.
 *
 * Исключения объявлены ЯВНО и с причиной: гейт, который не видит исключение,
 * не увидит и новую копию правила рядом с ним.
 */
const ROOT = join(__dirname, '..', '..');
const VALIDATION_DIR = join(ROOT, 'lib', 'validation');

/**
 * Ключи правки, которые по решению владельца остаются с умолчанием.
 *
 * Список — поимённо, с указанием, чьё это решение: иначе «исключение» молча
 * разрастается и гейт перестаёт быть гейтом.
 */
const OWNER_PINNED: Record<string, string[]> = {
  // docs/PENDING_FOLLOWUPS.md — «Флаги доставки в правке напоминания — решение владельца»
  reminderUpdateSchema: ['silent', 'businessDaysOnly', 'quietEnabled'],
};

/**
 * Схемы правки, поведение которых закреплено решением владельца целиком.
 *
 * Их исключение из ПОВЕДЕНЧЕСКОЙ проверки — тоже решение владельца: см.
 * `docs/PENDING_FOLLOWUPS.md` — «Схема правки документа затирает поля — решение
 * владельца».
 */
const OWNER_PINNED_SCHEMAS = new Set(['documentUpdateSchema']);

/** Схемы правки с минимальным валидным входом — для поведенческой проверки. */
const UPDATE_SCHEMAS: { name: string; schema: z.ZodType; input: Record<string, unknown> }[] = [
  { name: 'accountUpdateSchema', schema: accountUpdateSchema, input: { id: 1 } },
  { name: 'bankUpdateSchema', schema: bankUpdateSchema, input: { id: 1 } },
  { name: 'creditUpdateSchema', schema: creditUpdateSchema, input: { id: 1 } },
  {
    name: 'familyPersonUpdateSchema',
    schema: familyPersonUpdateSchema,
    input: { id: 1, person: { lastName: 'Иванов' } },
  },
  { name: 'paymentUpdateSchema', schema: paymentUpdateSchema, input: { id: 1 } },
  { name: 'reminderUpdateSchema', schema: reminderUpdateSchema, input: { id: 1, title: 'Вспомнить' } },
  {
    name: 'secretProjectUpdateSchema',
    schema: secretProjectUpdateSchema,
    input: { id: 1, name: 'Комната', slug: 'komnata' },
  },
  { name: 'secretCardUpdateSchema', schema: secretCardUpdateSchema, input: { id: 1, title: 'Карточка' } },
];

/** Исходники слоя валидации — без тестов. */
function validationSources(): { file: string; source: string }[] {
  const out: { file: string; source: string }[] = [];
  for (const entry of readdirSync(VALIDATION_DIR)) {
    if (!entry.endsWith('.ts') || entry.endsWith('.test.ts')) continue;
    const full = join(VALIDATION_DIR, entry);
    out.push({
      file: relative(ROOT, full).split(sep).join('/'),
      source: readFileSync(full, 'utf8'),
    });
  }
  return out;
}

/**
 * Текст объявления схемы: от `export const <имя>` до следующего объявления.
 *
 * По объявлению, а не по файлу целиком: иначе в чужой схеме рядом видна была бы
 * ссылка на схему создания, которой у правки нет.
 */
function declarationChunk(source: string, name: string): string | null {
  const marker = `export const ${name}`;
  const at = source.indexOf(marker);
  if (at < 0) return null;
  const rest = source.slice(at + marker.length);
  const next = rest.search(/\nexport (const|type|function|class)\b/);
  return next < 0 ? rest : rest.slice(0, next);
}

/** Имена `*Schema`, упомянутые в тексте. */
function schemaNamesIn(text: string): string[] {
  return [...text.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*Schema)\b/g)].map((match) => match[1]!);
}

/**
 * Имена схем ПРАВКИ, объявленных в файле — без повторов.
 *
 * Имя схемы встречается в файле дважды: в объявлении (`export const …`) и в
 * типе (`export type … = z.infer<typeof …>`) — и без снятия повторов одна
 * схема давала бы две одинаковые претензии.
 */
function updateSchemaNames(source: string): string[] {
  return [...new Set(schemaNamesIn(source).filter((name) => name.endsWith('UpdateSchema')))];
}

/**
 * Ключи, которых НЕ было во входе, — по всему дереву выхода.
 *
 * Рекурсивно: у человека в древе семьи поля лежат во вложенном объекте
 * `person`, и «лишний» ключ там — тоже затирание.
 */
function materializedKeys(input: unknown, output: unknown, path = ''): string[] {
  if (output === null || typeof output !== 'object' || Array.isArray(output)) return [];
  const out: string[] = [];
  for (const [key, value] of Object.entries(output)) {
    const source = input !== null && typeof input === 'object' ? (input as Record<string, unknown>)[key] : undefined;
    if (source === undefined) {
      out.push(`${path}${key}`);
      continue;
    }
    out.push(...materializedKeys(source, value, `${path}${key}.`));
  }
  return out;
}

/** Разобранный вход: гейт проверяет РЕЗУЛЬТАТ разбора, а не принятие входа. */
function parsed<T>(result: { success: true; data: T } | { success: false; error: { issues: unknown[] } }) {
  if (!result.success) {
    throw new Error(`вход не принят: ${JSON.stringify(result.error.issues)}`);
  }
  return result.data;
}

describe('схема правки не наследует умолчания схемы создания', () => {
  const sources = validationSources();

  it('ни одна схема правки не ссылается на схему создания', () => {
    const violations: string[] = [];
    for (const mod of sources) {
      for (const name of updateSchemaNames(mod.source)) {
        if (OWNER_PINNED_SCHEMAS.has(name)) continue;
        const chunk = declarationChunk(mod.source, name);
        if (chunk === null) continue;
        const foreign = schemaNamesIn(chunk).filter((referenced) => referenced !== name);
        for (const referenced of new Set(foreign)) {
          violations.push(
            `${mod.file}: ${name} ссылается на ${referenced} — схема правки унаследует ` +
              'её умолчания, а «не передали» ≠ «стёрли». Пиши поля правки явно.',
          );
        }
      }
    }
    expect(
      violations,
      'Схема правки построена производной от схемы создания. В Zod v4 наследование ' +
        'не снимает .default(): отсутствующий ключ приходит готовым, и правка затирает ' +
        'поле, которого в запросе не было.',
    ).toEqual([]);
  });

  it('в проекте есть схемы правки — гейт не проверяет вхолостую', () => {
    const found = sources.flatMap((mod) => updateSchemaNames(mod.source));
    expect(found.length, 'гейт не нашёл ни одной схемы правки — он ничего не проверяет').toBeGreaterThan(3);
  });
});

describe('набор полей создания и правки совпадает', () => {
  /**
   * Схемы правки пишутся ПОИМЕННО (см. `creditUpdateSchema`,
   * `reminderUpdateSchema`) — значит, список полей в них живёт второй раз, и
   * две копии могут разойтись молча: поле, добавленное в создание, в правку не
   * попадёт — и правка его не сможет поставить.
   *
   * Поэтому наборы сверяются: расхождение — красный гейт.
   */
  it('древо семьи: у человека набор полей правки — тот же, что у создания', () => {
    const create = Object.keys(familyPersonSchema.shape).sort();
    const update = Object.keys(familyPersonUpdateSchema.shape.person.shape).sort();
    expect(update, 'поля человека в правке и в создании разошлись').toEqual(create);
  });

  /** Разница наборов полей с учётом объявленных исключений. */
  function fieldSetDiff(
    createKeys: string[],
    updateKeys: string[],
    missingAllowed: string[] = [],
    extraAllowed: string[] = [],
  ): { missing: string[]; extra: string[] } {
    return {
      missing: createKeys.filter(
        (key) => !updateKeys.includes(key) && !missingAllowed.includes(key),
      ),
      extra: updateKeys.filter(
        (key) => !createKeys.includes(key) && !extraAllowed.includes(key),
      ),
    };
  }

  /**
   * Остальные домены. `id` — обязательное поле правки, в создании его нет;
   * сравниваем без него. Различия, которые законны по смыслу, объявлены
   * поимённо и с причиной — иначе исключение разрастётся и гейт перестанет
   * быть гейтом.
   */
  const pairs: {
    createName: string;
    updateName: string;
    create: { shape: Record<string, unknown> };
    update: { shape: Record<string, unknown> };
    /** Поля создания, которых в правке нет намеренно. */
    missingInUpdate?: string[];
    /** Поля правки, которых нет в создании намеренно. */
    extraInUpdate?: string[];
  }[] = [
    // Проект аккаунта назначается позже, правкой, а не при создании.
    { createName: 'accountCreateSchema', updateName: 'accountUpdateSchema', create: accountCreateSchema, update: accountUpdateSchema, extraInUpdate: ['projectId'] },
    { createName: 'bankCreateSchema', updateName: 'bankUpdateSchema', create: bankCreateSchema, update: bankUpdateSchema },
    // Флаг «сгенерировать график» — действие создания, в правке ему не место.
    { createName: 'creditCreateSchema', updateName: 'creditUpdateSchema', create: creditCreateSchema, update: creditUpdateSchema, missingInUpdate: ['generateSchedule'] },
    // Документ: правка наследует создание по решению владельца; набор полей тот же.
    { createName: 'documentCreateSchema', updateName: 'documentUpdateSchema', create: documentCreateSchema, update: documentUpdateSchema },
    // Владение кредитом задаётся при создании платежа.
    { createName: 'paymentCreateSchema', updateName: 'paymentUpdateSchema', create: paymentCreateSchema, update: paymentUpdateSchema, missingInUpdate: ['creditId'] },
    { createName: 'reminderCreateSchema', updateName: 'reminderUpdateSchema', create: reminderCreateSchema, update: reminderUpdateSchema },
    { createName: 'secretProjectCreateSchema', updateName: 'secretProjectUpdateSchema', create: secretProjectCreateSchema, update: secretProjectUpdateSchema },
    // Комната карточки задаётся при создании.
    { createName: 'secretCardCreateSchema', updateName: 'secretCardUpdateSchema', create: secretCardCreateSchema, update: secretCardUpdateSchema, missingInUpdate: ['projectId'] },
  ];

  for (const pair of pairs) {
    it(`${pair.createName} → ${pair.updateName}: наборы полей сходятся`, () => {
      const create = Object.keys(pair.create.shape).sort();
      const update = Object.keys(pair.update.shape)
        .filter((key) => key !== 'id')
        .sort();
      const { missing, extra } = fieldSetDiff(
        create,
        update,
        pair.missingInUpdate,
        pair.extraInUpdate,
      );
      expect(missing, `${pair.updateName}: поля создания потеряны в правке`).toEqual([]);
      expect(extra, `${pair.updateName}: в правке появились поля, которых нет в создании`).toEqual([]);
    });

    it(`${pair.createName} → ${pair.updateName}: объявленные исключения не пустеют`, () => {
      const create = new Set(Object.keys(pair.create.shape));
      const update = new Set(Object.keys(pair.update.shape));
      for (const key of pair.missingInUpdate ?? []) {
        expect(create.has(key), `${pair.createName}.${key}: исключение «нет в правке» устарело`).toBe(true);
        expect(update.has(key), `${pair.updateName}.${key}: исключение «нет в правке» устарело`).toBe(false);
      }
      for (const key of pair.extraInUpdate ?? []) {
        expect(create.has(key), `${pair.createName}.${key}: исключение «только в правке» устарело`).toBe(false);
        expect(update.has(key), `${pair.updateName}.${key}: исключение «только в правке» устарело`).toBe(true);
      }
    });
  }

  it('гейт видит расхождение наборов полей (негативный контроль)', () => {
    expect(fieldSetDiff(['a', 'b'], ['a'])).toEqual({ missing: ['b'], extra: [] });
    expect(fieldSetDiff(['a'], ['a', 'b'])).toEqual({ missing: [], extra: ['b'] });
    expect(fieldSetDiff(['a', 'b'], ['a'], ['b'])).toEqual({ missing: [], extra: [] });
  });
});

describe('правка не материализует умолчаний: «не передали» ≠ «стёрли»', () => {
  for (const { name, schema, input } of UPDATE_SCHEMAS) {
    it(`${name}: в выходе нет ключа, которого не было во входе`, () => {
      const data = parsed(schema.safeParse(input));
      const pinned = OWNER_PINNED[name] ?? [];
      const extra = materializedKeys(input, data).filter(
        (key) => !pinned.includes(key.split('.')[0]!),
      );
      expect(
        extra,
        `${name}: правка материализовала ключ(и), которых в запросе не было — ` +
          '«не передали» значит «не трогай», а не «стёрли».',
      ).toEqual([]);
    });
  }

  it('закреплённые решением владельца ключи — исключение, и оно не пустее', () => {
    // Исключение, которое ничего не описывает, — это тихая дыра: гейт перестаёт
    // видеть и новую копию правила рядом с ним.
    const data = parsed(reminderUpdateSchema.safeParse({ id: 1, title: 'Вспомнить' }));
    for (const key of OWNER_PINNED['reminderUpdateSchema'] ?? []) {
      expect(
        Object.prototype.hasOwnProperty.call(data, key),
        `ключ «${key}» закреплён решением владельца и остаётся в правке`,
      ).toBe(true);
    }
  });

  it('гейт видит материализацию (негативный контроль)', () => {
    // Схема с умолчанием — ровно то, что гейт обязан поймать.
    const withDefault = z.object({ id: z.number(), title: z.string().default('') });
    const data = parsed(withDefault.safeParse({ id: 1 }));
    expect(materializedKeys({ id: 1 }, data)).toEqual(['title']);
  });
});
