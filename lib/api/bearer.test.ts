import { describe, expect, it } from 'vitest';
import { timingSafeEqual } from 'node:crypto';
import { bearerValue, secretsEqual } from './bearer';

/**
 * Прежняя копия правила — ровно та, что была написана в `lib/prompts/auth.ts`,
 * `lib/hotline/auth.ts` и `lib/prompts/section-auth.ts` своими копиями.
 * Оставлена здесь как ЭТАЛОН: новая реализация обязана вести себя так же,
 * иначе это не «сведение к одному месту», а смена контракта.
 */
function legacyCheck(authHeader: string | null | undefined, secret: string): boolean {
  const prefix = 'Bearer ';
  if (!authHeader || !authHeader.startsWith(prefix)) {
    return false;
  }
  const provided = Buffer.from(authHeader.slice(prefix.length));
  const expected = Buffer.from(secret);
  if (provided.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(provided, expected);
}

/** Новая реализация в том же виде, в каком её зовут каналы. */
function newCheck(authHeader: string | null | undefined, secret: string): boolean {
  const provided = bearerValue(authHeader);
  if (provided === null) {
    return false;
  }
  return secretsEqual(provided, secret);
}

/**
 * Контракт машинных каналов (Мозг, relay Телефона, раздел библиотеки): схема
 * `Bearer` — ровно так, с одним пробелом, регистр важен; значение берётся как
 * есть. Тест держит границу, потому что раньше это правило жило в трёх копиях
 * и правка одной разъезжалась с двумя другими.
 */
describe('bearerValue', () => {
  it('Bearer <токен> → токен', () => {
    expect(bearerValue('Bearer skm_secret')).toBe('skm_secret');
  });

  it('схема чувствительна к регистру', () => {
    expect(bearerValue('bearer skm_secret')).toBeNull();
    expect(bearerValue('BEARER skm_secret')).toBeNull();
    expect(bearerValue('BeArEr skm_secret')).toBeNull();
  });

  it('схема должна быть ровно «Bearer »', () => {
    expect(bearerValue('Bearer')).toBeNull();
    expect(bearerValue('Bearer skm')).toBe('skm');
    expect(bearerValue('Basic skm_secret')).toBeNull();
    expect(bearerValue('skm_secret')).toBeNull();
  });

  it('нет заголовка, пусто или токен пустой → null', () => {
    expect(bearerValue(null)).toBeNull();
    expect(bearerValue(undefined)).toBeNull();
    expect(bearerValue('')).toBeNull();
    expect(bearerValue('Bearer ')).toBeNull();
  });

  it('значение берётся как есть, без обрезки', () => {
    // Токен с пробелом не совпадёт ни с одним секретом — это отказ, а не обход.
    expect(bearerValue('Bearer a b')).toBe('a b');
    expect(bearerValue('Bearer  skm_secret')).toBe(' skm_secret');
  });
});

describe('secretsEqual', () => {
  it('одинаковые строки равны, разные — нет', () => {
    expect(secretsEqual('same', 'same')).toBe(true);
    expect(secretsEqual('one', 'two')).toBe(false);
  });

  it('разной длины — false, без исключения', () => {
    expect(secretsEqual('short', 'longer-value')).toBe(false);
    expect(secretsEqual('', 'x')).toBe(false);
    expect(secretsEqual('x', '')).toBe(false);
  });

  it('кириллица и спецсимволы сравниваются как есть', () => {
    expect(secretsEqual('секрет-значение', 'секрет-значение')).toBe(true);
    expect(secretsEqual('секрет-значение', 'секрет-значен')).toBe(false);
  });
});

/**
 * Главное обещание этого модуля: поведение НЕ изменилось. Сведение трёх копий
 * в одну — рефакторинг, а не смена контракта, и эталон это проверяет.
 */
describe('поведение не изменилось', () => {
  const SECRET = 'test-relay-secret-123';
  const HEADERS: (string | null | undefined)[] = [
    `Bearer ${SECRET}`,
    'Bearer wrong',
    'Bearer ',
    'Bearer',
    'bearer ' + SECRET,
    'BEARER ' + SECRET,
    'Bearer  ' + SECRET,
    'Bearer ' + SECRET + ' ',
    'Bearer a b',
    'Basic ' + SECRET,
    SECRET,
    '',
    null,
    undefined,
  ];

  it('новое правило совпадает с прежней копией на всех входах', () => {
    for (const header of HEADERS) {
      expect(newCheck(header, SECRET), `заголовок: ${String(header)}`).toBe(
        legacyCheck(header, SECRET),
      );
    }
  });
});
