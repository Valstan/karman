import type { AdvisoryLockClient, AdvisoryLockPool } from './advisory-lock';

/**
 * Тестовый пул соединений, который моделирует СЕССИОННУЮ advisory-блокировку
 * Postgres (промт КАРМАНА #502).
 *
 * ## Зачем он нужен
 *
 * Настоящий Postgres не даёт проверить главное свойство блокировки в одном
 * процессе: её принадлежность СЕССИИ. У `pg_try_advisory_lock` есть три
 * документированных поведения, и каждое ломает «замокнуть одним соединением,
 * размокнуть другим»:
 *
 * 1. блокировку держит сессия, а не запрос — размок на чужой сессии возвращает
 *    `false` и НИЧЕГО не снимает;
 * 2. одна и та же сессия может взять блокировку повторно (счётчик), и снимать
 *    её надо столько же раз;
 * 3. чужая сессия, пока блокировка занята, получает `false` — то есть «занято».
 *
 * Настоящий пул в тесте один процесс с одной сессией (`pglite`) — эти свойства
 * на нём не воспроизводятся. Поэтому здесь пул с НЕСКОЛЬКИМИ сессиями и
 * честной семантикой advisory-лока: гейт проверяет именно те свойства, на
 * которых стоит «замок → работа → размок на одном соединении».
 *
 * Модуль — только для тестов (`*.test.ts`); в рантайм не попадает.
 */

/** Состояние одного ключа блокировки: кто держит и сколько раз взял. */
type LockState = { holder: number; count: number };

/** Наблюдаемое состояние тестового пула — на него смотрят утверждения гейта. */
export type FakePoolState = {
  /** Ключи, которые сейчас держит кто-то. */
  heldKeys: () => number[];
  /** Сколько раз брали соединение из пула. */
  connects: () => number;
  /** Сколько соединений вернули в пул. */
  releases: () => number;
  /** Сколько раз размок снимал блокировку, которой не держал (чужой размок). */
  foreignUnlocks: () => number;
  /**
   * Режим «занято»: любой запрос блокировки получает отказ, будто ключ держит
   * другая сессия. Нужен там, где гейту важно не ЗНАТЬ ключ (он внутри сервиса),
   * а проверить поведение: «занято → работа не выполняется».
   */
  setBusy: (busy: boolean) => void;
  /** Режим «занято» включён? */
  busy: () => boolean;
};

/** Пул с сессионной advisory-блокировкой + наблюдаемое состояние. */
export function createFakeAdvisoryPool(): { pool: AdvisoryLockPool; state: FakePoolState } {
  const locks = new Map<number, LockState>();
  let nextSessionId = 1;
  let connects = 0;
  let releases = 0;
  let foreignUnlocks = 0;
  let busy = false;

  function makeClient(): AdvisoryLockClient {
    const sessionId = nextSessionId++;
    return {
      async query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }> {
        const key = Number(values?.[0]);
        if (text.includes('pg_try_advisory_lock')) {
          if (busy) {
            // Ключ держит другая сессия — «занято».
            return { rows: [{ locked: false }] };
          }
          const state = locks.get(key);
          if (!state) {
            locks.set(key, { holder: sessionId, count: 1 });
            return { rows: [{ locked: true }] };
          }
          if (state.holder === sessionId) {
            // Повторный захват той же сессией — счётчик растёт (Postgres так и делает).
            state.count += 1;
            return { rows: [{ locked: true }] };
          }
          // Держит другая сессия — «занято».
          return { rows: [{ locked: false }] };
        }
        if (text.includes('pg_advisory_unlock')) {
          const state = locks.get(key);
          if (!state || state.holder !== sessionId) {
            // Чужой размок: Postgres вернёт false и НИЧЕГО не снимет.
            foreignUnlocks += 1;
            return { rows: [{ unlocked: false }] };
          }
          state.count -= 1;
          if (state.count <= 0) locks.delete(key);
          return { rows: [{ unlocked: true }] };
        }
        throw new Error(`Тестовый пул не знает такой запрос: ${text}`);
      },
      release() {
        releases += 1;
      },
    };
  }

  return {
    pool: {
      async connect(): Promise<AdvisoryLockClient> {
        connects += 1;
        return makeClient();
      },
    },
    state: {
      heldKeys: () => [...locks.keys()],
      connects: () => connects,
      releases: () => releases,
      foreignUnlocks: () => foreignUnlocks,
      setBusy: (value: boolean) => {
        busy = value;
      },
      busy: () => busy,
    },
  };
}
