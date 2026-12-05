import { z } from 'zod';
import { idValue, formBoolean, optionalFormBoolean } from './common';

/**
 * Человек древа. Все поля необязательны, кроме того, что хоть что-то из имени
 * или прозвища должно быть: безымянный узел на бумаге — пустой прямоугольник.
 * Даты — строкой: «1952», «около 1900», «12.03.1985» — всё законно.
 */
const short = (max: number, what: string) => z.string().trim().max(max, `${what} — длиннее ${max} символов`);

/**
 * Схема СОЗДАНИЯ: у каждого поля умолчание — пустая строка.
 *
 * «Нового человека заводят пустым» — умолчание здесь уместно.
 */
export const familyPersonSchema = z
  .object({
    lastName: short(150, 'Фамилия').default(''),
    firstName: short(150, 'Имя').default(''),
    middleName: short(150, 'Отчество').default(''),
    maidenName: short(150, 'Девичья фамилия').default(''),
    nickname: short(150, 'Как зовут в семье').default(''),
    sex: z.enum(['m', 'f', '']).default(''),
    born: short(100, 'Рождение').default(''),
    birthPlace: short(500, 'Место рождения').default(''),
    died: short(100, 'Смерть').default(''),
    deathPlace: short(500, 'Место смерти').default(''),
    residence: short(500, 'Где жил').default(''),
    occupation: short(1000, 'Род занятий').default(''),
    nationality: short(100, 'Национальность').default(''),
    surnameMeaning: short(2000, 'Значение фамилии').default(''),
    notes: short(4000, 'Заметки').default(''),
    holder: short(150, 'Чей документ').default(''),
    // «Это я» — общим правилом `formBoolean`: под `z.coerce.boolean()` строка
    // 'false' превратилась бы в `true`, и точка отсчёта родства уехала бы на
    // другого человека, а у настоящего «я» флаг снялся бы.
    isSelf: formBoolean.default(false),
  })
  .refine((p) => p.lastName !== '' || p.firstName !== '' || p.nickname !== '', {
    message: 'Впишите хотя бы имя или как зовут в семье',
    path: ['firstName'],
  });

/**
 * Схема ПРАВКИ: те же поля, но БЕЗ умолчаний — «не передали» = «не трогай».
 *
 * ## Почему свой набор, а не «схема создания минус умолчания»
 *
 * Умолчание — решение конкретной схемы, а не свойство поля:
 *
 * - **создание**: «нового человека заводят пустым» — умолчание уместно;
 * - **правка**: «не передали» ≠ «стёрли» — умолчание ЗАТИРАЕТ.
 *
 * Пока схема правки переиспользовала схему создания, отсутствующий ключ
 * приходил ГОТОВЫМ значением (в Zod v4 `.partial()` и `.default()` умолчаний не
 * снимают — замерено на zod 4.6.7), а сервис писал поля безусловно: правка с
 * неполным телом стирала имя, даты, место рождения, занятие, заметки и флаг
 * «это я» — то есть точку отсчёта родства («от этого человека считается
 * родство»). Форма шлёт все поля, поэтому через интерфейс это не видно; видно
 * в прямом вызове Server Action (он зовут POST'ом из чужого браузера — см.
 * `lib/validation/common.ts`).
 *
 * ## Почему набор полей написан дважды
 *
 * Так же, как в правке кредита, платежа, аккаунта и напоминания: схема правки
 * пишется ПОИМЕННО, чтобы у неё не появилось умолчание оттуда. Чтобы две
 * копии списка не разошлись молча, гейт `lib/validation/update-schema.test.ts`
 * сверяет их наборы: «набор полей создания и правки совпадает».
 */
export const familyPersonUpdateSchema = z.object({
  id: idValue(),
  person: z
    .object({
      lastName: short(150, 'Фамилия').optional(),
      firstName: short(150, 'Имя').optional(),
      middleName: short(150, 'Отчество').optional(),
      maidenName: short(150, 'Девичья фамилия').optional(),
      nickname: short(150, 'Как зовут в семье').optional(),
      sex: z.enum(['m', 'f', '']).optional(),
      born: short(100, 'Рождение').optional(),
      birthPlace: short(500, 'Место рождения').optional(),
      died: short(100, 'Смерть').optional(),
      deathPlace: short(500, 'Место смерти').optional(),
      residence: short(500, 'Где жил').optional(),
      occupation: short(1000, 'Род занятий').optional(),
      nationality: short(100, 'Национальность').optional(),
      surnameMeaning: short(2000, 'Значение фамилии').optional(),
      notes: short(4000, 'Заметки').optional(),
      holder: short(150, 'Чей документ').optional(),
      // Тот же разбор флага (`optionalFormBoolean`), но «не передали» остаётся
      // «не передали»: иначе правка без флага сняла бы «это я».
      isSelf: optionalFormBoolean,
    })
    .refine(
      (p) =>
        [p.lastName, p.firstName, p.nickname].some(
          (name) => name !== undefined && name.trim() !== '',
        ),
      {
        message: 'Впишите хотя бы имя или как зовут в семье',
        path: ['firstName'],
      },
    ),
});

/**
 * Создание с необязательной связью к уже существующему человеку — так «добавить
 * ребёнка» делается одним нажатием, а не «создать, потом связать».
 */
export const familyPersonCreateSchema = z.object({
  person: familyPersonSchema,
  link: z
    .object({
      /** К кому привязать нового. */
      anchorId: idValue(),
      /** Кем новый приходится якорю. */
      as: z.enum(['parent', 'child', 'spouse']),
    })
    .optional(),
});

export const familyRelationSchema = z.object({
  kind: z.enum(['parent', 'spouse']),
  fromId: idValue(),
  toId: idValue(),
  // Умолчание — пустая строка, как и было: связь заводят без пометки.
  note: short(200, 'Пометка').default(''),
});

export type FamilyPersonInput = z.infer<typeof familyPersonSchema>;
export type FamilyPersonUpdateInput = z.infer<typeof familyPersonUpdateSchema>;
/** Сама карточка человека в правке — без обёртки `{ id, person }`. */
export type FamilyPersonPatchInput = FamilyPersonUpdateInput['person'];
export type FamilyPersonCreateInput = z.infer<typeof familyPersonCreateSchema>;
export type FamilyRelationInput = z.infer<typeof familyRelationSchema>;
