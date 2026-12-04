/**
 * Статистика мультиаккаунта — ЧИСТЫЕ функции (заказ владельца 05.11).
 *
 * Что хотел владелец: чтобы по активациям было видно не только «сколько на проект»,
 * но и «сколько в день, по скольким проектам, на сколько токенов», рейтинг самых
 * часто активируемых аккаунтов и кривую активности за пару месяцев.
 *
 * Почему отдельный модуль, а не всё в сервисе: цифры считаются из строк журнала
 * `accounts_usage`, и их надо проверять без БД — здесь нет ни запросов, ни часов.
 * Сервис отдаёт готовые строки, компоненты считают по ним (свод, сортировка,
 * непрерывный ряд для графика).
 *
 * Даты — МОСКОВСКИЕ календарные метки ('YYYY-MM-DD'): журнал пишет `used_on` как
 * московскую дату сессии. Арифметика по датам здесь календарная (сдвиг на сутки
 * через Date.UTC), а не часовая: московская дата — это метка, а не инстант.
 *
 * Проекты здесь — ГРУППЫ (заказ владельца 21.11, `lib/accounts/project-groups.ts`):
 * синонимы одного проекта — одна строка, продсервер Сарафана виден отдельно.
 */

import { canonicalProjectName } from '@/lib/accounts/project-groups';

/** Метрика, по которой сортируют таблицу сумм. */
export type DailyMetric = 'activations' | 'projects' | 'tokens';

/** Суммы за один московский день. */
export type DailyUsage = {
  /** Московская дата ('YYYY-MM-DD'). */
  usedOn: string;
  /** Сколько активаций (сессий) было за день. */
  activations: number;
  /** Сколько РАЗНЫХ проектов было задействовано (активации без проекта не считаются). */
  projects: number;
  /** Сколько очков начислено за день (в БД колонка называется tokens). */
  tokens: number;
};

/** Строка журнала активаций в том виде, в котором нужна статистике. */
export type UsageRecord = {
  usedOn: string;
  /**
   * Группа проекта (после сведения синонимов). null — общие очки («brain» и «без
   * проекта»): проектом они не считаются (заказ владельца 21.11).
   */
  group: string | null;
  tokens: number;
};

/**
 * Чемпионат по проектам (заказ владельца 19.11): «проекты типа участвуют в
 * чемпионате по потраченным очкам. Одна игра — это одни сутки. Какой проект больше
 * остальных потратил очков в сутки — тот и выиграл: за 1 место 3 балла, за 2 — 2, за 3 —
 * 1. Таким образом турнирная таблица: кто больше набрал баллов по суткам, тот выше».
 *
 * Очки за сутки — это `tokens` из журнала активаций в сумме по проекту за московский
 * день (то же число, что в разделе «Расход по проектам»).
 *
 * Учитываются ГРУППЫ проектов (заказ владельца 21.11): синонимы одного проекта
 * («Матрица РМЗ» и «MatricaRMZ») — одна строка турнирной таблицы, а не две.
 */
export type ChampionshipRow = {
  /** Название группы проекта. */
  group: string;
  /** Баллы чемпионата: 3 за первое место в сутках, 2 за второе, 1 за третье. */
  points: number;
  /** Очки, потраченные проектом суммарно (за все учтённые сутки). */
  spent: number;
  /** Сколько суток проект был в тройке. */
  topDays: number;
  /** Сколько раз проект был первым за сутки. */
  wins: number;
  /** Сколько суток проект вообще что-то тратил. */
  days: number;
};

/** Строка «проект × сутки» — вход для подсчёта чемпионата. */
export type ProjectDayPoints = {
  usedOn: string;
  /** Название группы проекта (null — проект в чемпионате не участвует). */
  group: string | null;
  /** Очки, потраченные проектом за этот день. */
  points: number;
};

/** Баллы за места в суточном заезде: первое — 3, второе — 2, третье — 1. */
export const CHAMPIONSHIP_SCORES = [3, 2, 1] as const;

/** Лидер одного дня: проект, его очки и набранный балл. */
export type ChampionshipDayLeader = {
  /** Название группы проекта. */
  group: string;
  /** Очки, потраченные проектом за сутки. */
  points: number;
  /** Балл за место в этот день. */
  score: number;
};

/**
 * Свести строки «проект × день» в карту «день → проекты с очками» и отсортировать
 * проекты дня: больше очков — выше; при равенстве — по названию (чтобы порядок не
 * прыгал между прогонами).
 */
