import { describe, expect, it } from 'vitest';
import { withSessionAdvisoryLock } from './advisory-lock';
import { createFakeAdvisoryPool } from './test-pool';

/**
 * Гейт сессионной advisory-блокировки (промт КАРМАНА #502).
 *
 * ## Что ловит
 *
 * Блокировка в диспетчере напоминаний бралась и снималась через ПУЛ соединений
 * (`db.execute(...)`). Advisory-локи в Postgres принадлежат СЕССИИ: размок на
 * чужой сессии возвращает `false` и НИЧЕГО не снимает. Значит старый путь мог
 * оставить блокировку висеть навсегда — и дальше каждый тик, которому пул
 * выдавал другое соединение, получал «занято» и молча уходил: роут отвечал 200,
 * воркер ничего не печатал, а напоминания просто переставали приходить.
 *
 * ## На чём стоит гейт
 *
 * Настоящий Postgres в одном процессе с одной сессией (`pglite`) эти свойства не
 * показывает, поэтому семантику advisory-лока моделирует тестовый пул с
 * несколькими сессиями (`lib/db/test-pool.ts`): замок принадлежит сессии, чужой
 * размок не снимает, повторный захват той же сессией растёт счётчиком.
 */
const KEY = 738_201;

describe('сессионная advisory-блокировка', () => {
  it('замок и размок — на ОДНОМ соединении: блокировка не остаётся висеть', async () => {
    const { pool, state } = createFakeAdvisoryPool();

    const outcome = await withSessionAdvisoryLock(pool, KEY, async () => 'сделано');

    expect(outcome.acquired).toBe(true);
    expect(outcome.value).toBe('сделано');
    // Блокировка снята — на том же соединении, где взята.
    expect(state.heldKeys()).toEqual([]);
    // Ровно одно соединение взято и ровно одно возвращено в пул.
    expect(state.connects()).toBe(1);
    expect(state.releases()).toBe(1);
    // Ни одного размока чужой сессией.
    expect(state.foreignUnlocks()).toBe(0);
  });

  it('второй претендент на тот же ключ не проходит, и его работа не выполняется', async () => {
    const { pool } = createFakeAdvisoryPool();
    let secondRan = false;

    const outcome = await withSessionAdvisoryLock(pool, KEY, async () => {
      // Пока держим блокировку, второй претендент должен получить отказ.
      const second = await withSessionAdvisoryLock(pool, KEY, async () => {
        secondRan = true;
        return 'не должен выполниться';
      });
      expect(second.acquired).toBe(false);
      expect(second.value).toBeUndefined();
      return 'первый';
    });

    expect(outcome.acquired).toBe(true);
    expect(secondRan).toBe(false);
  });

  it('работа упала — блокировка всё равно снята, соединение возвращено в пул', async () => {
    const { pool, state } = createFakeAdvisoryPool();

    await expect(
      withSessionAdvisoryLock(pool, KEY, async () => {
        throw new Error('работа упала');
      }),
    ).rejects.toThrow('работа упала');

    expect(state.heldKeys()).toEqual([]);
    expect(state.releases()).toBe(1);
  });

  it('замок, взятый одной сессией, НЕ снимается размоком другой — вот чем плох старый путь', async () => {
    const { pool, state } = createFakeAdvisoryPool();

    // Старый путь: замок берётся одним соединением пула, размок уходит в другое.
    const lockClient = await pool.connect();
    const unlockClient = await pool.connect();

    const lockRes = await lockClient.query('SELECT pg_try_advisory_lock($1) AS locked', [KEY]);
    expect((lockRes.rows[0] as { locked: boolean }).locked).toBe(true);

    const unlockRes = await unlockClient.query('SELECT pg_advisory_unlock($1)', [KEY]);
    // Чужой размок НЕ сработал (Postgres вернул бы false).
    expect((unlockRes.rows[0] as { unlocked: boolean }).unlocked).toBe(false);
    // Блокировка осталась висеть — вот тот дефект.
    expect(state.heldKeys()).toEqual([KEY]);
    expect(state.foreignUnlocks()).toBe(1);

    // И следствие: третья сессия (новый тик воркера) получает «занято» и уходит.
    const thirdClient = await pool.connect();
    const thirdRes = await thirdClient.query('SELECT pg_try_advisory_lock($1) AS locked', [KEY]);
    expect((thirdRes.rows[0] as { locked: boolean }).locked).toBe(false);

    // Починить может только та сессия, которая держит блокировку.
    const ownUnlock = await lockClient.query('SELECT pg_advisory_unlock($1)', [KEY]);
    expect((ownUnlock.rows[0] as { unlocked: boolean }).unlocked).toBe(true);
    expect(state.heldKeys()).toEqual([]);
  });
});
