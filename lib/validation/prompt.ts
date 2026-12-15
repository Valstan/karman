import { z } from 'zod';
import { isCalendarDate } from '@/lib/calendar';
import { MAX_PROMPT_LENGTH, MAX_PROMPT_TITLE_LENGTH } from '@/lib/prompts/normalize';
import { idValue } from './common';

/**
 * Валидация промтов (заказ владельца 2026-11-06).
 *
 * Ограничения здесь — не прихоть валидатора, а границы колонок в миграции
 * 0025 и потолок, за которым «промт» превращается в документ.
 */

/** Управляющие символы в имени проекта делают раздел нечитаемым. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Имя проекта-раздела: без управляющих символов, до 64 символов. */
const projectName = z
  .string()
  .trim()
  .min(1, 'Укажите проект — без раздела промт некуда положить')
  .max(64, 'Название проекта длиннее 64 символов')
  .refine((value) => !CONTROL_CHARS.test(value), {
    message: 'Название проекта с управляющими символами',
  });

/** Тело промта: обязательное, с потолком длины. */
const promptBody = z
  .string()
  .min(1, 'Промт пуст')
  .max(MAX_PROMPT_LENGTH, `Промт длиннее ${MAX_PROMPT_LENGTH} символов`);

/** Заголовок необязателен: пустой — значит, возьмём первую строку промта. */
const promptTitle = z
  .string()
  .trim()
  .max(MAX_PROMPT_TITLE_LENGTH, `Заголовок длиннее ${MAX_PROMPT_TITLE_LENGTH} символов`)
  .optional()
  .default('');

export const promptCreateSchema = z.object({
  project: projectName,
  title: promptTitle,
  body: promptBody,
  /**
   * Явная привязка: id промта, к которому присоединить этот текст.
   *
   * Нужна, когда Мозг знает, к какой задаче относится план, и не хочет
   * полагаться на узнавание по заголовку (заказ владельца 24.11: пара «начитка
   * + план» лежит одним промтом).
   */
  part_of: idValue('Некорректный id промта').optional(),
});

export const promptIdSchema = idValue('Некорректный id промта');

/**
 * Очистка архива. `before` — необязательная дата 'YYYY-MM-DD': удалить всё
 * архивное старше этой даты. Без даты — очистить архив целиком.
 *
 * Дата проверяется по канону `isCalendarDate` (`lib/calendar.ts`): не только
 * форма, но и существование дня — иначе «удалить старше 31 февраля» уходит
 * в базу, а такую строку `date` не принимает.
 */
export const promptPurgeSchema = z.object({
  before: z
    .string()
    .refine(isCalendarDate, 'Дата в формате ГГГГ-ММ-ДД')
    .optional(),
});
