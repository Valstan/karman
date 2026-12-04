import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Гейт потолков служебных файлов памяти (мандат brain 30.11, D-265).
 *
 * ## Что ловит
 *
 * Служебные файлы памяти проекта — те, что читаются целиком в начале каждой сессии.
 * Они не растут бесконечно: у каждого есть потолок, и перешагнуть его нельзя молча.
 *
 * **Что было сломано.**
 *
 * 1. **Потолок был объявлен в двух местах.** Число `51200` жило в
 *    `.github/workflows/ci.yml` (bash-шаг `PENDING_FOLLOWUPS.md size`) и словами — в
 *    шапке `docs/PENDING_FOLLOWUPS.md`. Правило в двух местах разъезжается молча: цифру
 *    в одном месте подняли, второе место осталось со старым числом — и гейт continued
 *    ругаться на пустом месте (или, что хуже, молчал, когда файл перерос другое число).
 *    Это ровно тот класс, который ловит гейт «правило живёт в одном месте»
 *    (`lib/security/one-source.test.ts`) — но там числа не искались.
 * 2. **Потолка у handoff'а не было вообще.** `docs/SESSION_HANDOFF.md` — стикер, который
 *    перезаписывается каждой сессией, — дорос до 126 КБ и стал журналом: живая нитка
 *    тонула в истории закрытых ниток, и читающий `/start` должен был вылавливать её в
 *    файле на 126 КБ.
 *
 * ## Правило (одно место, числа — здесь)
 *
 * - `docs/PENDING_FOLLOWUPS.md` — **100 КБ** (было 50 КБ; решение владельца 30.11).
 * - `docs/SESSION_HANDOFF.md` — **64 КБ** на весь файл: это сетка от «файл стал
 *   журналом», а не бюджет.
 * - **стикер** (живая часть handoff'а, между метками) — **16 КБ**. Всё, что не влезает,
 *   — в свой дом: отложенное → `docs/PENDING_FOLLOWUPS.md`, разборы → `docs/notes/`,
 *   «не повторять» → `docs/failed-approaches.md`, закрытые нитки →
 *   `docs/handoff-archive/`.
 * - `docs/GOTCHAS.md` — **100 КБ** и `docs/COMPLETED.md` — **300 КБ**: таких файлов в
 *   проекте нет, но числа из мандата записаны здесь же, и гейт применит их
 *   автоматически, если файлы появятся.
 *
 * ## Почему стикер меряется отдельно от файла
 *
 * Два числа — две разные проверки: «живое не разрослось» (стикер) и «файл не стал
 * журналом» (весь файл). Потолок 64 КБ — сетка, а не разрешение растить handoff до 64 КБ:
 * стикер всё равно должен быть ≤16 КБ.
 *
 * Стикер измеряется по МЕТКАМ (`<!-- sticker:start -->` / `<!-- sticker:end -->`), а не
 * «всё, что до конца файла»: иначе правило можно обойти, просто дописав историю под
 * конец, и гейт молчал бы.
 *
 * Гейт живёт в `npm run test` → job `gates` в CI. Красный гейт означает «почини файл»,
 * а не «отключи гейт».
 */
const ROOT = join(__dirname, '..', '..');

/** Потолки служебных файлов памяти. Числа — только здесь. */
const CEILINGS = {
  /** Бэклог: индекс «что заделано и что отложено». */
  pending: { path: 'docs/PENDING_FOLLOWUPS.md', bytes: 100 * 1024 },
  /** Handoff: весь файл. Сетка от «файл стал журналом». */
  handoff: { path: 'docs/SESSION_HANDOFF.md', bytes: 64 * 1024 },
  /** Индекс грабель — появится, если заведём. */
  gotchas: { path: 'docs/GOTCHAS.md', bytes: 100 * 1024 },
  /** Журнал выполненного — появится, если заведём. */
  completed: { path: 'docs/COMPLETED.md', bytes: 300 * 1024 },
} as const;

/** Потолок живой части handoff'а — стикера. */
const STICKER_BYTES = 16 * 1024;

/** Метки живой части handoff'а. */
const STICKER_START = '<!-- sticker:start -->';
const STICKER_END = '<!-- sticker:end -->';

/** Размер файла в байтах. */
function sizeOf(relPath: string): number {
  return statSync(join(ROOT, relPath)).size;
}

/**
 * Живая часть handoff'а: между метками.
 *
 * Метки ищутся **строкой целиком**, а не поиском подстроки. Иначе гейт принимает
 * УПОМИНАНИЕ метки в прозе за саму метку — и проверка проходит вхолостую: так и вышло
 * после мержа PR #465, где в тексте было «с разметкой `<!-- sticker:start -->` /
 * `<!-- sticker:end -->`», и конец стикера «находился» внутри этой фразы. Гейт, зелёный
 * по причине, которой никто не писал, — это не гейт (тот же класс, что в нитке #1140:
 * «найти bash» в трёх копиях).
 *
 * `null` — меток нет либо порядок нарушен.
 */
function stickerOf(source: string): string | null {
  const lines = source.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === STICKER_START);
  if (start === -1) return null;
  const end = lines.findIndex((line, index) => index > start && line.trim() === STICKER_END);
  if (end === -1) return null;
  return lines.slice(start + 1, end).join('\n');
}

