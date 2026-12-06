import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  createSecretKeyMap,
  hashSecret,
  looksLikePrefixed,
  secretKeyMapToObject,
} from './secret-key';
import { generateToken, hashToken, looksLikeToken } from './token';
import {
  generateBootstrapCode,
  hashBootstrapCode,
  looksLikeBootstrapCode,
} from './bootstrap-code';

/**
 * Канон правил о секретной строке (`lib/secrets/secret-key.ts`).
 *
 * Проверяем не «функция существует», а СОДЕРЖАНИЕ правил:
 *
 *  - хэш совпадает с независимым эталоном SHA-256 (а не с копией копии);
 *  - публичные `hashToken` / `hashBootstrapCode` — это ОДНО правило, а не две
 *    копии: правка канона обязана менять оба;
 *  - отсев по форме — тот же порог «префикс + 20» для обоих классов строк;
 *  - словарь ключей: имя ключа — ДАННЫЕ, а не свойство объекта.
 */
describe('hashSecret — канон хэша секретной строки', () => {
  it('совпадает с независимым SHA-256 в hex', () => {
    const value = 'skm_пример_значения';
    const etalon = createHash('sha256').update(value, 'utf8').digest('hex');
    expect(hashSecret(value)).toBe(etalon);
    expect(hashSecret(value)).toHaveLength(64);
    expect(hashSecret(value)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('детерминирован: тот же вход — тот же хэш', () => {
    expect(hashSecret('skm_abc')).toBe(hashSecret('skm_abc'));
    expect(hashSecret('skm_abc')).not.toBe(hashSecret('skm_abd'));
  });

  it('токен и времянка хэшируются ОДНИМ правилом, а не двумя копиями', () => {
    const value = 'skm_одно_и_то_же_значение';
    expect(hashToken(value)).toBe(hashSecret(value));
    expect(hashBootstrapCode(value)).toBe(hashSecret(value));
    expect(hashToken(value)).toBe(hashBootstrapCode(value));
  });

  it('хэш токена и хэш времянки совпадают с эталоном', () => {
    const t = generateToken();
    const c = generateBootstrapCode();
    expect(hashToken(t.token)).toBe(createHash('sha256').update(t.token, 'utf8').digest('hex'));
    expect(hashBootstrapCode(c.code)).toBe(createHash('sha256').update(c.code, 'utf8').digest('hex'));
  });
});

describe('looksLikePrefixed — канон отсева по форме', () => {
  it('свой префикс и «хвост» длиннее 20 символов', () => {
    // Граница прежняя: значение проходит, когда его длина БОЛЬШЕ «префикс + 20»,
    // то есть хвост от 21 символа. Ровно 20 — ещё отсев.
    expect(looksLikePrefixed('skm_123456789012345678901', 'skm_')).toBe(true);
    expect(looksLikePrefixed('skm_12345678901234567890', 'skm_')).toBe(false);
    expect(looksLikePrefixed('skm_', 'skm_')).toBe(false);
    expect(looksLikePrefixed('skb_123456789012345678901', 'skm_')).toBe(false);
    expect(looksLikePrefixed('', 'skm_')).toBe(false);
  });

  it('токен и времянка отсеиваются по ОДНОМУ правилу', () => {
    const t = generateToken();
    const c = generateBootstrapCode();
    expect(looksLikeToken(t.token)).toBe(looksLikePrefixed(t.token, 'skm_'));
    expect(looksLikeBootstrapCode(c.code)).toBe(looksLikePrefixed(c.code, 'skb_'));
    // Классы строк разные: рабочий токен — не времянка, и наоборот.
    expect(looksLikeBootstrapCode(t.token)).toBe(false);
    expect(looksLikeToken(c.code)).toBe(false);
  });
});

describe('словарь ключей: имя ключа — данные, а не свойство объекта', () => {
  it('пустой словарь не считает ключом имя-член прототипа', () => {
    const map = createSecretKeyMap();
    expect(map.size).toBe(0);
    expect(map.has('constructor')).toBe(false);
    expect(map.has('__proto__')).toBe(false);
    expect(map.get('toString')).toBeUndefined();
  });

  it('имя `__proto__` хранится как данные, а не уходит в сеттер прототипа', () => {
    const map = createSecretKeyMap();
    map.set('__proto__', 'значение');
    expect(map.has('__proto__')).toBe(true);
    expect(map.get('__proto__')).toBe('значение');
    expect(map.size).toBe(1);
  });

  it('форма ответа — обычный объект со СВОИМИ свойствами', () => {
    const map = createSecretKeyMap();
    map.set('API_KEY', 'значение');
    map.set('__proto__', 'прототипное имя');
    const obj = secretKeyMapToObject(map);
    expect(Object.keys(obj)).toEqual(['API_KEY', '__proto__']);
    expect(obj['API_KEY']).toBe('значение');
    expect(obj['__proto__']).toBe('прототипное имя');
    // В JSON ключ доезжает как ключ, а не как подмена прототипа.
    expect(JSON.stringify(obj)).toBe('{"API_KEY":"значение","__proto__":"прототипное имя"}');
  });

  it('в ответе нет ничего, кроме собственных ключей словаря', () => {
    const map = createSecretKeyMap();
    map.set('K', 'v');
    const obj = secretKeyMapToObject(map);
    expect(Object.keys(obj)).toEqual(['K']);
    expect(Object.getPrototypeOf(obj)).toBe(Object.prototype);
  });
});