function groupChampionshipByDay(rows: ProjectDayPoints[]): Map<string, { group: string; points: number }[]> {
  const byDay = new Map<string, Map<string, { group: string; points: number }>>();
  for (const row of rows) {
    // Проект без очков балла не приносит, и активация без проекта в чемпионате
    // не участвует.
    if (row.group === null || row.points <= 0) continue;
    const day = byDay.get(row.usedOn) ?? new Map<string, { group: string; points: number }>();
    const current = day.get(row.group) ?? {
      group: row.group,
      points: 0,
    };
    current.points += row.points;
    day.set(row.group, current);
    byDay.set(row.usedOn, day);
  }
  const ranked = new Map<string, { group: string; points: number }[]>();
  for (const [usedOn, day] of byDay) {
    ranked.set(
      usedOn,
      [...day.values()].sort((a, b) => b.points - a.points || a.group.localeCompare(b.group)),
    );
  }
  return ranked;
}

/**
 * Турнирная таблица чемпионата по проектам.
 *
 * За каждый московский день тройка лидеров по потраченным очкам получает 3, 2 и 1
 * балл; баллы по дням суммируются. Порядок таблицы: больше баллов — выше; при
 * равенстве — больше суммарно потраченных очков; затем по названию.
 */
export function buildChampionship(rows: ProjectDayPoints[]): ChampionshipRow[] {
  const ranked = groupChampionshipByDay(rows);
  const totals = new Map<string, ChampionshipRow>();

  for (const day of ranked.values()) {
    day.forEach((project, index) => {
      const row = totals.get(project.group) ?? {
        group: project.group,
        points: 0,
        spent: 0,
        topDays: 0,
        wins: 0,
        days: 0,
      };
      row.spent += project.points;
      row.days += 1;
      const score = CHAMPIONSHIP_SCORES[index];
      if (score !== undefined) {
        row.points += score;
        row.topDays += 1;
        if (index === 0) row.wins += 1;
      }
      totals.set(project.group, row);
    });
  }

  return [...totals.values()].sort(
    (a, b) =>
      b.points - a.points ||
      b.spent - a.spent ||
      a.group.localeCompare(b.group),
  );
}

/**
 * Лидеры последних учтённых суток — строка «кто выиграл вчера» над таблицей.
 * Пусто, если в журнале нет ни одной строки с очками.
 */
export function championshipLeaders(rows: ProjectDayPoints[]): {
  usedOn: string;
  leaders: ChampionshipDayLeader[];
} {
  const ranked = groupChampionshipByDay(rows);
  const days = [...ranked.keys()].sort((a, b) => (a < b ? 1 : -1));
  const usedOn = days[0];
  if (!usedOn) return { usedOn: '', leaders: [] };
  const leaders = ranked.get(usedOn)!.slice(0, CHAMPIONSHIP_SCORES.length).map((project, index) => ({
    group: project.group,
    points: project.points,
    score: CHAMPIONSHIP_SCORES[index]!,
  }));
  return { usedOn, leaders };
}

/**
 * Свод журнала по дням: активации, задействованные проекты, токены.
 *
 * Одна строка журнала = одна сессия активации (окно 24 ч с момента, значит за
 * московские сутки аккаунт активируется не более одного раза — см.
 * `docs/minimax.md`). Значит «активаций за день» и «сколько аккаунтов
 * активировано» — одно и то же число.
 *
 * Дни без активаций в выдаче НЕ появляются: их дорисует `fillDailySeries`.
 */
export function aggregateDailyUsage(rows: UsageRecord[]): DailyUsage[] {
  const days = new Map<string, { activations: number; tokens: number; projects: Set<string> }>();
  for (const row of rows) {
    const day = days.get(row.usedOn) ?? {
      activations: 0,
      tokens: 0,
      projects: new Set<string>(),
    };
    day.activations += 1;
    day.tokens += row.tokens;
    // Общие очки (комната Мозга, «без проекта») проектом не считаются: их счёт
    // размазан по проектам программирования, но «проектом» Мозг не является.
    if (row.group !== null) day.projects.add(row.group);
    days.set(row.usedOn, day);
  }
  return [...days.entries()]
    .map(([usedOn, day]) => ({
      usedOn,
      activations: day.activations,
      projects: day.projects.size,
      tokens: day.tokens,
    }))
    .sort(byDateDesc);
}

/**
 * Непрерывный ряд за `count` дней, заканчивающийся `endDate` (московская дата).
 *
 * Дни без активаций дорисовываются нулями: иначе кривая графика рвётся, и по
 * ней нельзя понять, что в какой-то день работы не было.
 *
 * `notBefore` — первый день, за который данные ЕСТЬ. Дни до него в ряд не
 * входят: там не «ноль», там «нет данных» (лежера ещё не было), и рисовать
 * ноль — значит соврать. Без этого параметра поведение прежнее: ровно `count`
 * дней.
 */
