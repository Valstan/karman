import { describe, expect, it } from 'vitest';
import { availableCount } from '@/lib/accounts/pool';
import { formatNumber } from '@/lib/format';
import {
  issuableCounts,
  parseIssueDetail,
  trafficLines,
  type TrafficStats,
} from '@/lib/accounts/traffic';

/**
 * Гейт блока «Текучка» (заказ владельца 23.11): сколько аккаунтов в системе,
 * сколько потрачено сегодня, сколько осталось, и последние 10 выдач.
 *
 * Модуль чистый (его читает клиентский компонент страницы), поэтому здесь нет
 * БД: проверяются разбор строки аудита, счётчики «осталось» и подписи строк.
 */

/** Строка аудита выдачи в нынешнем формате (`lib/services/minimax.ts`). */
const AUDIT_DETAIL =
  'выдан аккаунт #153 «Матрица РМЗ — 12»: класс points_1000, клетка 7, ' +
  'очки 1000 (забор при выдаче, claim 1), access отдан, область programming, ' +
  'проект MatricaRMZ, жизнь access 720 мин';

describe('разбор строки аудита выдачи', () => {
  it('читает аккаунт, очки, область и проект', () => {
    const detail = parseIssueDetail(AUDIT_DETAIL);
    expect(detail.accountId).toBe(153);
    expect(detail.title).toBe('Матрица РМЗ — 12');
    expect(detail.points).toBe(1000);
    expect(detail.cell).toBe(7);
    expect(detail.tier).toBe('points_1000');
    expect(detail.area).toBe('programming');
    expect(detail.project).toBe('MatricaRMZ');
  });

  it('пустая строка — «не знаем», а не ноль', () => {
    const detail = parseIssueDetail(null);
    expect(detail.accountId).toBeNull();
    expect(detail.points).toBeNull();
    expect(detail.project).toBeNull();
  });

  it('старая строка без области и проекта разбирается частично', () => {
    const detail = parseIssueDetail(
      'выдан аккаунт #7 «тест»: класс points_400, клетка 4, очки 400, access отдан',
    );
    expect(detail.accountId).toBe(7);
    expect(detail.points).toBe(400);
    expect(detail.area).toBeNull();
    expect(detail.project).toBeNull();
  });

  it('слово «проект» из метки аккаунта не путается с проектом потребителя', () => {
    const detail = parseIssueDetail(
      'выдан аккаунт #9 «проект Матрица»: класс points_400, клетка 4, очки 400, ' +
        'access отдан, область programming, проект KARMAN, жизнь access 60 мин',
    );
    expect(detail.title).toBe('проект Матрица');
    expect(detail.project).toBe('KARMAN');
  });

  /**
   * Название аккаунта — свободный текст владельца, и в строке аудита оно стоит
   * ПЕРЕД полями. Значит поиск полей по всей строке читал название вместо поля,
   * и числа в «Текучке» и в статистике тысячных были неверными — молча.
   *
   * Тот же класс, что и с «проект» выше: приём «читать поле там, где оно стоит»
   * теперь применён ко всем полям, а не только к «область»/«проект».
   */
  it('слово «очки» из названия аккаунта не путается с номиналом', () => {
    const detail = parseIssueDetail(
      'выдан аккаунт #9 «Зарплата очки 500»: класс points_400, клетка 4, очки 400, ' +
        'access отдан, область programming, проект KARMAN, жизнь access 60 мин',
    );
    expect(detail.title).toBe('Зарплата очки 500');
    expect(detail.points).toBe(400);
  });

  it('слово «клетка» из названия аккаунта не путается с клеткой вендора', () => {
    const detail = parseIssueDetail(
      'выдан аккаунт #9 «Дубль клетка 9»: класс points_400, клетка 4, очки 400, ' +
        'access отдан, область programming, проект KARMAN, жизнь access 60 мин',
    );
    expect(detail.title).toBe('Дубль клетка 9');
    expect(detail.cell).toBe(4);
  });

  it('слово «класс» из названия аккаунта не путается с классом очков', () => {
    // Самое дорогое: «класс points_1000» из названия клало строку в счётчик
    // «тысячных» вместо «четырёхсотковых».
    const detail = parseIssueDetail(
      'выдан аккаунт #9 «Старый класс points_1000»: класс points_400, клетка 4, ' +
        'очки 400, access отдан, область programming, проект KARMAN, жизнь access 60 мин',
    );
    expect(detail.title).toBe('Старый класс points_1000');
    expect(detail.tier).toBe('points_400');
    expect(detail.points).toBe(400);
  });

  it('«область» и «проект» из названия аккаунта не путаются с областью и проектом потребителя', () => {
    const detail = parseIssueDetail(
      'выдан аккаунт #9 «проект KARMAN, область programming»: класс points_400, ' +
        'клетка 4, очки 400, access отдан, область setka, проект MatricaRMZ, ' +
        'жизнь access 60 мин',
    );
    expect(detail.title).toBe('проект KARMAN, область programming');
    expect(detail.area).toBe('setka');
    expect(detail.project).toBe('MatricaRMZ');
  });
});

