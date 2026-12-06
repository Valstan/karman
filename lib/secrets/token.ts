import { randomBytes } from 'node:crypto';
import { hashSecret, looksLikePrefixed } from './secret-key';

/**
 * Токены доступа проектов к секретам. Сам токен показывается владельцу один раз
 * при создании; в БД хранится ТОЛЬКО SHA-256-хэш. Токен высокоэнтропийный
 * (256 бит) — перебор невозможен, проверка идёт точным поиском по хэшу.
 *
 * Правила «как хэшируется секретная строка» и «как она отсевается по форме»
 * живут в ОДНОМ месте — `lib/secrets/secret-key.ts`. Здесь — только префикс и
 * энтропия этого класса строк; копия правила была бы дублем (промт КАРМАНА #1421).
 *
 * Чистый модуль (без `server-only`) — юнит-тестируется.
 */

const TOKEN_PREFIX = 'skm_'; // secrets-key-manager
const PREFIX_SHOWN = 12; // сколько символов токена показываем в UI для опознания

export type GeneratedToken = { token: string; prefix: string; hash: string };

/** SHA-256-хэш токена (hex) — то, что лежит в БД. Канон — `lib/secrets/secret-key.ts`. */
export function hashToken(token: string): string {
  return hashSecret(token);
}

/** Новый токен: `skm_<base64url(32B)>`. Возвращает сам токен (показать раз), prefix и хэш. */
export function generateToken(): GeneratedToken {
  const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  return { token, prefix: token.slice(0, PREFIX_SHOWN), hash: hashToken(token) };
}

/** Похоже ли значение на наш токен (быстрый отсев до запроса в БД). */
export function looksLikeToken(value: string): boolean {
  return looksLikePrefixed(value, TOKEN_PREFIX);
}
