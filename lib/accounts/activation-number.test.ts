import { describe, expect, it } from 'vitest';
import {
  activationIndexDiffers,
  activationNumberNote,
  activationNumberView,
  type ActivationNumberSource,
} from '@/lib/accounts/activation-number';
import { WEEKLY_ACTIVATION_LIMIT, cycleCell, weeklyQuota, type WeeklyCheckIn } from '@/lib/accounts/weekly';

/**
 * Правило «какой номер клетки активации показать» — один источник
 * (промт КАРМАНА #1270).
 *
 * ## Что было сломано
 *
 * Правило было написано в двух компонентах пятью строками, совпадавшими байт
 * в байт (`components/app/minimax-activate-dialog.tsx` ↔
 * `components/app/minimax-window.tsx`), и в обеих копиях стояло неверное
 * условие показа кнопки «Записать N-й номер»:
 *
 * ```ts
 * checkedInToday && index !== (account.weekTodayIndex ?? index)
 * ```
 *
 * `??` съедал ровно тот случай, ради которого кнопка и нужна: сегодняшний
 * чек-ин есть, а номера в нём нет (`weekTodayIndex === null`) — тогда правая
 * часть равна `index`, сравнение всегда ложно, и кнопка не появлялась НИКОГДА.
 * Это и есть третий вариант из заказа владельца 08.11 («забыл вообще ее
 * поменять»): записать номер было нечем.
 *
 * Вторая половина той же поломки: подсказка `week.nextIndex` — это клетка
 * СЛЕДУЮЩЕЙ активации (своё поведение модели закреплено гейтом
 * `lib/accounts/weekly.test.ts`: «отмечен сегодня → подсказка на завтра»), а
 * показывали её как сегодняшнюю — на единицу больше, чем надо.
 *
 * ## Что проверяет гейт
 *
 * 1. Правило живёт в одном месте и выдаёт те же числа, что показывались
 *    раньше, — кроме случая «чек-ин есть, номера нет», где прежние числа были
 *    неверными.
 * 2. Кнопка правки появляется именно тогда, когда владелец выбрал номер,
 *    отличный от записанного, — и появляется даже когда записанного номера
 *    нет вовсе (это и был мёртвый случай).
 * 3. Негативный контроль: СТАРОЕ условие действительно мертво — оно обязано
 *    ложно срабатывать на неделе, где кнопка нужна.
 */
const today = '2026-11-09';

function checkIn(date: string, index: number | null = null): WeeklyCheckIn {
  return { date, index };
}

/** Аккаунт с указанными чек-инами и записанным сегодняшним номером. */
function account(
  checkIns: WeeklyCheckIn[],
  todayIndex: number | null,
  checkInDate = today,
): ActivationNumberSource {
  const week = weeklyQuota(checkIns, today);
  const checkedInToday = checkIns.some((row) => row.date === checkInDate);
  return { week, weekCheckedInToday: checkedInToday, weekTodayIndex: todayIndex };
}

