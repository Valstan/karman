import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { formBoolean } from './common';
import { documentCreateSchema, documentUpdateSchema } from './document';
import { creditCreateSchema } from './credit';
import { familyPersonSchema } from './family';
import { reminderCreateSchema, reminderUpdateSchema } from './reminder';
import { secretTokenCreateSchema } from './secret';

/**
 * Гейт разбора булева флага из формы (промт КАРМАНА #539).
 *
 * ## Что он держит
 *
 * **1. Правило разбора — одно на проект.** Флаг из формы разбирается общим
 * `formBoolean` (`lib/validation/common.ts`). Под `z.coerce.boolean()` лежит
 * обычный `Boolean(v)`, а он непустую строку считает истиной: `'false'` и `'0'`
 * дают `true`. Правило, о котором сам проект написал «право доступа не должно
 * зависеть от того, чем нарисовано поле», было заведено для ОДНОГО поля
 * (`canWrite` в vault) и осталось в своём файле — остальные шесть флагов
 * продолжали разбираться по-старому.
 *
 * **2. Строка 'false' значит «нет».** Проверяется на каждом поле, которое этим
 * правилом пользуется: `isActive` документа, `generateSchedule` кредита,
 * `isSelf` человека древа, `silent` / `businessDaysOnly` / `quietEnabled`
 * напоминания, `canWrite` токена.
 *
 * **3. Копии сломанного правила в проекте нет.** `z.coerce.boolean()` больше не
 * встречается нигде: новая копия правила — это снова расхождение между
 * копиями, и ловить его должен гейт, а не читатель.
 *
 * ## Что он НЕ держит
 *
 * `accountStateSchema.isActive` (`lib/validation/auth.ts`) — там флаг СТРОГИЙ
 * (`z.boolean()`), и это другой контракт: ключ обязателен, строка отвергается.
 * Своим гейтом это закреплено (`lib/validation/auth.test.ts`), и сводить его с
 * мягким разбором формы нельзя — это ослабило бы проверку.
 *
 * ## Про числа
 *
 * Общее правило принимает `boolean` и строку — ровно как то, что уже было
 * заведено для `canWrite`. Число (`0`, `1`) раньше молча приводилось к флагу, а
 * теперь отвергается: ни один вызывающий не присылает флаг числом (все эти
 * поля рисуются галочкой и React Hook Form отдаёт настоящий boolean), а молча
 * угадывать «0 — это false» значит снова завести место, где одно и то же
 * читается по-разному.
 */

const ROOT = join(__dirname, '..', '..');

/** Каталоги, где ищем копии разбора флага. */
const SCAN_DIRS = ['lib', 'app', 'components'];

/** Минимально валидные входы — чтобы кейс ловил разбор флага, а не валидацию. */
const VALID_DOCUMENT = { title: 'Паспорт' };
const VALID_CREDIT = {
  bankId: 1,
  amount: '100000',
  interestRate: '12',
  monthlyPayment: '9000',
  startDate: '2026-01-01',
  termMonths: 12,
};
const VALID_PERSON = { firstName: 'Иван' };
const VALID_REMINDER = { title: 'Вспомнить', at: '2026-12-03T09:00' };
const VALID_TOKEN = { projectId: 1, name: 'токен' };

/** Разобранный вход: гейт проверяет РЕЗУЛЬТАТ разбора, а не принятие входа. */
function parsed<T>(result: { success: true; data: T } | { success: false; error: { issues: unknown[] } }) {
  if (!result.success) {
    throw new Error(`вход не принят: ${JSON.stringify(result.error.issues)}`);
  }
  return result.data;
}

describe('formBoolean — общее правило разбора флага', () => {
  it('настоящий boolean проходит как есть', () => {
    expect(formBoolean.parse(true)).toBe(true);
    expect(formBoolean.parse(false)).toBe(false);
  });

  it('строка разбирается по смыслу, а не по наличию', () => {
    expect(formBoolean.parse('true')).toBe(true);
    expect(formBoolean.parse('TRUE')).toBe(true);
    expect(formBoolean.parse(' true ')).toBe(true);
    expect(formBoolean.parse('on')).toBe(true);
    expect(formBoolean.parse('1')).toBe(true);
    expect(formBoolean.parse('yes')).toBe(true);
  });

  it('строка «нет» — это «нет», а не «да»', () => {
    // Ровно тот случай, ради которого правило и заведено.
    expect(formBoolean.parse('false')).toBe(false);
    expect(formBoolean.parse('FALSE')).toBe(false);
    expect(formBoolean.parse('0')).toBe(false);
    expect(formBoolean.parse('off')).toBe(false);
    expect(formBoolean.parse('no')).toBe(false);
    expect(formBoolean.parse('')).toBe(false);
  });

  it('отсутствующий флаг — ложь', () => {
    expect(formBoolean.parse(undefined)).toBe(false);
  });
});