describe('сколько аккаунтов можно выдать', () => {
  const NOW = new Date('2026-11-23T10:00:00Z');
  // Окно суток 05:00 → 05:00 МСК: 13:00 МСК — окно 23.11.
  const WINDOW = '2026-11-23';

  it('готовы и с целыми очками — одно и то же, пока очки не сожжены', () => {
    const counts = issuableCounts(
      [
        { id: 1, usedOn: null, usedAt: null, bonusOurs: true, bonusRemaining: 400 },
        { id: 2, usedOn: null, usedAt: null, bonusOurs: true, bonusRemaining: 1000 },
      ],
      NOW,
      [1, 2],
    );
    expect(counts.ready).toBe(2);
    expect(counts.withPoints).toBe(2);
  });

  it('аккаунт без добытой пары токенов отдавать нечего', () => {
    const counts = issuableCounts(
      [
        { id: 1, usedOn: null, usedAt: null, bonusOurs: true, bonusRemaining: 400 },
        { id: 2, usedOn: null, usedAt: null, bonusOurs: true, bonusRemaining: 400 },
      ],
      NOW,
      [1],
    );
    expect(counts.ready).toBe(1);
    expect(counts.withPoints).toBe(1);
  });

  it('отданный в этом окне и с исчерпанной неделей в счёт не идут', () => {
    const counts = issuableCounts(
      [
        // Отдан в текущем окне суток — «сегодня его не трогаем» (правило владельца
        // 15.12.2026: в одном окне один аккаунт не выдаётся дважды).
        { id: 1, usedOn: WINDOW, usedAt: '2026-11-23T09:00:00.000Z', bonusOurs: true },
        { id: 2, usedOn: null, usedAt: null, weekExhausted: true, bonusOurs: true },
        { id: 3, usedOn: null, usedAt: null, bonusOurs: true },
      ],
      NOW,
      [1, 2, 3],
    );
    expect(counts.ready).toBe(1);
    expect(counts.withPoints).toBe(1);
  });

  it('отданный в ПРОШЛОМ окне снова доступен', () => {
    const counts = issuableCounts(
      [{ id: 1, usedOn: '2026-11-22', usedAt: '2026-11-22T09:00:00.000Z', bonusOurs: true }],
      NOW,
      [1],
    );
    expect(counts.ready).toBe(1);
  });

  it('свободный аккаунт с сожжёнными очками — в «готовых», но не в «с очками»', () => {
    const counts = issuableCounts(
      [
        // Клетку забрал потребитель (bonusOurs = false) — очки сгорели у него.
        { id: 1, usedOn: null, usedAt: null, bonusOurs: false },
        { id: 2, usedOn: null, usedAt: null, bonusOurs: true, bonusRemaining: 400 },
      ],
      NOW,
      [1, 2],
    );
    expect(counts.ready).toBe(2);
    expect(counts.withPoints).toBe(1);
  });

  it('«готовы» — то же число, что у кнопки выдачи (одно правило, одно место)', () => {
    // Правило «готов к выдаче» живёт в `availableIds` (`lib/accounts/pool.ts`).
    // Блок «Текучка» и кнопка выдачи на странице «Минимакса» считают его рядом
    // (components/app/minimax-panel.tsx) — и раньше считали каждый по-своему.
    // Теперь числа обязаны совпадать на любом наборе, а не совпасть случайно
    // (промт КАРМАНА #381).
    const accounts = [
      { id: 1, usedOn: null, usedAt: null, bonusOurs: true, bonusRemaining: 400 },
      // Клетку забрал потребитель — очки сгорели у него.
      { id: 2, usedOn: null, usedAt: null, bonusOurs: false },
      // Неделя исчерпана.
      { id: 3, usedOn: null, usedAt: null, weekExhausted: true, bonusOurs: true },
      // Отдан в текущем окне.
      { id: 4, usedOn: WINDOW, usedAt: '2026-11-23T09:00:00.000Z', bonusOurs: true },
    ];
    for (const tokenReadyIds of [undefined, [1, 2], [1, 2, 3, 4]]) {
      expect(issuableCounts(accounts, NOW, tokenReadyIds).ready).toBe(
        availableCount(accounts, NOW, tokenReadyIds),
      );
    }
  });
});