export function fillDailySeries(
  days: DailyUsage[],
  count: number,
  endDate: string,
  notBefore?: string | null,
): DailyUsage[] {
  const byDate = new Map(days.map((day) => [day.usedOn, day]));
  const series: DailyUsage[] = [];
  let start = shiftDate(endDate, -(count - 1));
  if (notBefore && notBefore > start) start = notBefore;
  for (let offset = 0; offset < count; offset += 1) {
    const usedOn = shiftDate(start, offset);
    if (usedOn > endDate) break;
    series.push(byDate.get(usedOn) ?? { usedOn, activations: 0, projects: 0, tokens: 0 });
  }
  return series;
}

/** Сортировка таблицы сумм по метрике. При равенстве — свежие дни сверху. */
export function sortDailyUsage(
  rows: DailyUsage[],
  metric: DailyMetric,
  direction: 'asc' | 'desc',
): DailyUsage[] {
  const sign = direction === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const diff = a[metric] - b[metric];
    if (diff !== 0) return diff * sign;
    return byDateDesc(a, b);
  });
}

/**
 * Разбор московской даты `YYYY-MM-DD` на части — ОДНО место в модуле.
 *
 * Правило было написано дважды, рядом: `shiftDate` и `dayNumber` делили строку
 * по `-` и проверяли результат одинаково — двумя копиями одного и того же
 * разбора. Копии разъезжаются молча: правка одной (например, «дата без
 * времени» против «дата с временем») не трогает вторую, и один счётчик
 * принимает строку, а другой — нет.
 */
function parseYmd(date: string): { year: number; month: number; day: number } {
  const parts = date.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) {
    throw new Error(`Некорректная московская дата: ${date}`);
  }
  return { year, month, day };
}

/** Календарный сдвиг московской даты на целые сутки. */
export function shiftDate(usedOn: string, days: number): string {
  const { year, month, day } = parseYmd(usedOn);
  const shifted = new Date(Date.UTC(year, month - 1, day) + days * 86_400_000);
  const yyyy = String(shifted.getUTCFullYear());
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(shifted.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Календарный номер даты — число суток от эпохи (московские даты без времени).
 *
 * Единственный счётчик дней в модуле: раньше он был заведён отдельно в
 * `weekly.ts`, а сдвиг даты — ещё и своей копией в `rotation.ts`. Две реализации
 * одного и того же счёта разъезжались молча; теперь обе считают отсюда.
 */
export function dayNumber(date: string): number {
  const { year, month, day } = parseYmd(date);
  return Date.UTC(year, month - 1, day) / 86_400_000;
}

function byDateDesc(a: DailyUsage, b: DailyUsage): number {
  if (a.usedOn === b.usedOn) return 0;
  return a.usedOn < b.usedOn ? 1 : -1;
}

/** Проект для выпадающего списка: id и название. */
export type ProjectChoice = { id: number; name: string };

/** Сколько раз группа проекта попала в активации (по журналу). */
export type ProjectUsageCount = {
  /** Название группы проекта (после сведения синонимов, см. `project-groups.ts`). */
  group: string;
  activations: number;
  tokens: number;
};

/**
 * Проекты в порядке «чаще всего используемые сверху» (заказ владельца 05.11):
 * в списке выбора проекта самые ходовые должны быть наверху — иначе каждый раз
 * приходится искать нужный глазами.
 *
 * Порядок: число активаций (как часто берут), при равенстве — токены (куда уходит
 * больше), потом название — чтобы список не прыгал между прогонами.
 *
 * Считается по ГРУППАМ проектов (заказ владельца 21.11): «Матрица РМЗ» и
 * «MatricaRMZ» — один проект, и в списке выбора они стоят рядом.
 *
 * Проект без единой активации уходит вниз (нули), «Без проекта» в список не
 * входит вовсе — его владелец ставит первым вручную.
 */
export function sortProjectsByUsage<T extends ProjectChoice>(
  projects: T[],
  usage: ProjectUsageCount[],
): T[] {
  const counts = new Map<string, { activations: number; tokens: number }>();
  for (const row of usage) {
    counts.set(row.group, { activations: row.activations, tokens: row.tokens });
  }
  return [...projects].sort((a, b) => {
    const left = counts.get(canonicalProjectName(a.name) ?? '');
    const right = counts.get(canonicalProjectName(b.name) ?? '');
    const leftActivations = left?.activations ?? 0;
    const rightActivations = right?.activations ?? 0;
    if (leftActivations !== rightActivations) return rightActivations - leftActivations;
    const leftTokens = left?.tokens ?? 0;
    const rightTokens = right?.tokens ?? 0;
    if (leftTokens !== rightTokens) return rightTokens - leftTokens;
    return a.name.localeCompare(b.name);
  });
}