describe('потолки служебных файлов памяти (мандат brain 30.11, D-265)', () => {
  it('бэклог влезает в потолок 100 КБ', () => {
    const size = sizeOf(CEILINGS.pending.path);
    expect(
      size,
      `${CEILINGS.pending.path} — ${size} байт, потолок ${CEILINGS.pending.bytes} байт. ` +
        'Закрытое — в docs/pending-archive/, живое — в пунктах файла.',
    ).toBeLessThanOrEqual(CEILINGS.pending.bytes);
  });

  it('handoff не стал журналом (весь файл ≤ 64 КБ)', () => {
    const size = sizeOf(CEILINGS.handoff.path);
    expect(
      size,
      `${CEILINGS.handoff.path} — ${size} байт, потолок ${CEILINGS.handoff.bytes} байт. ` +
        'История ниток — в docs/handoff-archive/, «не повторять» — в docs/failed-approaches.md.',
    ).toBeLessThanOrEqual(CEILINGS.handoff.bytes);
  });

  it('стикер handoff помечен и живёт в 16 КБ', () => {
    const source = readFileSync(join(ROOT, CEILINGS.handoff.path), 'utf8');
    const sticker = stickerOf(source);
    expect(
      sticker,
      'В handoff нет разметки живой части (<!-- sticker:start --> … <!-- sticker:end -->). ' +
        'Без меток правило «стикер ≤16 КБ» нечем мерить — гейт молчал бы.',
    ).not.toBeNull();
    const size = Buffer.byteLength(sticker ?? '', 'utf8');
    expect(
      size,
      `Живая часть handoff'а — ${size} байт, потолок ${STICKER_BYTES} байт. ` +
        'Всё, что не влезает, — в свой дом (PENDING, notes, failed-approaches, handoff-archive).',
    ).toBeLessThanOrEqual(STICKER_BYTES);
    // Стикер — не пустота: живая часть обязана содержать строку статуса. Иначе файл с
    // двумя соседними метками проходил бы гейт «стикер ≤16 КБ» вхолостую.
    expect(
      sticker ?? '',
      "Живая часть handoff'а пуста — стикер без содержимого.",
    ).toContain('**Status:**');
  });

  it('индексы грабль и журнал выполненного — в своих потолках (если появились)', () => {
    for (const key of ['gotchas', 'completed'] as const) {
      const { path, bytes } = CEILINGS[key];
      if (!existsSync(join(ROOT, path))) continue;
      const size = sizeOf(path);
      expect(size, `${path} — ${size} байт, потолок ${bytes} байт`).toBeLessThanOrEqual(bytes);
    }
  });

  it('потолок не объявлен вторым местом (в CI-workflow)', () => {
    // Число потолка живёт здесь. Второе объявление — в workflow — это копия правила:
    // её поднимут в одном месте, а второе останется со старым числом, и гейт начнёт
    // врать (или молчать). Правило проверяет, что копии нет.
    const workflow = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
    const copies: string[] = [];
    if (/51200/.test(workflow)) copies.push('число 51200');
    if (/PENDING_FOLLOWUPS\.md size/.test(workflow)) copies.push('шаг «PENDING_FOLLOWUPS.md size»');
    if (/stat -c %s docs\/PENDING_FOLLOWUPS\.md/.test(workflow)) {
      copies.push('своя проверка размера PENDING в workflow');
    }
    expect(
      copies,
      'Потолок объявлен вторым местом: ' +
        copies.join(', ') +
        '. Число живёт в этом гейте (lib/project/memory-ceilings.test.ts).',
    ).toEqual([]);
  });
});
