import { z } from 'zod';
import { idValue } from './common';

/**
 * Адрес сайта: только http/https (аудит #057, I2).
 *
 * Поле попадает в `href` в общем справочнике, то есть значение, записанное любым
 * вошедшим, показывается владельцу. `javascript:`/`data:` React сам срезает при записи в
 * DOM (находка была опровергнута именно этим), но полагаться на `sanitizeURL` — значит
 * держать безопасность на версии библиотеки; allowlist протокола стоит копей и делает
 * класс невозможным в принципе, а не только в текущей сборке.
 */
const httpUrl = z
  .string()
  .trim()
  .max(200)
  .refine((value) => {
    try {
      const protocol = new URL(value).protocol;
      return protocol === 'http:' || protocol === 'https:';
    } catch {
      return false;
    }
  }, 'Адрес должен начинаться с http:// или https://')
  .optional()
  .nullable();

export const bankCreateSchema = z.object({
  name: z.string().trim().min(1, 'Введите название').max(200),
  address: z.string().trim().max(2000).optional().nullable(),
  phone: z.string().trim().max(20).optional().nullable(),
  email: z.string().trim().max(254).optional().nullable(),
  website: httpUrl,
});

/**
 * Правка банка — схема написана ПОИМЕННО, а не через `bankCreateSchema.partial()`.
 *
 * В Zod v4 `.partial()` умолчаний НЕ снимает: отсутствующий ключ приходит
 * готовым значением. Сегодня у схемы создания умолчаний нет, поэтому поведение
 * прежнее, но одна строка `.default('')` — и правка начала бы затирать поля,
 * которых в запросе не было (как в кредитах, промт КАРМАНА #964). Набор полей
 * и требования — как прежде: `name` в правке необязателен (его снимал
 * `.partial()`), остальные — как в создании.
 */
export const bankUpdateSchema = z.object({
  id: idValue(),
  name: z.string().trim().min(1, 'Введите название').max(200).optional(),
  address: z.string().trim().max(2000).optional().nullable(),
  phone: z.string().trim().max(20).optional().nullable(),
  email: z.string().trim().max(254).optional().nullable(),
  website: httpUrl,
});

export type BankCreateInput = z.infer<typeof bankCreateSchema>;
export type BankUpdateInput = z.infer<typeof bankUpdateSchema>;
