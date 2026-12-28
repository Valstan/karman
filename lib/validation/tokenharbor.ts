import { z } from 'zod';

/**
 * Добавление аккаунта TokenHarbor (заказ владельца 23.12.2026).
 *
 * Название — человеческая метка для списка; API-ключ — секрет, он уходит
 * в сервис и шифруется до записи в БД. Пробелы в ключе запрещены: ключ
 * копируется в буфер как есть, и случайный перевод строки из письма не должен
 * попасть в секрет.
 */
const tokenHarborNameSchema = z
  .string()
  .trim()
  .min(1, 'Введите название ключа')
  .max(120, 'Название — не длиннее 120 символов');

const tokenHarborKeySchema = z
  .string()
  .trim()
  .min(8, 'Введите API-ключ')
  .max(500, 'API-ключ слишком длинный')
  .regex(/^\S+$/, 'API-ключ не должен содержать пробелы');

export const tokenHarborCreateSchema = z.object({
  name: tokenHarborNameSchema,
  apiKey: tokenHarborKeySchema,
});

export type TokenHarborCreateInput = z.infer<typeof tokenHarborCreateSchema>;

/**
 * Изменение аккаунта: название обязательно, ключ — необязателен. Пустая
 * строка ключа означает «оставить текущий»; непустая — заменить.
 */
export const tokenHarborUpdateSchema = z.object({
  // Поля правки написаны явно, а не ссылками на схемы создания: в Zod v4
  // наследование не снимает .default(), и «не передали» ≠ «стёрли».
  name: z
    .string()
    .trim()
    .min(1, 'Введите название ключа')
    .max(120, 'Название — не длиннее 120 символов'),
  apiKey: z
    .union([
      z
        .string()
        .trim()
        .min(8, 'Введите API-ключ')
        .max(500, 'API-ключ слишком длинный')
        .regex(/^\S+$/, 'API-ключ не должен содержать пробелы'),
      z.literal(''),
    ])
    .optional(),
});

export type TokenHarborUpdateInput = z.infer<typeof tokenHarborUpdateSchema>;

/**
 * Проект активации — свободный текст (сарафан, матрица РМЗ, …). Пустая
 * строка означает «проект не указан»; длиннее 120 символов не пишем.
 */
export const tokenHarborProjectSchema = z
  .string()
  .trim()
  .max(120, 'Проект — не длиннее 120 символов');

/** Общий пароль аккаунтов TokenHarbor (один на владельца). */
export const tokenHarborPasswordSchema = z.object({
  password: z
    .string()
    .min(1, 'Введите пароль')
    .max(500, 'Пароль слишком длинный')
    .refine((value) => value.trim().length > 0, 'Введите пароль'),
});

export type TokenHarborPasswordInput = z.infer<typeof tokenHarborPasswordSchema>;

/** Пакетное добавление: максимум аккаунтов за один раз. */
export const TOKENHARBOR_BATCH_MAX = 200;

export const tokenHarborBatchSchema = z.object({
  text: z.string().max(200_000, 'Список слишком большой'),
});

/**
 * Доклад потребителя о ключе: исчерпан, недействителен, освобождён или
 * временно ограничен по частоте. Аккаунт можно указать id или самим ключом:
 * сторож DSH знает ключ, который стоит в провайдере, а не id аккаунта.
 */
export const tokenHarborReportSchema = z
  .object({
    account_id: z.number().int().positive('Некорректный id аккаунта').optional(),
    key: z
      .string()
      .trim()
      .min(8, 'Введите API-ключ')
      .max(500, 'API-ключ слишком длинный')
      .regex(/^\S+$/, 'API-ключ не должен содержать пробелы')
      .optional(),
    outcome: z.enum(['exhausted', 'invalid', 'released', 'rate_limited']),
    reset_at: z.string().datetime().optional(),
  })
  .refine((value) => value.account_id !== undefined || value.key !== undefined, {
    message: 'Нужен account_id или key',
  });

export type TokenHarborReportInput = z.infer<typeof tokenHarborReportSchema>;

export type TokenHarborBatchParseResult =
  | { ok: true; items: TokenHarborCreateInput[] }
  | { ok: false; error: string };

/**
 * Пакетное добавление (заказ владельца 23.12.2026): аккаунты идут блоками,
 * каждый блок — две строки «название» и «API-ключ», блоки разделены пустой
 * строкой. Ошибка в любом блоке отменяет весь пакет: иначе владелец не знает,
 * какой ключ из списка уже лёг в базу.
 *
 * Проверка ключа — та же схема, что у одиночной формы, чтобы правила не
 * разошлись: trim, длина, запрет пробелов.
 */
export function parseTokenHarborAccountList(text: string): TokenHarborBatchParseResult {
  const blocks = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .join('\n')
    .split(/\n{2,}/)
    .map((block) => block.split('\n').filter(Boolean))
    .filter((lines) => lines.length > 0);

  if (blocks.length === 0) {
    return { ok: false, error: 'Вставьте список аккаунтов' };
  }
  if (blocks.length > TOKENHARBOR_BATCH_MAX) {
    return {
      ok: false,
      error: `Слишком много аккаунтов: за раз можно добавить не больше ${TOKENHARBOR_BATCH_MAX}`,
    };
  }

  const items: TokenHarborCreateInput[] = [];
  const seenNames = new Set<string>();
  const seenKeys = new Set<string>();

  for (const [index, lines] of blocks.entries()) {
    const number = index + 1;
    if (lines.length !== 2) {
      return {
        ok: false,
        error: `Аккаунт №${number}: нужно ровно две строки — название и API-ключ (сейчас — ${lines.length})`,
      };
    }
    const parsed = tokenHarborCreateSchema.safeParse({ name: lines[0], apiKey: lines[1] });
    if (!parsed.success) {
      return {
        ok: false,
        error: `Аккаунт №${number}: ${parsed.error.issues[0]?.message ?? 'некорректные данные'}`,
      };
    }
    if (seenNames.has(parsed.data.name)) {
      return {
        ok: false,
        error: `Аккаунт №${number}: название «${parsed.data.name}» уже встречается в списке`,
      };
    }
    if (seenKeys.has(parsed.data.apiKey)) {
      return {
        ok: false,
        error: `Аккаунт №${number}: этот API-ключ уже встречается в списке`,
      };
    }
    seenNames.add(parsed.data.name);
    seenKeys.add(parsed.data.apiKey);
    items.push(parsed.data);
  }

  return { ok: true, items };
}
