import { z } from 'zod';
import { money, optionalMoney, dateString, idValue, formBoolean } from './common';

export const PAYMENT_TYPES = ['annuity', 'differentiated', 'other'] as const;
export const CREDIT_STATUSES = ['active', 'overdue', 'closed'] as const;

export const creditCreateSchema = z.object({
  name: z.string().trim().max(200).optional().default(''),
  description: z.string().trim().max(2000).optional().default(''),
  bankId: idValue('Выберите банк'),
  amount: money,
  interestRate: money,
  monthlyPayment: optionalMoney,
  paymentType: z.enum(PAYMENT_TYPES).default('annuity'),
  startDate: dateString,
  status: z.enum(CREDIT_STATUSES).default('active'),
  termMonths: z.coerce.number().int().min(1, 'Минимум 1 месяц').max(600),
  // Сгенерировать график платежей автоматически при создании.
  // Флаг — общим правилом `formBoolean`: под `z.coerce.boolean()` строка 'false'
  // превратилась бы в `true`, и график платежей был бы сгенерирован без спроса.
  generateSchedule: formBoolean.default(true),
});

/**
 * Правка кредита — единственное место, где «поле не передали» и «поле стёрли»
 * должны различаться.
 *
 * ## Почему схема написана ПОИМЕННО, а не через `creditCreateSchema.partial()`
 *
 * В Zod v4 `.partial()` НЕ снимает `.default()` у поля: отсутствующий ключ даёт
 * умолчание. Это уже зафиксировано гейтом `lib/validation/form-boolean.test.ts`
 * (там — для документа) — то есть это не гипотеза, а измеренное поведение.
 *
 * Значит, производная схема правки затирала поля, которых в запросе НЕ было:
 * `name` → '', `description` → '', `paymentType` → 'annuity', `status` →
 * 'active'. Правка кредита без изменений проходила как «успешно сохранено», а
 * кредит терял имя, описание, тип платежей и статус — молча, без единого
 * признака в интерфейсе.
 *
 * ## Правило здесь
 *
 * Умолчаний нет: отсутствующий ключ — `undefined`, сервис такое поле не
 * трогает. «Не передали» ≠ «стёрли». Ровно тот же приём, что и в
 * `paymentUpdateSchema` (там то же самое сделано с `optionalMoney`).
 */
export const creditUpdateSchema = z.object({
  name: z.string().trim().max(200).optional(),
  description: z.string().trim().max(2000).optional(),
  bankId: idValue('Выберите банк').optional(),
  amount: money.optional(),
  interestRate: money.optional(),
  monthlyPayment: optionalMoney.optional(),
  paymentType: z.enum(PAYMENT_TYPES).optional(),
  startDate: dateString.optional(),
  status: z.enum(CREDIT_STATUSES).optional(),
  termMonths: z.coerce.number().int().min(1, 'Минимум 1 месяц').max(600).optional(),
  id: idValue(),
});

export type CreditCreateInput = z.infer<typeof creditCreateSchema>;
export type CreditUpdateInput = z.infer<typeof creditUpdateSchema>;
