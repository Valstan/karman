import { describe, it, expect } from 'vitest';
import { reminderCreateSchema, reminderUpdateSchema } from './reminder';

const base = {
  title: 'Тест',
  at: '2026-06-26T23:30',
  repeat: 'daily' as const,
};

describe('reminderCreateSchema', () => {
  it('парсит повтор без endUntil при endType=never (регрессия Zod v4: union-с-undefined ≠ optional)', () => {
    // Форма опускает ключ endUntil, когда endType≠until. До фикса absent-ключ
    // давал "expected nonoptional" и весь create-путь повторов падал.
    const r = reminderCreateSchema.safeParse({ ...base, endType: 'never' });
    expect(r.success).toBe(true);
  });

  it('пропускает тихие часы и рабочие дни без срезания', () => {
    const r = reminderCreateSchema.safeParse({
      ...base,
      businessDaysOnly: true,
      quietEnabled: true,
      quietFrom: '22:00',
      quietTo: '08:00',
      quietDefer: '08:00',
    });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.businessDaysOnly).toBe(true);
      expect(r.data.quietFrom).toBe('22:00');
      expect(r.data.quietTo).toBe('08:00');
      expect(r.data.quietDefer).toBe('08:00');
    }
  });

  it('отвергает время тихих часов в неверном формате', () => {
    const r = reminderCreateSchema.safeParse({ ...base, quietFrom: '9am' });
    expect(r.success).toBe(false);
  });

  it('разовое напоминание (repeat=none) без полей расписания валидно', () => {
    const r = reminderCreateSchema.safeParse({ title: 'Раз', at: '2026-07-01T09:00' });
    expect(r.success).toBe(true);
  });

  it('repeat=dates: валидно без at, при наличии дат', () => {
    const r = reminderCreateSchema.safeParse({
      title: 'По датам',
      repeat: 'dates',
      dates: ['2026-07-01', '2026-08-15'],
      datesTime: '12:00',
    });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.dates).toEqual(['2026-07-01', '2026-08-15']);
      expect(r.data.datesTime).toBe('12:00');
    }
  });

  it('repeat=dates без дат → ошибка (refine)', () => {
    const r = reminderCreateSchema.safeParse({ title: 'Пусто', repeat: 'dates', dates: [] });
    expect(r.success).toBe(false);
  });

  it('repeat=daily без at → ошибка (refine требует at вне режима dates)', () => {
    const r = reminderCreateSchema.safeParse({ title: 'Без даты', repeat: 'daily' });
    expect(r.success).toBe(false);
  });

  it('repeat=dates с битой датой → ошибка', () => {
    const r = reminderCreateSchema.safeParse({ title: 'X', repeat: 'dates', dates: ['2026/07/01'] });
    expect(r.success).toBe(false);
  });
});

/**
 * Схема правки не наследует умолчания схемы создания (промт КАРМАНА #1140).
 *
 * ## Что ловит
 *
 * Умолчание — не свойство поля, а решение конкретной схемы:
 *
 * - **создание**: «новое напоминание начинается с этого» — умолчание уместно;
 * - **правка**: «не передали» ≠ «стёрли» — умолчание ЗАТИРАЕТ.
 *
 * В Zod v4 `.partial()` умолчаний НЕ снимает, а отсутствующий ключ приходит
 * ГОТОВЫМ значением. Пока схема правки собиралась из полей схемы создания,
 * правка без тела приходила как `body → ''`, без приоритета — как
 * `priority → 'normal'`, без режима повтора — как `repeat → 'none'` (а сервис
 * писал их безусловно: еженедельное напоминание превращалось в разовое).
 *
 * ## Что НЕ ловит
 *
 * **Флаги доставки** (`silent`, `businessDaysOnly`, `quietEnabled`) в схеме
 * правки умолчание СОХРАНЯЮТ: их поведение закреплено гейтом
 * `lib/validation/form-boolean.test.ts`. Менять закреплённое гейтом поведение —
 * решение владельца (так же оставлено и `documentUpdateSchema`), поэтому здесь
 * оно не трогается, а расхождение записано в `docs/PENDING_FOLLOWUPS.md`.
 *
 * Исключение объявлено ЯВНО (список `PINNED_UPDATE_DEFAULTS`), а не «молча
 * пропущено»: гейт, который не видит исключение, не видит и новую копию
 * правила рядом с ним.
 */

