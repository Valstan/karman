/**
 * Человек древа семьи — набор полей ОДИН раз.
 *
 * ## Что было дублем
 *
 * «Из каких полей состоит человек древа» было написано в проекте ДЕВЯТЬЮ
 * копиями, и все девять — рядом, в пределах одного экрана:
 *
 *  1. `lib/validation/family.ts` → `familyPersonSchema` (создание);
 *  2. `lib/validation/family.ts` → `familyPersonUpdateSchema.shape.person`
 *     (правка);
 *  3. `lib/family/kinship.ts` → `TreePerson` (тип, который видит клиент);
 *  4. `lib/db/schema.ts` → `family_person` (колонки таблицы);
 *  5. `lib/services/family.ts` → `toPerson` (чтение из БД);
 *  6. `lib/services/family.ts` → `personValues` (запись в БД);
 *  7. `components/app/family-person-dialog.tsx` → `PersonFormValues` (тип формы);
 *  8. `components/app/family-person-dialog.tsx` → `EMPTY` (пустая форма);
 *  9. `components/app/family-person-dialog.tsx` → `fromPerson` (разбор формы).
 *
 * Копии 5, 6, 8, 9 совпадали БАЙТ В БАЙТ — по 17 полей, в одном порядке.
 *
 * ## Чем это грозит
 *
 * Копия правила разъезжается МОЛЧА: поле, добавленное в одну, в другую не
 * попадает — и потеря обнаруживается только по последствиям:
 *
 * - поле добавлено в СХЕМУ, но не в `personValues` → значение принимается,
 *   проверяется и **молча не пишется** в БД: человек в древе такой, каким его
 *   сделали, а данные о нём — нет;
 * - поле добавлено в `personValues`, но не в форму → править его нечем;
 * - поле добавлено в форму, но не в `personValues` → правка его не поставит.
 *
 * Гейт на «одно место» (`lib/security/one-source.test.ts`) эту находку НЕ видел:
 * он следит за СИМВОЛАМИ (функциями и константами), а набор полей — это список
 * имён в объектном литерале. Сверять такие списки было нечем — и сверяла их
 * одна проверка: `lib/validation/update-schema.test.ts`, и только для древа
 * семьи, и только две копии из девяти (обе — в одном файле).
 *
 * ## Что стало
 *
 * Набор полей объявлен ОДИН раз — здесь. Остальное ВЫВОДИТСЯ из него:
 *
 * - `TreePerson` — тип, который видит клиент: `{ id, sortOrder }` плюс поля;
 * - `PersonFormValues` — тип формы: те же поля;
 * - `EMPTY` — пустая форма: те же поля с пустыми значениями;
 * - `fromPerson` — разбор формы: те же поля;
 * - `toPerson` / `personValues` — чтение и запись: те же поля.
 *
 * Схемы Zod (`lib/validation/family.ts`) и таблица (`lib/db/schema.ts`)
 * остались написанными руками — у каждого поля там СВОЙ тип и СВОЁ
 * умолчание, и выводить их из списка имён нельзя. Их наборы сверяет гейт
 * `lib/family/person-fields.test.ts`: поле в схеме, которого нет в каноне, —
 * это поле, которое молча потеряется при записи.
 *
 * ## Почему список имён, а не готовые значения
 *
 * `FAMILY_PERSON_DEFAULTS` несёт ТИПЫ полей (у `sex` — `'m' | 'f' | ''`, у
 * `isSelf` — `boolean`), а сами значения пустые. Типы нужны типам (`TreePerson`,
 * `PersonFormValues`), значения — пустой форме. Одно объявление даёт и то, и
 * другое.
 */

/** Пол человека древа: 'm' | 'f' | '' (не указан). */
export type FamilyPersonSex = 'm' | 'f' | '';

/**
 * Имена полей человека древа — 17 штук.
 *
 * Порядок — как в карточке: сначала имя, потом «как зовут», потом даты, потом
 * «где жил» и «род занятий», в конце — «чей документ» и флаг «это я».
 */
export const FAMILY_PERSON_FIELDS = [
  'lastName',
  'firstName',
  'middleName',
  'maidenName',
  'nickname',
  'sex',
  'born',
  'birthPlace',
  'died',
  'deathPlace',
  'residence',
  'occupation',
  'nationality',
  'surnameMeaning',
  'notes',
  'holder',
  'isSelf',
] as const;

/** Имя одного поля человека древа. */
export type FamilyPersonField = (typeof FAMILY_PERSON_FIELDS)[number];

/**
 * Пустые значения человека — по одному на каждое поле канона.
 *
 * Типы здесь настоящие (не выведены из `''`), потому что из этого объекта
 * берётся ТИП полей: `sex` — это `'m' | 'f' | ''`, а не строка, а `isSelf` —
 * это `boolean`, а не строка. `satisfies` — проверка компилятора: у списка
 * полей и у пустых значений должны быть ОДИНАКОВЫЕ ключи, и лишний ключ
 * здесь — ошибка типизации, а не молчание.
 */
export const FAMILY_PERSON_DEFAULTS = {
  lastName: '' as string,
  firstName: '' as string,
  middleName: '' as string,
  maidenName: '' as string,
  nickname: '' as string,
  sex: '' as FamilyPersonSex,
  born: '' as string,
  birthPlace: '' as string,
  died: '' as string,
  deathPlace: '' as string,
  residence: '' as string,
  occupation: '' as string,
  nationality: '' as string,
  surnameMeaning: '' as string,
  notes: '' as string,
  holder: '' as string,
  isSelf: false as boolean,
} satisfies Record<FamilyPersonField, string | boolean>;

/** Значения человека древа — по типам из `FAMILY_PERSON_DEFAULTS`. */
export type FamilyPersonValues = typeof FAMILY_PERSON_DEFAULTS;

/** Пустой человек: все поля на месте, значения — пустые. */
export function emptyPersonValues(): FamilyPersonValues {
  return { ...FAMILY_PERSON_DEFAULTS };
}

/**
 * Взять поля человека из объекта — по именам, без перечисления.
 *
 * ## Зачем так, а не объектом руками
 *
 * Явный литерал `{ lastName: p.lastName, … }` — это копия правила: в ней
 * можно ОШИБИТЬСЯ, и типы это не поймают (все поля строковые — переставить
 * `nickname` и `middleName` не ошибка компилятора, а тихая порча данных).
 * Здесь перестановка невозможна по построению: поле берётся по ИМЕНИ.
 *
 * ## Чего функция НЕ делает
 *
 * Не отбрасывает отсутствующие поля и не подставляет умолчания. Отсутствующий
 * ключ даёт `undefined` — то есть «не передали» (в правке это «не трогай»:
 * Drizzle такую колонку не трогает), а не «стёрли». Умолчания — свойство
 * схемы, а не этого списка.
 */
export function pickPersonFields<T extends Record<string, unknown>>(
  source: T,
): Pick<T, Extract<FamilyPersonField, keyof T>> {
  const out: Record<string, unknown> = {};
  for (const field of FAMILY_PERSON_FIELDS) {
    out[field] = source[field];
  }
  return out as Pick<T, Extract<FamilyPersonField, keyof T>>;
}
