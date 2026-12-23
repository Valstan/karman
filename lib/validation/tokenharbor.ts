import { z } from 'zod';
import { idValue } from './common';

/**
 * Валидация пула TokenHarbor (заказ владельца 22.12.2026).
 *
 * - `tokenHarborCreateSchema` — форма «Добавить аккаунт»: почта, название
 *   (необязательно) и API-ключ. Ключ проверяется на непустоту и длину; префикс
 *   `thk_live_` не требуется — он лишь типичный вид ключа, а не контракт.
 * - `tokenHarborReportSchema` — тело `POST /api/tokenharbor/keys/report`.
 * - `tokenHarborAllowanceSchema` — разбор ответа официального read-only
 *   эндпоинта `GET https://tokenharbor.ai/api/cli/free-tier`. Поля лимита
 *   проверяются по типам и диапазонам 0..100; отсутствующие необязательные
 *   поля плана читаются как «плана нет».
 * - `tokenHarborRefreshSchema` — необязательное тело внутреннего refresh-роута.
 */

export const tokenHarborCreateSchema = z.object({
  title: z.string().trim().max(200, 'Слишком длинное название').optional().default(''),
  email: z
    .string()
    .trim()
    .min(3, 'Укажите почту')
    .max(320, 'Слишком длинная почта')
    .email('Почта выглядит неверно'),
  apiKey: z
    .string()
    .trim()
    .min(1, 'Укажите API-ключ')
    .max(512, 'Слишком длинный API-ключ'),
});

export const tokenHarborReportSchema = z.object({
  account_id: idValue(),
  outcome: z.enum(['exhausted', 'invalid', 'released'], {
    message: 'outcome: exhausted, invalid или released',
  }),
  reset_at: z
    .string()
    .trim()
    .refine((value) => /^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(Date.parse(value)), {
      message: 'Неверная дата сброса (нужен ISO-момент)',
    })
    .optional(),
});

export const tokenHarborRefreshSchema = z.object({
  userId: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().positive().max(1000).optional(),
});

/** Дата-время ISO из ответа TokenHarbor: строка или null; мусор — ошибка разбора. */
const nullableDateTime = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)), 'Неверная дата в ответе TokenHarbor')
  .nullable()
  .optional()
  .transform((value) => value ?? null);

/**
 * Ответ `GET /api/cli/free-tier`. Обязательные поля лимита — числа/булевы;
 * план и периоды могут быть пустыми (аккаунт без плана / периода).
 */
export const tokenHarborAllowanceSchema = z.object({
  plan_name: z
    .string()
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  on_plan: z.boolean().optional().default(false),
  plan_used_pct: z
    .number()
    .min(0, 'plan_used_pct вне диапазона 0..100')
    .max(100, 'plan_used_pct вне диапазона 0..100')
    .nullable()
    .optional()
    .transform((value) => value ?? 0),
  plan_exhausted: z.boolean().optional().default(false),
  used_pct: z
    .number()
    .min(0, 'used_pct вне диапазона 0..100')
    .max(100, 'used_pct вне диапазона 0..100'),
  exhausted: z.boolean(),
  activated: z.boolean().optional().default(false),
  period_started_at: nullableDateTime,
  period_ends_at: nullableDateTime,
  reset_at: nullableDateTime,
  models: z.unknown().optional(),
  models_enabled: z.unknown().optional(),
});

export type TokenHarborCreateValues = z.infer<typeof tokenHarborCreateSchema>;
export type TokenHarborReportValues = z.infer<typeof tokenHarborReportSchema>;
export type TokenHarborAllowance = z.infer<typeof tokenHarborAllowanceSchema>;