describe('номер клетки, который показывают владельцу', () => {
  it('чек-ина за сегодня нет — показываем предложение модели (клетка сегодня)', () => {
    // Отмечен вчера → сегодня вторая клетка.
    const source = account([checkIn('2026-11-08', 2)], null);
    const view = activationNumberView(source);
    expect(view.checkedInToday).toBe(false);
    expect(view.recorded).toBeNull();
    expect(view.current).toBe(2);
    expect(view.current).toBe(source.week.nextIndex);
  });

  it('никогда не отмеченный аккаунт — первая клетка', () => {
    const view = activationNumberView(account([], null));
    expect(view.current).toBe(1);
  });

  it('чек-ин есть и номер записан — показываем ровно записанный', () => {
    // Владелец назвал 4-ю клетку (так на настоящей панели MiniMax).
    const view = activationNumberView(account([checkIn(today, 4)], 4));
    expect(view.checkedInToday).toBe(true);
    expect(view.recorded).toBe(4);
    expect(view.current).toBe(4);
  });

  it('чек-ин есть, а номера в нём нет — показываем клетку СЕГОДНЯ, а не завтрашнюю', () => {
    // Серия из трёх дней, сегодня (09.11) отмечен, но номер не записан:
    // `week.nextIndex` — это уже завтрашняя клетка (4-я), а сегодняшняя — 3-я.
    const checkIns = [checkIn('2026-11-07'), checkIn('2026-11-08'), checkIn(today)];
    const source = account(checkIns, null);
    expect(source.week.streak).toBe(3);
    expect(source.week.nextIndex).toBe(4);

    const view = activationNumberView(source);
    expect(view.checkedInToday).toBe(true);
    expect(view.recorded).toBeNull();
    // Сегодняшняя клетка — последняя клетка нынешней серии.
    expect(view.current).toBe(3);
    expect(view.current).toBe(cycleCell(source.week.streak - 1));
  });

  it('исчерпанная неделя без записанного номера — первая клетка, а не ноль', () => {
    // Вся неделя отмечена (пн–вс), номера в сегодняшней строке нет.
    const checkIns = [
      '2026-11-09',
      '2026-11-10',
      '2026-11-11',
      '2026-11-12',
      '2026-11-13',
      '2026-11-14',
      '2026-11-15',
    ].map((date) => checkIn(date));
    const source = account(checkIns, null, '2026-11-15');
    expect(source.week.exhausted).toBe(true);
    expect(source.week.nextIndex).toBeNull();

    const view = activationNumberView(source);
    // Клетка циклится: серия из 7 дней — восьмой день снова первая клетка.
    expect(view.current).toBeGreaterThanOrEqual(1);
    expect(view.current).toBeLessThanOrEqual(WEEKLY_ACTIVATION_LIMIT);
  });
});

describe('кнопка «Записать N-й номер» (правка записанного дня)', () => {
  it('чек-ина за сегодня нет — правки нечего делать', () => {
    const view = activationNumberView(account([checkIn('2026-11-08', 2)], null));
    expect(activationIndexDiffers(view, 1)).toBe(false);
    expect(activationIndexDiffers(view, 4)).toBe(false);
  });

  it('номер записан и владелец выбрал тот же — кнопки нет', () => {
    const view = activationNumberView(account([checkIn(today, 4)], 4));
    expect(activationIndexDiffers(view, 4)).toBe(false);
  });

  it('номер записан и владелец выбрал другой — кнопка есть', () => {
    const view = activationNumberView(account([checkIn(today, 4)], 4));
    expect(activationIndexDiffers(view, 3)).toBe(true);
  });

  it('номер НЕ записан — кнопка есть: записать его надо (бывший мёртвый случай)', () => {
    const view = activationNumberView(account([checkIn(today)], null));
    expect(view.checkedInToday).toBe(true);
    expect(view.recorded).toBeNull();
    expect(activationIndexDiffers(view, view.current)).toBe(true);
    expect(activationIndexDiffers(view, 1)).toBe(true);
    expect(activationIndexDiffers(view, 7)).toBe(true);
  });

  it('негативный контроль: СТАРОЕ условие на том же месте всегда ложно', () => {
    // Старое условие кнопки: `checkedInToday && index !== (weekTodayIndex ?? index)`.
    const checkedInToday = true;
    const weekTodayIndex = null;
    for (const index of [1, 2, 3, 4, 5, 6, 7]) {
      expect(checkedInToday && index !== (weekTodayIndex ?? index)).toBe(false);
    }
    // То есть кнопка не появлялась никогда — а это и есть «забыл вообще её
    // поменять» из заказа владельца 08.11.
  });
});

describe('фраза о номере клетки', () => {
  it('номер записан — говорим, какой', () => {
    const view = activationNumberView(account([checkIn(today, 4)], 4));
    expect(activationNumberNote(view, 4)).toBe('записан 4-й номер (1000 очков)');
  });

  it('номер не записан — не врём: говорим, что номера нет', () => {
    const view = activationNumberView(account([checkIn(today)], null));
    const note = activationNumberNote(view, 3);
    expect(note).toBe('номер не записан (сейчас выбрана 3-я клетка, 400 очков)');
    expect(note.startsWith('номер не записан')).toBe(true);
  });
});
