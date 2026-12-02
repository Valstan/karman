import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { reminderCreateSchema } from '@/lib/validation/reminder';
import { nextFires } from './schedule';
import { specToFormValues } from './spec-display';
import type { ScheduleSpec } from './types';
import {
  DEFAULT_DATES_TIME,
  QUIET_HOURS_DEFAULT,
  buildReminderSpec,
  reminderRequest,
  type ReminderFormValues,
} from './spec-build';

/**
 * Гейт «предпросмотр = сохранённое напоминание» (промт КАРМАНА #730).
 *
 * ## Что ловит
 *
 * Правило «из значений формы собрать спеку расписания» было написано в проекте
 * трижды: сервер собирал спеку из разобранного запроса, клиент считал по своему
 * зеркалу, а тело запроса собиралось в третьем месте. Копии разошлись молча,
 * и человек в форме видел одно расписание, а сохранялось другое:
 *
 *  - **тихие часы с очищенным полем** — форма подставляла дефолт 22:00→08:00→08:00
 *    при сохранении, зеркало — нет: предпросмотр показывал 22:00, а напоминание
 *    срабатывало в 08:00;
 *  - **пустая дата** — форма добавляет пустую строку даты, и зеркало строило спеку
 *    с пустой датой: движок расписания на ней бросал исключение, и предпросмотр
 *    гас целиком, хотя даты были и сервер их сохранил бы;
 *  - **хвосты другого режима** — `endType`/`monthday`, оставшиеся в состоянии
 *    формы после смены режима повтора: предпросмотр обещал «5 раз» или «31-е
 *    число», а сохранялось «бесконечно» и «по дню якоря».
 *
 * ## Почему гейт поведенческий, а не только структурный
 *
 * Поведением дубли не поймать: пока обе копии дают один результат, код
 * «правильный». Здесь проверяется РЕАЛЬНОЕ свойство — спека, посчитанная клиентом
 * для предпросмотра, равна спеке, которую сервер сохранит из того же запроса.
 * Расхождение видно сразу, и видно на любой из форм входа.
 *
 * Структурная часть (правило объявлено в одном модуле, форма не собирает тело
 * запроса сама) — в том же файле: она ловит появление ЧЕТВЁРТОЙ копии, которую
 * поведение не поймает, пока её не позвали.
 */

const ROOT = join(__dirname, '..', '..');

const base: ReminderFormValues = {
  title: 'Позвонить в сервис',
  body: '',
  at: '2026-12-03T22:00',
  priority: 'normal',
  silent: false,
  repeat: 'none',
  interval: 1,
  weekdays: [],
  monthday: '',
  dates: [],
  datesTime: DEFAULT_DATES_TIME,
  endType: 'never',
  endN: '',
  endUntil: '',
  businessDaysOnly: false,
  quietEnabled: false,
  quietFrom: '',
  quietTo: '',
  quietDefer: '',
};