/** Флаги правки, умолчание которых закреплено гейтом form-boolean. */
const PINNED_UPDATE_DEFAULTS = ['silent', 'businessDaysOnly', 'quietEnabled'] as const;

/** Поля, которые правка НЕ должна материализовать: «не передали» = «не стёрли». */
const MUST_BE_ABSENT = [
  'body',
  'priority',
  'repeat',
  'interval',
  'weekdays',
  'dates',
  'datesTime',
  'endType',
  'endN',
  'endUntil',
  'monthday',
  'quietFrom',
  'quietTo',
  'quietDefer',
] as const;

function parsed<T>(result: { success: true; data: T } | { success: false; error: { issues: unknown[] } }) {
  if (!result.success) {
    throw new Error(`вход не принят: ${JSON.stringify(result.error.issues)}`);
  }
  return result.data;
}

describe('правка: умолчания не материализуются', () => {
  it('отсутствующий ключ остаётся отсутствующим, а не приходит готовым значением', () => {
    const data = parsed(reminderUpdateSchema.safeParse({ id: 1, title: 'Вспомнить' }));
    for (const key of MUST_BE_ABSENT) {
      expect(
        Object.prototype.hasOwnProperty.call(data, key),
        `правка без ключа «${key}» не должна материализовать его: «не передали» ≠ «стёрли»`,
      ).toBe(false);
    }
  });

  it('смена режима повтора требует момента', () => {
    const result = reminderUpdateSchema.safeParse({ id: 1, title: 'Вспомнить', repeat: 'weekly' });
    expect(result.success, 'режим повтора без момента — неполная правка').toBe(false);
  });

  it('режим «по датам» требует дат', () => {
    const result = reminderUpdateSchema.safeParse({ id: 1, title: 'Вспомнить', repeat: 'dates' });
    expect(result.success, 'режим «по датам» без дат — неполная правка').toBe(false);
  });

  it('режим не передан — правка принимается (режим остаётся прежним)', () => {
    const result = reminderUpdateSchema.safeParse({ id: 1, title: 'Вспомнить' });
    expect(result.success, 'правка без режима повтора принимается: режим остаётся прежним').toBe(true);
  });

  it('заголовок в правке обязателен, как и прежде', () => {
    const result = reminderUpdateSchema.safeParse({ id: 1 });
    expect(result.success, 'правка без названия — это «забыли», а не «не меняю название»').toBe(false);
  });
});

describe('правка: закреплённое гейтом поведение не поехало', () => {
  it('флаги доставки сохраняют умолчание — их держит гейт form-boolean', () => {
    const data = parsed(
      reminderUpdateSchema.safeParse({ id: 1, title: 'Вспомнить', at: '2026-12-04T09:00' }),
    );
    for (const key of PINNED_UPDATE_DEFAULTS) {
      expect(
        Object.prototype.hasOwnProperty.call(data, key),
        `флаг «${key}» закреплён гейтом form-boolean и остаётся в правке`,
      ).toBe(true);
    }
    expect(data.silent).toBe(false);
    expect(data.businessDaysOnly).toBe(false);
  });
});

describe('создание: умолчания на месте', () => {
  it('новое напоминание начинается с умолчаний', () => {
    const data = parsed(reminderCreateSchema.safeParse({ title: 'Вспомнить', at: '2026-12-04T09:00' }));
    expect(data.body).toBe('');
    expect(data.priority).toBe('normal');
    expect(data.repeat).toBe('none');
    expect(data.interval).toBe(1);
    expect(data.weekdays).toEqual([]);
    expect(data.dates).toEqual([]);
    expect(data.endType).toBe('never');
    expect(data.silent).toBe(false);
    expect(data.businessDaysOnly).toBe(false);
    expect(data.quietEnabled).toBe(false);
  });
});

describe('создание и правка объявляют одно и то же множество полей', () => {
  it('набор полей совпадает (правка — плюс `id`)', () => {
    const create = Object.keys(reminderCreateSchema.shape).sort();
    const update = Object.keys(reminderUpdateSchema.shape).sort();
    expect(update.filter((key) => key !== 'id')).toEqual(create);
  });
});
