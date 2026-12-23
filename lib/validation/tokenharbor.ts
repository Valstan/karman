import { z } from 'zod';

/**
 * Добавление аккаунта TokenHarbor (заказ владельца 23.12.2026).
 *
 * Название — человеческая метка для списка; API-ключ — секрет, он уходит
 * в сервис и шифруется до записи в БД. Пробелы в ключе запрещены: ключ
 * копируется в буфер как есть, и случайный перевод строки из письма не должен
 * попасть в секрет.
 */
export const tokenHarborCreateSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Введите название ключа')
    .max(120, 'Название — не длиннее 120 символов'),
  apiKey: z
    .string()
    .trim()
    .min(8, 'Введите API-ключ')
    .max(500, 'API-ключ слишком длинный')
    .regex(/^\S+$/, 'API-ключ не должен содержать пробелы'),
});

export type TokenHarborCreateInput = z.infer<typeof tokenHarborCreateSchema>;