/** Формы входа, на которых правило обязано сходиться. */
const VARIANTS: { name: string; values: ReminderFormValues }[] = [
  { name: 'разовое напоминание', values: base },
  {
    name: 'ежедневно, интервал 2',
    values: { ...base, repeat: 'daily', interval: 2 },
  },
  {
    name: 'еженедельно с днями недели',
    values: { ...base, repeat: 'weekly', weekdays: [1, 3] },
  },
  {
    name: 'еженедельно без дней недели (день якоря)',
    values: { ...base, repeat: 'weekly', weekdays: [] },
  },
  {
    name: 'ежемесячно, число задано',
    values: { ...base, repeat: 'monthly', monthday: 15 },
  },
  {
    name: 'ежемесячно, число не задано',
    values: { ...base, repeat: 'monthly', monthday: '' },
  },
  {
    name: 'ежегодно',
    values: { ...base, repeat: 'yearly' },
  },
  {
    name: 'только будни',
    values: { ...base, repeat: 'daily', businessDaysOnly: true },
  },
  {
    name: 'тихие часы, полный набор',
    values: {
      ...base,
      repeat: 'daily',
      quietEnabled: true,
      quietFrom: '23:00',
      quietTo: '07:00',
      quietDefer: '07:30',
    },
  },
  {
    name: 'тихие часы, одно поле очищено',
    values: {
      ...base,
      repeat: 'daily',
      quietEnabled: true,
      quietFrom: '',
      quietTo: '08:00',
      quietDefer: '08:00',
    },
  },
  {
    name: 'окончание «после N раз»',
    values: { ...base, repeat: 'daily', endType: 'afterN', endN: '5' },
  },
  {
    name: 'окончание «до даты»',
    values: { ...base, repeat: 'daily', endType: 'until', endUntil: '2026-12-31' },
  },
  {
    name: 'по датам, две даты',
    values: {
      ...base,
      repeat: 'dates',
      dates: ['2026-12-10', '2026-12-05'],
      datesTime: '18:00',
    },
  },
  {
    name: 'по датам, добавлена пустая строка',
    values: {
      ...base,
      repeat: 'dates',
      dates: ['2026-12-10', ''],
      datesTime: '18:00',
    },
  },
  {
    name: 'по датам, окончание осталось от другого режима',
    values: {
      ...base,
      repeat: 'dates',
      dates: ['2026-12-10'],
      datesTime: '18:00',
      endType: 'afterN',
      endN: '5',
    },
  },
];

describe('предпросмотр равен сохранённому напоминанию', () => {
  for (const variant of VARIANTS) {
    it(`${variant.name}: спека клиента = спека сервера`, () => {
      const request = reminderRequest(variant.values);
      const parsed = reminderCreateSchema.safeParse(request);
      expect(parsed.success, `запрос не проходит валидацию: ${JSON.stringify(request)}`).toBe(true);
      if (!parsed.success) return;

      // Клиент считает предпросмотр по СВОЕМУ запросу; сервер сохраняет спеку
      // из того же запроса, разобранного zod'ом. Спеки должны совпасть.
      expect(buildReminderSpec(request)).toEqual(buildReminderSpec(parsed.data));
    });
  }
});

describe('круг туда-обратно: спека → форма → спека', () => {
  it('спека, открытая на правку, собирается обратно в ту же спеку', () => {
    const spec: ScheduleSpec = { kind: 'dates', dates: ['2026-06-30', '2026-07-10'], times: ['18:00'] };
    const merged = { ...base, ...specToFormValues(spec) } as ReminderFormValues;
    expect(buildReminderSpec(reminderRequest(merged))).toEqual(spec);
  });
});

describe('тихие часы: дефолт доезжает и в предпросмотр, и в сохранение', () => {
  it('очищенное поле «с» дополняется дефолтом — и предпросмотр это показывает', () => {
    const values: ReminderFormValues = {
      ...base,
      repeat: 'daily',
      quietEnabled: true,
      quietFrom: '',
      quietTo: '08:00',
      quietDefer: '08:00',
    };
    const request = reminderRequest(values);
    expect(request.quietFrom).toBe(QUIET_HOURS_DEFAULT.from);

    const spec = buildReminderSpec(request);
    expect(spec.quietHours).toEqual({
      from: QUIET_HOURS_DEFAULT.from,
      to: '08:00',
      deferTo: '08:00',
    });

    // 22:00 МСК 03.12 — тихий час → перенос на 08:00 МСК 04.12 = 05:00Z.
    const fires = nextFires(spec, '2026-12-02T12:00:00.000Z', 1);
    expect(fires[0]).toBe('2026-12-04T05:00:00.000Z');
  });
});