describe('строки блока «Текучка»', () => {
  const stats: TrafficStats = {
    label: '22.11 → 23.11',
    total: 215,
    issuedToday: 52,
    issuedTodayPoints: 78_000,
    spent: 57,
    spentPoints: 78_000,
    handed: 52,
    handedPoints: 78_000,
    consumerTaken: 3,
    manual: 2,
    inWorkAccounts: 4,
    inWorkCells: 6,
    inWorkPoints: 5_600,
    balancePoints: 173_200,
    balanceAccounts: 141,
    balanceCells: 229,
    balanceFreshPoints: 78_000,
    balanceOlderPoints: 12_000,
    failed: 3,
    recent: [],
  };

  // Числа в подписях форматируются тем же локалем, что и весь интерфейс
  // (`formatNumber` — общая реализация; разделитель тысяч — неразрывный
  // пробел, и руками набранный обычный пробел в строке не совпадёт).

  it('называет окно суток явно', () => {
    const lines = trafficLines(stats, { ready: 158, withPoints: 141 });
    expect(lines[0]).toEqual({
      label: 'Сутки',
      value: '22.11 → 23.11 · окно 05:00 → 05:00 МСК',
    });
  });

  it('«всего» — про аккаунты в системе', () => {
    const lines = trafficLines(stats, { ready: 158, withPoints: 141 });
    expect(lines[1]).toEqual({ label: 'Всего', value: '215 аккаунтов в системе' });
  });

  it('«выдано сегодня» — сколько аккаунтов отдали потребителям в окне', () => {
    const lines = trafficLines(stats, { ready: 158, withPoints: 141 });
    expect(lines[2]).toEqual({
      label: 'Выдано сегодня',
      value:
        '52 аккаунта — отдано потребителям в окне 05:00 → 05:00 МСК, ' +
        `на ${formatNumber(78_000)} очков (факт панели — по отчёту потребителя)`,
    });
  });

  it('«потрачено сегодня» — сгоревшие очки, а не число выдач', () => {
    const lines = trafficLines(stats, { ready: 158, withPoints: 141 });
    expect(lines[3]).toEqual({
      label: 'Потрачено сегодня',
      value: `57 аккаунтов — сгорело ${formatNumber(78_000)} очков (фактический расход)`,
    });
  });

  it('«отдали сегодня» — выдача, с разбивкой, откуда число', () => {
    const lines = trafficLines(stats, { ready: 158, withPoints: 141 });
    expect(lines[4]).toEqual({
      label: 'Отдали сегодня',
      value:
        `52 аккаунта на ${formatNumber(78_000)} очков · клетку забрал потребитель — 3 · ` +
        'вручную владельцем — 2',
    });
  });

  /**
   * «В работе» — честное «не знаю», а не зачтённый расход.
   *
   * И единицы СВОИ: раньше сюда клали клетки, а подпись говорила «аккаунтов» —
   * на бою выходило «1 468 аккаунтов» при 181 аккаунте в системе. Теперь
   * аккаунты, клетки и очки — три своих числа.
   */
  it('«в работе» — честное «не знаю», а не зачтённый расход', () => {
    const lines = trafficLines(stats, { ready: 158, withPoints: 141 });
    expect(lines[5]).toEqual({
      label: 'В работе',
      value:
        `4 аккаунта · 6 клеток на ${formatNumber(5_600)} очков — ` +
        'очки отданы, сгорание не зафиксировано',
    });
  });

  it('«осталось» — очки в банке по одному источнику, с разбивкой по суткам', () => {
    const lines = trafficLines(stats, { ready: 158, withPoints: 141 });
    // «на 141 аккаунте»: числительное, оканчивающееся на 1 (кроме 11), требует
    // единственного числа в предложном падеже — «на 141 аккаунте», «на 21 аккаунте».
    expect(lines[6]).toEqual({
      label: 'Осталось',
      value:
        `${formatNumber(173_200)} очков на 141 аккаунте (229 клеток) — ` +
        `сегодня ${formatNumber(78_000)}, с прошлых суток ${formatNumber(12_000)} · ` +
        'готовы к выдаче 158',
    });
  });

  it('без ручных активаций группа не упоминается', () => {
    const lines = trafficLines(
      { ...stats, manual: 0 },
      { ready: 158, withPoints: 141 },
    );
    expect(lines[4]!.value).not.toContain('вручную');
  });

  it('без «в работе» строка не появляется', () => {
    const lines = trafficLines(
      { ...stats, inWorkAccounts: 0, inWorkCells: 0, inWorkPoints: 0 },
      { ready: 158, withPoints: 141 },
    );
    expect(lines.map((line) => line.label)).not.toContain('В работе');
  });

  it('окончание по числу — «1 аккаунт», а не «1 аккаунтов»', () => {
    const lines = trafficLines(
      {
        ...stats,
        total: 1,
        issuedToday: 1,
        issuedTodayPoints: 0,
        spent: 1,
        spentPoints: 0,
        handed: 1,
        handedPoints: 0,
        consumerTaken: 0,
        manual: 0,
        inWorkAccounts: 0,
        inWorkCells: 0,
        inWorkPoints: 0,
        balancePoints: 0,
        balanceAccounts: 0,
        balanceCells: 0,
        balanceFreshPoints: 0,
        balanceOlderPoints: 0,
      },
      { ready: 0, withPoints: 0 },
    );
    expect(lines[1]!.value).toBe('1 аккаунт в системе');
    expect(lines[2]!.value).toBe(
      '1 аккаунт — отдано потребителям в окне 05:00 → 05:00 МСК',
    );
    expect(lines[5]!.value).toBe(
      '0 очков на 0 аккаунтах (0 клеток) — сегодня 0, с прошлых суток 0 · готовы к выдаче 0',
    );
  });
});
