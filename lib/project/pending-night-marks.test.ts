import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Гейт ночной разметки бэклога (мандат brain 30.11, D-266).
 *
 * ## Что ловит
 *
 * Ночная полоса берёт задания **из `docs/PENDING_FOLLOWUPS.md`** — из пункта, который
 * всплыл по правилам самого файла (`last-touch` старше 30 дней или `snoozed ≥ 3`).
 * Значит, у каждого пункта должен быть **вердикт «можно ли брать ночью»**: ждёт ли он
 * владельца, секретов, боевой БД, или уже в работе.
 *
 * **Что было без разметки.** Пункт без вердикта читается ночным агентом как «возможно,
 * можно брать» — и он берёт то, что ждёт владельца: правило «не брать ночью то, что
 * ждёт слова владельца, секретов или боевой БД» жило только в письме мозга, а не в файле,
 * из которого ночная полоса берёт задания. Правило в письме и правило в файле — это две
 * копии, и они разъезжаются молча: письмо забыли, а файл остался.
 *
 * ## Правило
 *
 * У каждого пункта задачи — **ровно одна** пометка `night:`:
 *
 * - `night: ok` — брать ночью можно (обычный код и тесты, без секретов и боевой БД);
 * - `night: no (<причина>)` — нельзя; причина из закрытого списка: `владелец`, `секреты`,
 *   `бой-БД`, `в работе`, `ждём-brain`, `парк`, `программа`.
 *
 * Пометка стоит **у пункта**, а не списком в отдельном месте: список разъедется с
 * пунктами (пункт переименовали — запись осталась), и ночь возьмёт не то.
 *
 * ## Почему гейт, а не памятка
 *
 * Проверка, которая живёт только в голове агента, гейтом не считается (#125). Пометка без
 * гейта протухает молча: новый пункт без пометки выглядит как «можно ночью» — то есть
 * ночная полоса заберёт его первой.
 */
const ROOT = join(__dirname, '..', '..');
const PENDING_PATH = join(ROOT, 'docs', 'PENDING_FOLLOWUPS.md');

/** Секции файла, где живут задачи. «Заметки (не задачи)» — не задачи. */
const TASK_SECTIONS = [
  'Мандаты (в работе)',
  'Программы (recurring)',
  'Фичи (ждут запроса — parked)',
  'Тех-долг / инфра',
];

/** Причины, по которым пункт ночью не берут. Список закрытый — иначе он разрастется. */
const REASONS = ['владелец', 'секреты', 'бой-БД', 'в работе', 'ждём-brain', 'парк', 'программа'];

const source = readFileSync(PENDING_PATH, 'utf8');

/** Шапка файла — всё до первой секции `## `. */
const header = source.split(/^## /m)[0] ?? '';

/** Текст одной секции по её заголовку. */
function sectionBody(heading: string): string {
  const parts = source.split(/^## /m);
  const found = parts.find((part) => part.startsWith(heading));
  return found ?? '';
}

/**
 * Пункты секции: блок от строки `- ` до следующей такой строки.
 *
 * Пункт — это блок строк, а не одна строка: пометка `night:` стоит на последней строке
 * блока (у пункта с двухстрочным заголовком — ещё ниже). Резать по строкам нельзя: тогда
 * гейт видел бы только заголовок пункта и ругался бы «пометки нет» на пункте, у которого
 * она есть.
 */
function itemsOf(heading: string): string[] {
  const items: string[] = [];
  let current: string[] | null = null;
  for (const line of sectionBody(heading).split(/\n/)) {
    if (line.startsWith('- ')) {
      if (current) items.push(current.join('\n'));
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) items.push(current.join('\n'));
  return items;
}

/** Короткое имя пункта — для сообщения гейта. */
function titleOf(item: string): string {
  const first = item.split('\n')[0] ?? '';
  const bold = first.match(/^- \*\*(.+)/);
  return (bold ? bold[1]! : first.slice(2)).slice(0, 60);
}

/** Вердикт пункта: `night: ok` или `night: no (<причина>)`. */
function verdictOf(item: string): string[] {
  return [...item.matchAll(/`night: ([^`]+)`/g)].map((match) => match[1]!.trim());
}

describe('ночная разметка бэклога (мандат brain 30.11, D-266)', () => {
  it('секции с задачами на месте — гейт проверяет не пустоту', () => {
    for (const heading of TASK_SECTIONS) {
      expect(sectionBody(heading), `секция «${heading}» не найдена в бэклоге`).not.toBe('');
      expect(itemsOf(heading).length, `секция «${heading}» пуста`).toBeGreaterThan(0);
    }
  });

  it('у каждого пункта ровно одна пометка night:', () => {
    const missing: string[] = [];
    const duplicated: string[] = [];
    for (const heading of TASK_SECTIONS) {
      for (const item of itemsOf(heading)) {
        const title = titleOf(item);
        const verdicts = verdictOf(item);
        if (verdicts.length === 0) missing.push(`${heading}: ${title}`);
        else if (verdicts.length > 1) duplicated.push(`${heading}: ${title}`);
      }
    }
    expect(
      missing,
      'Пункты без пометки `night:` читаются ночной полосой как «можно брать» — а это ' +
        'вердикт по умолчанию, которого быть не должно.',
    ).toEqual([]);
    expect(duplicated, 'У пункта больше одной пометки `night:` — вердикт должен быть один.').toEqual(
      [],
    );
  });

  it('вердикт — либо ok, либо no с причиной из закрытого списка', () => {
    const bad: string[] = [];
    for (const heading of TASK_SECTIONS) {
      for (const item of itemsOf(heading)) {
        for (const verdict of verdictOf(item)) {
          if (verdict === 'ok') continue;
          const match = verdict.match(/^no \((.+)\)$/);
          if (!match) {
            bad.push(`${heading}: «${verdict}» — не «ok» и не «no (причина)»`);
            continue;
          }
          if (!REASONS.includes(match[1]!)) {
            bad.push(`${heading}: причина «${match[1]}» не из списка (${REASONS.join(', ')})`);
          }
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it('правило объявлено в шапке бэклога, а не только в письме мозга', () => {
    expect(
      header,
      'В шапке docs/PENDING_FOLLOWUPS.md нет правила ночной полосы — пометки `night:` ' +
        'тогда нечем прочитать, и ночь берёт пункт как «возможно».',
    ).toContain('night:');
    for (const reason of REASONS) {
      expect(header, `причина «${reason}» не объявлена в шапке бэклога`).toContain(reason);
    }
  });
});