describe('пустая дата не роняет предпросмотр', () => {
  it('форма добавила пустую строку даты — предпросмотр считает по заполненным', () => {
    const values: ReminderFormValues = {
      ...base,
      repeat: 'dates',
      dates: ['2026-12-10', ''],
      datesTime: '18:00',
    };
    const request = reminderRequest(values);
    expect(request.dates).toEqual(['2026-12-10']);

    const spec = buildReminderSpec(request);
    expect(() => nextFires(spec, '2026-12-02T12:00:00.000Z', 3)).not.toThrow();
    // 18:00 МСК 10.12 = 15:00Z.
    expect(nextFires(spec, '2026-12-02T12:00:00.000Z', 1)[0]).toBe('2026-12-10T15:00:00.000Z');
  });
});

describe('хвосты другого режима повтора не наследуются', () => {  it('окончание, оставшееся от режима повтора, не попадает в режим «по датам»', () => {
    const values: ReminderFormValues = {
      ...base,
      repeat: 'dates',
      dates: ['2026-12-10'],
      datesTime: '18:00',
      endType: 'afterN',
      endN: '5',
    };
    const request = reminderRequest(values);
    expect(request.endType).toBeUndefined();
    expect(buildReminderSpec(request).end).toBeUndefined();
  });

  it('число месяца вне домена не превращается в дату прошлого месяца', () => {
    const values: ReminderFormValues = {
      ...base,
      repeat: 'monthly',
      monthday: '0',
      at: '2026-12-15T09:00',
    };
    const spec = buildReminderSpec(reminderRequest(values));
    expect(spec).not.toHaveProperty('monthday');
  });
});

/** Все исходники проекта (lib/ и components/) — без тестов. */
function projectSources(): { file: string; source: string }[] {
  const out: { file: string; source: string }[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === '.next' || entry === 'tmp') continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.endsWith('.ts') && !entry.endsWith('.tsx')) continue;
      if (entry.endsWith('.test.ts') || entry.endsWith('.test.tsx')) continue;
      out.push({
        file: relative(ROOT, full).split(sep).join('/'),
        source: readFileSync(full, 'utf8'),
      });
    }
  };
  walk(join(ROOT, 'lib'));
  walk(join(ROOT, 'components'));
  return out;
}

/** Объявления функции по исходникам (комментарии не считаются). */
function declarationsOf(sources: { file: string; source: string }[], name: string): string[] {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Без флага `g`: у глобального регулярки `test` помнит lastIndex между
  // вызовами, и второе объявление того же правила могло бы «потеряться».
  const re = new RegExp(`(?:export\\s+)?(?:async\\s+)?function\\s+${escaped}\\b`);
  return sources
    .filter((mod) => {
      const source = mod.source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
      return re.test(source);
    })
    .map((mod) => mod.file);
}

describe('правило сборки живёт в одном месте', () => {
  const sources = projectSources();

  it('buildReminderSpec объявлена ровно в одном модуле', () => {
    expect(declarationsOf(sources, 'buildReminderSpec')).toEqual(['lib/reminders/spec-build.ts']);
  });

  it('reminderRequest объявлена ровно в одном модуле', () => {
    expect(declarationsOf(sources, 'reminderRequest')).toEqual(['lib/reminders/spec-build.ts']);
  });

  it('форма не собирает тело запроса и не носит дефолты сама', () => {
    const form = readFileSync(
      join(ROOT, 'components', 'app', 'reminder-form-dialog.tsx'),
      'utf8',
    );
    // Форма зовёт общее правило, а не собирает запрос и спеку сама.
    expect(form).toContain('reminderRequest(');
    expect(form).toContain('buildReminderSpec(');
    // Тело запроса собирает spec-build: в форме нет подстановки дефолта тихих
    // часов в запрос (раньше она была именно тут — третья копия правила).
    expect(form).not.toContain('|| QUIET_HOURS_DEFAULT.');
    // Дефолты тихих часов и времени живут в spec-build — форма их не дублирует.
    expect(form).not.toContain('22:00');
    expect(form).not.toContain('09:00');
  });
});
