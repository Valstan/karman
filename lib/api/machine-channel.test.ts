import { afterEach, describe, expect, it } from 'vitest';
import { timingSafeEqual } from 'node:crypto';

import {
  MACHINE_CHANNELS,
  SECTION_CHANNEL_NOT_CONFIGURED,
  checkMachineChannelBearer,
  machineChannelConfigured,
  machineChannelGuard,
} from '@/lib/api/machine-channel';

/**
 * Вход машинных каналов — один модуль (промт КАРМАНА #1390).
 *
 * ## Что было дублем
 *
 * Правило «секрет задан? → взять Bearer → сверить за постоянное время» было
 * написано в четырёх модулях, а ответ «не настроен» (503) — в шести местах
 * роутов. Подробности — в шапке `lib/api/machine-channel.ts`.
 *
 * ## Почему тест хранит ЭТАЛОН
 *
 * Сведение копий — рефакторинг, а не смена контракта. Значит, поведение нового
 * места обязано совпасть с поведением прежних копий на всех входах, включая
 * нечестные (пустой токен, лишний пробел, другая схема). Эталон ниже — это
 * ровно тела прежних копий, как они были написаны.
 */

/** Прежняя копия правила — как в `lib/hotline/auth.ts` и `lib/prompts/auth.ts`. */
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

/** Прежняя копия из `lib/telegram/config.ts` — свой разбор и своя сверка. */
function legacyInternalCheck(authHeader: string | null | undefined, secret: string): boolean {
  if (!secret) {
    return false;
  }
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

/** Все входы, на которых прежние копии расходились бы с новым местом. */
const HEADERS: (string | null | undefined)[] = [
  'Bearer skm_secret',
  'Bearer wrong',
  'Bearer ',
  'Bearer',
  'bearer skm_secret',
  'BEARER skm_secret',
  'Bearer  skm_secret',
  'Bearer skm_secret ',
  'Bearer a b',
  'Basic skm_secret',
  'skm_secret',
  '',
  null,
  undefined,
];

const ENV_KEY = 'HOTLINE_RELAY_SECRET';
const saved = process.env[ENV_KEY];

afterEach(() => {
  if (saved === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = saved;
});

describe('вход машинного канала', () => {
  it('секрет не задан — канал не настроен (отказ с причиной)', async () => {
    delete process.env[ENV_KEY];
    expect(await machineChannelConfigured('HOTLINE_RELAY_SECRET')).toBe(false);
    expect(await checkMachineChannelBearer('Bearer anything', 'HOTLINE_RELAY_SECRET')).toEqual({
      ok: false,
      reason: 'not_configured',
    });
  });

  it('секрет задан: свой токен проходит, чужой и бесформенный — нет', async () => {
    process.env[ENV_KEY] = 'test-relay-secret-123';
    expect(await machineChannelConfigured('HOTLINE_RELAY_SECRET')).toBe(true);
    expect(await checkMachineChannelBearer('Bearer test-relay-secret-123', 'HOTLINE_RELAY_SECRET')).toEqual({
      ok: true,
    });
    expect(await checkMachineChannelBearer('Bearer wrong', 'HOTLINE_RELAY_SECRET')).toEqual({
      ok: false,
      reason: 'unauthorized',
    });
    expect(await checkMachineChannelBearer(null, 'HOTLINE_RELAY_SECRET')).toEqual({
      ok: false,
      reason: 'unauthorized',
    });
    expect(await checkMachineChannelBearer('test-relay-secret-123', 'HOTLINE_RELAY_SECRET')).toEqual({
      ok: false,
      reason: 'unauthorized',
    });
  });

  it('поведение не изменилось: прежние копии и новое место совпадают на всех входах', async () => {
    const secret = 'test-relay-secret-123';
    process.env[ENV_KEY] = secret;
    for (const header of HEADERS) {
      const check = await checkMachineChannelBearer(header, 'HOTLINE_RELAY_SECRET');
      expect(check.ok, `заголовок: ${String(header)}`).toBe(legacyCheck(header, secret));
      expect(check.ok, `заголовок: ${String(header)}`).toBe(legacyInternalCheck(header, secret));
    }
  });

  it('причина отказа различает «не настроено» и «чужой токен»', async () => {
    delete process.env[ENV_KEY];
    const off = await checkMachineChannelBearer('Bearer любой', 'HOTLINE_RELAY_SECRET');
    expect(off.ok).toBe(false);
    expect(off.ok === false && off.reason).toBe('not_configured');

    process.env[ENV_KEY] = 'test-relay-secret-123';
    const wrong = await checkMachineChannelBearer('Bearer не тот', 'HOTLINE_RELAY_SECRET');
    expect(wrong.ok).toBe(false);
    expect(wrong.ok === false && wrong.reason).toBe('unauthorized');
  });
});

describe('ответы канала', () => {
  it('канал не настроен — 503 с текстом канала', async () => {
    delete process.env[ENV_KEY];
    const response = await machineChannelGuard('Bearer любой', 'hotline');
    expect(response?.status).toBe(503);
    expect(await response?.json()).toEqual({ error: MACHINE_CHANNELS.hotline.notConfigured });
  });

  it('чужой токен — 401', async () => {
    process.env[ENV_KEY] = 'test-relay-secret-123';
    const response = await machineChannelGuard('Bearer не тот', 'hotline');
    expect(response?.status).toBe(401);
    expect(await response?.json()).toEqual({ error: 'unauthorized' });
  });

  it('свой токен — запрос прошёл (null)', async () => {
    process.env[ENV_KEY] = 'test-relay-secret-123';
    expect(await machineChannelGuard('Bearer test-relay-secret-123', 'hotline')).toBeNull();
  });

  it('тексты ответов «не настроен» — байт в байт те, что отдавали роуты', () => {
    // Ответ видит Мозг и владелец: текст менять нельзя без их слова.
    expect(MACHINE_CHANNELS.hotline.notConfigured).toBe('hotline relay не настроен');
    expect(MACHINE_CHANNELS.prompts.notConfigured).toBe('канал промтов не настроен');
    expect(SECTION_CHANNEL_NOT_CONFIGURED).toBe('канал промтов раздела не настроен');
  });

  it('у канала свой секрет, а не чужой', () => {
    expect(MACHINE_CHANNELS.hotline.secret).toBe('HOTLINE_RELAY_SECRET');
    expect(MACHINE_CHANNELS.prompts.secret).toBe('PROMPTS_INGEST_SECRET');
  });
});