describe('флаги схем: строка «false» остаётся «нет»', () => {
  it('документ: isActive', () => {
    const data = parsed(documentCreateSchema.safeParse({ ...VALID_DOCUMENT, isActive: 'false' }));
    expect(data.isActive).toBe(false);
  });

  it('кредит: generateSchedule', () => {
    const data = parsed(creditCreateSchema.safeParse({ ...VALID_CREDIT, generateSchedule: 'false' }));
    expect(data.generateSchedule).toBe(false);
  });

  it('древо семьи: isSelf (точка отсчёта родства)', () => {
    const data = parsed(familyPersonSchema.safeParse({ ...VALID_PERSON, isSelf: 'false' }));
    expect(data.isSelf).toBe(false);
  });

  it('напоминание: silent, businessDaysOnly, quietEnabled', () => {
    const data = parsed(
      reminderCreateSchema.safeParse({
        ...VALID_REMINDER,
        silent: 'false',
        businessDaysOnly: 'false',
        quietEnabled: 'false',
      }),
    );
    expect(data.silent).toBe(false);
    expect(data.businessDaysOnly).toBe(false);
    expect(data.quietEnabled).toBe(false);
  });

  it('vault: canWrite (право писать в комнату) — регресс правки, что уже была', () => {
    const data = parsed(secretTokenCreateSchema.safeParse({ ...VALID_TOKEN, canWrite: 'false' }));
    expect(data.canWrite).toBe(false);
  });
});

describe('флаги схем: настоящий boolean из галочки не сломан', () => {
  it('каждое поле по-прежнему принимает true/false', () => {
    expect(parsed(documentCreateSchema.safeParse({ ...VALID_DOCUMENT, isActive: true })).isActive).toBe(true);
    expect(parsed(documentCreateSchema.safeParse({ ...VALID_DOCUMENT, isActive: false })).isActive).toBe(false);
    expect(parsed(creditCreateSchema.safeParse({ ...VALID_CREDIT, generateSchedule: false })).generateSchedule).toBe(false);
    expect(parsed(familyPersonSchema.safeParse({ ...VALID_PERSON, isSelf: true })).isSelf).toBe(true);
    expect(parsed(reminderCreateSchema.safeParse({ ...VALID_REMINDER, silent: true })).silent).toBe(true);
    expect(parsed(secretTokenCreateSchema.safeParse({ ...VALID_TOKEN, canWrite: true })).canWrite).toBe(true);
  });
});

describe('флаги схем: умолчания сохранены', () => {
  it('isActive документа по умолчанию — «действующий»', () => {
    expect(parsed(documentCreateSchema.safeParse(VALID_DOCUMENT)).isActive).toBe(true);
  });

  it('generateSchedule кредита по умолчанию — «да»', () => {
    expect(parsed(creditCreateSchema.safeParse(VALID_CREDIT)).generateSchedule).toBe(true);
  });

  it('isSelf человека по умолчанию — «нет»', () => {
    expect(parsed(familyPersonSchema.safeParse(VALID_PERSON)).isSelf).toBe(false);
  });

  it('флаги напоминания по умолчанию — «нет»', () => {
    const data = parsed(reminderCreateSchema.safeParse(VALID_REMINDER));
    expect(data.silent).toBe(false);
    expect(data.businessDaysOnly).toBe(false);
    expect(data.quietEnabled).toBe(false);
  });

  it('canWrite токена по умолчанию — «нет» (read-only)', () => {
    expect(parsed(secretTokenCreateSchema.safeParse(VALID_TOKEN)).canWrite).toBe(false);
  });
});

describe('флаги схем правки: поведение прежнее', () => {
  it('правка документа без isActive берёт умолчание — как и раньше', () => {
    // `.partial()` в Zod v4 НЕ снимает `.default()` у поля: отсутствующий ключ
    // даёт умолчание. Это поведение было до правки и осталось после неё —
    // гейт держит именно его, чтобы сведение правила ничего не сломало.
    const data = parsed(documentUpdateSchema.safeParse({ id: 1, title: 'Паспорт' }));
    expect(data.isActive).toBe(true);
  });

  it('правка документа с isActive="false" выключает документ', () => {
    const data = parsed(documentUpdateSchema.safeParse({ id: 1, isActive: 'false' }));
    expect(data.isActive).toBe(false);
  });

  it('правка напоминания без флагов не трогает их', () => {
    const data = parsed(reminderUpdateSchema.safeParse({ id: 1, ...VALID_REMINDER }));
    expect(data.silent).toBe(false);
    expect(data.businessDaysOnly).toBe(false);
  });
});

describe('в проекте нет копии сломанного правила', () => {
  it('`z.coerce.boolean()` не встречается ни в одном модуле', () => {
    const hits: string[] = [];

    // Комментарии вырезаются целиком: объяснение «не используй z.coerce.boolean()»
    // не должно считаться его использованием.
    const stripComments = (source: string): string =>
      source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(?<!:)\/\/[^\n]*/g, '');

    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) {
          walk(full);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(entry)) continue;
        if (/\.test\.(ts|tsx)$/.test(entry)) continue;
        const code = stripComments(readFileSync(full, 'utf8'));
        let index = code.indexOf('z.coerce.boolean(');
        while (index !== -1) {
          const line = code.slice(0, index).split('\n').length;
          hits.push(`${relative(ROOT, full).split(sep).join('/')}:${line}`);
          index = code.indexOf('z.coerce.boolean(', index + 1);
        }
      }
    };

    for (const dir of SCAN_DIRS) walk(join(ROOT, dir));

    expect(
      hits,
      'z.coerce.boolean() — это разбор флага, который считает строку «false» истиной. ' +
        'Пользуйся formBoolean из lib/validation/common.ts',
    ).toEqual([]);
  });
});
