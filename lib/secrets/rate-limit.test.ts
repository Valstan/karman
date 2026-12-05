import { describe, expect, it, vi } from 'vitest';

/**
 * Гейт «лимит запросов работает» (промт КАРМАНА #1308).
 *
 * ## Что ловит
 *
 * Лимит запросов переставал работать ровно тогда, когда он был нужен. Модуль
 * (`lib/secrets/rate-limit.ts`) при переполнении карты счётчиков сбрасывал её
 * ЦЕЛИКОМ (`buckets.clear()`) — то есть обнулял счётчики всех ключей, включая те,
 * лимит которых уже исчерпан. 429 не приходил никому.
 *
 * А переполнить карту мог кто угодно и без всяких прав: ключ лимита строится из
 * первых 16 символов Bearer, а Bearer в этот момент ещё НЕ проверен (проверка — ниже,
 * в сервисе). Ключ задаёт сам клиент, ключей (`self|<16 символов>`,
 * `<16 символов>|<ip>`, `minimax-…|<16 символов>|<ip>`) — сколько угодно, и 20 001
 * запрос с разными Bearer'ами переполняли карту. Дальше карта обнулялась — и лимит
 * можно было «потратить» заново, сколько угодно раз.
 *
 * ## Почему это гейт, а не заметка
 *
 * Поведение лимита проверяется на живых вызовах модуля: модуль чистый (без БД и без
 * server-only), поэтому всё правило проверяется юнитом. Проверяется не «форма», а
 * СЛЕДСТВИЕ: **исчерпанный лимит остаётся исчерпанным, даже если карта переполнилась**.
 *
 * ## Красный прогон
 *
 * Показан на СТАРОМ поведении (проверка приёмки #104 п.4): в модуль возвращено
 * `buckets.clear()` вместо вытеснения одного старого окна — гейт краснеет на кейсе
 * «переполнение карты НЕ обнуляет счётчики» (`expected true to be false`).
 */

/** Модуль лимита — как он виден изнутри (состояние карты — на уровне модуля). */
type Limiter = typeof import('@/lib/secrets/rate-limit');

/**
 * Свежий экземпляр модуля.
 *
 * Карта счётчиков — состояние уровня модуля, поэтому каждому кейсу нужна своя
 * карта: иначе кейсы влияют друг на друга, и гейт проверяет не правило, а порядок
 * кейсов.
 */
async function freshLimiter(): Promise<Limiter> {
  vi.resetModules();
  return await import('@/lib/secrets/rate-limit');
}

/** Момент, от которого считаются окна (произвольный, но один на весь гейт). */
const T0 = 1_700_000_000_000;

describe('лимит запросов работает (промт КАРМАНА #1308)', () => {
  it('в окне проходит ровно заявленное число запросов, следующий — отказ', async () => {
    const limiter = await freshLimiter();

    for (let i = 0; i < limiter.RATE_LIMIT_MAX_PER_WINDOW; i += 1) {
      expect(limiter.rateLimit('ключ', T0), `запрос №${i + 1} не прошёл`).toBe(true);
    }
    expect(limiter.rateLimit('ключ', T0), 'лимит не сработал').toBe(false);
  });

  it('истёкшее окно начинается заново', async () => {
    const limiter = await freshLimiter();

    for (let i = 0; i < limiter.RATE_LIMIT_MAX_PER_WINDOW; i += 1) {
      limiter.rateLimit('ключ', T0);
    }
    expect(limiter.rateLimit('ключ', T0)).toBe(false);

    // Окно истекло — счётчик начинается заново.
    expect(limiter.rateLimit('ключ', T0 + limiter.RATE_LIMIT_WINDOW_MS)).toBe(true);
  });

  it('лимит одного ключа не трогает счётчик другого', async () => {
    const limiter = await freshLimiter();

    for (let i = 0; i < limiter.RATE_LIMIT_MAX_PER_WINDOW; i += 1) {
      limiter.rateLimit('первый', T0);
    }
    expect(limiter.rateLimit('первый', T0)).toBe(false);
    expect(limiter.rateLimit('второй', T0)).toBe(true);
  });

  it('переполнение карты НЕ обнуляет счётчики — лимит нельзя обойти перебором ключей', async () => {
    const limiter = await freshLimiter();

    // Карта заполнена почти до предела — так, чтобы ключ-жертва влез и НИЧЕГО из
    // наполнителей не вытеснил.
    for (let i = 0; i < limiter.RATE_LIMIT_MAX_BUCKETS - 1; i += 1) {
      limiter.rateLimit(`наполнитель-${i}`, T0);
    }

    // Ключ-жертва исчерпывает лимит. Он НЕ самый старый (наполнители созданы раньше),
    // поэтому вытеснить его при переполнении не должны.
    const victim = 'жертва';
    for (let i = 0; i < limiter.RATE_LIMIT_MAX_PER_WINDOW; i += 1) {
      expect(limiter.rateLimit(victim, T0), 'лимит не сработал').toBe(true);
    }
    expect(limiter.rateLimit(victim, T0), 'лимит не сработал').toBe(false);

    // Переполнение: ещё ключей сверх предела.
    for (let i = 0; i < 100; i += 1) {
      limiter.rateLimit(`перелив-${i}`, T0);
    }

    expect(
      limiter.rateLimit(victim, T0),
      'переполнение карты обнулило счётчик — лимит обходится перебором ключей',
    ).toBe(false);
  });

  it('карта не растёт выше предела — память ограничена', async () => {
    const limiter = await freshLimiter();

    for (let i = 0; i < limiter.RATE_LIMIT_MAX_BUCKETS + 500; i += 1) {
      limiter.rateLimit(`ключ-${i}`, T0);
      expect(
        limiter.rateLimitBucketCount(),
        `карта выросла выше предела на ключе №${i + 1}`,
      ).toBeLessThanOrEqual(limiter.RATE_LIMIT_MAX_BUCKETS);
    }
    expect(limiter.rateLimitBucketCount()).toBe(limiter.RATE_LIMIT_MAX_BUCKETS);
  });

  it('при переполнении вытесняется самое старое окно, а не все сразу', async () => {
    const limiter = await freshLimiter();

    // Самый старый ключ: его окно истечёт раньше всех.
    const oldest = 'самый-старый';
    for (let i = 0; i < limiter.RATE_LIMIT_MAX_PER_WINDOW; i += 1) {
      limiter.rateLimit(oldest, T0);
    }
    expect(limiter.rateLimit(oldest, T0)).toBe(false);

    // Заполняем карту до предела более новыми ключами.
    for (let i = 0; i < limiter.RATE_LIMIT_MAX_BUCKETS - 1; i += 1) {
      limiter.rateLimit(`новый-${i}`, T0);
    }

    // Один ключ сверх предела — вытесняется самый старый.
    limiter.rateLimit('ещё-один', T0);
    expect(
      limiter.rateLimit(oldest, T0),
      'вытеснен не самый старый ключ — потеря защиты не там, где должна быть',
    ).toBe(true);
  });
});
