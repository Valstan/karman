const moneyFormatter = new Intl.NumberFormat('ru-RU', {
  style: 'currency',
  currency: 'RUB',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const numberFormatter = new Intl.NumberFormat('ru-RU', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function formatMoney(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') {
    return '—';
  }
  const n = Number(value);
  return Number.isFinite(n) ? moneyFormatter.format(n) : '—';
}

/**
 * 'YYYY-MM-DD' → 'DD.MM.YYYY'; null, если значение не дата.
 *
 * Единственная реализация разбора даты в проекте: и таблица документов, и
 * карточка документа, и выгрузка круга печатают дату по этому правилу. Правило
 * было написано трижды — здесь, в `lib/profile/fields.ts` и своей копией в
 * `app/(app)/documents/[id]/page.tsx`, — и правка одной копии молча расходилась
 * с остальными.
 *
 * Разбор СТРОГИЙ (`^ГГГГ-ММ-ДД$`), а не `split('-')`: у метки времени
 * `split` отдавал день вместе с хвостом, и строка `2026-09-03 05:44:50+00`
 * печаталась как `03 05:44:50+00.09.2026`. Здесь такая строка — не дата и
 * возвращается как есть.
 */
export function formatIsoDate(value: string | null | undefined): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? '');
  return match ? `${match[3]}.${match[2]}.${match[1]}` : null;
}

/**
 * 'YYYY-MM-DD' → 'DD.MM.YYYY' (без таймзонных конверсий).
 *
 * Только для колонок типа `date`. Метке времени (`timestamptz`) этот формат
 * не подходит: для меток времени — `formatDateTime` ниже.
 */
export function formatDate(value: string | null | undefined): string {
  if (!value) {
    return '—';
  }
  return formatIsoDate(value) ?? value;
}

/**
 * Метка времени → 'DD.MM.YYYY ЧЧ:ММ' в местном времени браузера/сервера.
 *
 * Принимает и `2026-09-03 05:44:50.19+00` (так timestamptz приезжает из
 * Postgres в режиме `mode: 'string'`), и ISO с `T`. Время здесь не украшение:
 * времянка живёт 30 минут, а сессия паспорта — час, и одна дата про них
 * не отвечает ни на один вопрос.
 */
export function formatDateTime(value: string | null | undefined): string {
  if (!value) {
    return '—';
  }
  const d = new Date(toIso(value));
  if (Number.isNaN(d.getTime())) {
    return value;
  }
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * Приводит метку времени Postgres к строке, которую разбирает `Date`.
 *
 * Три отличия, и каждое поодиночке даёт Invalid Date, а не сдвиг:
 * пробел вместо `T`; смещение `+00` без минут (ISO требует `+00:00`);
 * микросекунды — шесть знаков после запятой вместо трёх.
 */
function toIso(value: string): string {
  return value
    .replace(' ', 'T')
    .replace(/(\.\d{3})\d+/, '$1')
    .replace(/([+-]\d{2})$/, '$1:00');
}

/**
 * 'YYYY-MM-DD' → 'DD.MM' — короткая подпись даты (заголовок диапазона).
 *
 * Единая реализация: подпись «20.11 → 21.11» была заведена дважды, своими
 * копиями в двух сервисах «Минимакса» (бонусный обход и трафик), и правка
 * одной из них молча расходилась со второй.
 */
export function formatShortDate(value: string): string {
  return `${value.slice(8, 10)}.${value.slice(5, 7)}`;
}

/**
 * Целое число с неразрывным пробелом между разрядами — так владелец привык
 * читать очки и счётчики.
 *
 * Правило было написано дважды, своими копиями в двух сервисах «Минимакса»
 * (`lib/accounts/traffic.ts` и `lib/accounts/pool-stats.ts`), и правка одной
 * молча расходилась со второй. Теперь оно одно — здесь.
 *
 * Разделитель разрядов — неразрывный пробел (U+00A0): обычным пробелом та же
 * строка не совпадёт, поэтому ожидания в тестах собираются этой же функцией.
 */
export function formatNumber(value: number): string {
  return value.toLocaleString('ru-RU');
}

export function formatPercent(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') {
    return '—';
  }
  const n = Number(value);
  return Number.isFinite(n) ? `${numberFormatter.format(n)}%` : '—';
}

/**
 * Русское окончание по числу: 1 клетка / 2 клетки / 5 клеток.
 *
 * Правило было написано дважды: своей копией в `lib/accounts/pool-stats.ts` и
 * встроенной строкой в калькуляторе досрочного погашения
 * (`components/app/early-repayment-calculator.tsx`) — там было «1 год / 2 года /
 * 5 лет» своей строкой. Две копии разъезжаются молча: правка одной не трогает
 * вторую, и в одном месте число читается «2 клетки», а в другом «2 клетки» до
 * первого изменения — а потом «2 клетки» и «2 клеткы».
 *
 * Теперь правило одно — здесь, рядом с `formatNumber`, который печатает само
 * число. Гейт на «правило живёт в одном месте» — `lib/security/one-source.test.ts`.
 *
 * Правило русского счёта: 1, 21, 31 → одна форма; 2–4, 22–24 → вторая;
 * всё остальное (0, 5–20, 25–30, …) → третья.
 */
export function plural(count: number, one: string, few: string, many: string): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
  return many;
}
