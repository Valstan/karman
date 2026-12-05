import { makeRoom, sweepExpired } from '@/lib/limits/counter-map';

/**
 * Защита входа от перебора: блокировка после N неудач подряд по ключу
 * `username|ip` в скользящем окне. In-memory, per-instance (на проде единственный
 * инстанс standalone — достаточно; при масштабировании — общий стор, как и
 * rate-limit секретов). Date.now() — рантайм-время сервера.
 *
 * ## Два измерения, а не одно (аудит #057, R1)
 *
 * Изначально счётчик жил только на паре `логин|IP`. IP здесь брали из
 * `X-Forwarded-For` первым элементом — то есть из того, что подставил клиент, а nginx
 * этот заголовок дополняет, а не перезаписывает. Ротация заголовка обнуляла счётчик на
 * каждом запросе, и блокировка (10 попыток / 15 минут) не срабатывала никогда. Теперь
 * IP берётся из доверенного заголовка (`lib/api/client-ip.ts`), но и этого мало: счётчик
 * по логину существует **независимо** от адреса, поэтому перебор с одного места и
 * перебор с тысячи мест упираются в один и тот же предел.
 *
 * ## Уборка (аудит #057, D3)
 *
 * `states` — обычный `Map`, и раньше запись удалялась только успешным входом по тому же
 * ключу. Неудачные попытки с подделанным IP накапливались вечно: анонимный трафик создавал
 * ключ на каждый запрос. Теперь просроченное вычищается, а место под новый ключ при
 * переполнении освобождается ВЫТЕСНЕНИЕМ одной старой записи — не обнулением карты.
 *
 * ## Что было сломано (промт КАРМАНА #1358)
 *
 * При переполнении карта обнулялась ЦЕЛИКОМ (`store.clear()`): обнулялись счётчики
 * ВСЕХ ключей, включая уже исчерпанные и уже заблокированные. То есть блокировка
 * перебора работала ровно до первого переполнения — а переполнить карту мог кто угодно
 * и без всяких прав: ключ счётчика задаёт сам клиент (`логин|IP` и отдельно `логин`),
 * ключей — сколько угодно, и 20 001 запрос с разными логинами переполняли карту. Дальше
 * карта обнулялась — и блокировку можно было «потратить» заново сколько угодно раз.
 *
 * Это ТОТ ЖЕ класс, что починили в нитке #1308 для лимита запросов к vault
 * (`lib/secrets/rate-limit.ts`): там правило «вытеснять одно старое окно, а не обнулять
 * карту» записали и починили — а здесь оно осталось в старом виде, потому что правило
 * жило в ДВУХ копиях и починили одну. Теперь правило живёт в одном месте
 * (`lib/limits/counter-map.ts`), а гейт `lib/limits/counter-map.test.ts` не даёт вернуться
 * ни обнулению карты, ни второй реализации.
 *
 * **Живая блокировка вытесняется последней.** Запись, у которой блокировка ещё действует,
 * защищает сильнее всего, поэтому в порядке вытеснения она стоит после всех остальных
 * (см. `LOGIN_GUARD_LOCK_TIER`): переполнение от чужих ключей не снимает блокировку.
 */

type FailState = { count: number; windowStart: number; lockedUntil: number };

const WINDOW_MS = 15 * 60_000;
const LOCK_MS = 15 * 60_000;
const MAX_FAILURES = 10;
/** Анонимный вход с чужим логином обязан быть ограничен ДО похода в БД (pbkdf2). */
const MAX_ACCOUNT_FAILURES = 50;
/**
 * Предел числа ключей в карте счётчиков — граница памяти (`MemoryMax=512M` на боксе).
 *
 * Достигнут не честным клиентом, а флудом: ключ задаёт сам клиент, ключей — сколько
 * угодно. Поэтому достижение предела НЕ обнуляет карту (см. шапку), а место
 * освобождается вытеснением одной записи.
 */
export const LOGIN_GUARD_MAX_ENTRIES = 20_000;

/**
 * Порядок вытеснения: запись с ЖИВОЙ блокировкой держит защиту дольше любого окна,
 * поэтому в порядке вытеснения она стоит ПОСЛЕ всех остальных.
 *
 * Число — момент, когда запись перестаёт защищать (конец окна или конец блокировки).
 * Окно кончается через 15 минут от начала, блокировка — через 15 минут от постановки,
 * то есть числа сравнимы; поэтому «живая блокировка» поднимается на отдельную ступень
 * и вытесняется последней. Величина ступени — заведомо больше любого момента времени
 * в миллисекундах (`Date.now()` ≈ 1.8·10¹²), но меньше `Number.MAX_SAFE_INTEGER`.
 */
const LOGIN_GUARD_LOCK_TIER = 1e15;

const states = new Map<string, FailState>();
const accountStates = new Map<string, FailState>();

export function loginGuardKey(username: string, ip: string | null): string {
  return `${username.trim().toLowerCase()}|${ip ?? '-'}`;
}

/**
 * Вычищает просроченное; при переполнении — вытесняет ОДНУ запись, а не обнуляет карту.
 *
 * Правило «предел + вытеснение + уборка» — в `lib/limits/counter-map.ts` (одно место на
 * проект). Уборка просроченного — не чаще раза в секунду: обход всей карты на каждом
 * запросе платил бы честным клиентом за чужой мусор (и анонимный флуд превращал бы
 * обход карты в усилитель нагрузки).
 */
function sweep(store: Map<string, FailState>, now: number): void {
  sweepExpired(
    store,
    (state, at) => at >= state.lockedUntil && at - state.windowStart >= WINDOW_MS,
    now,
  );
  makeRoom(store, {
    limit: LOGIN_GUARD_MAX_ENTRIES,
    holds: (state) =>
      now < state.lockedUntil
        ? LOGIN_GUARD_LOCK_TIER + state.lockedUntil
        : state.windowStart + WINDOW_MS,
  });
}

/** true — вход разрешён; false — ключ заблокирован (lockout ещё действует). */
export function loginAllowed(key: string, account: string, now: number = Date.now()): boolean {
  sweep(states, now);
  sweep(accountStates, now);
  const s = states.get(key);
  const a = accountStates.get(account);
  return !(s && now < s.lockedUntil) && !(a && now < a.lockedUntil);
}

/** Регистрирует неудачу; возвращает true, если этот провал вызвал блокировку. */
export function registerFailure(key: string, account: string, now: number = Date.now()): boolean {
  sweep(states, now);
  sweep(accountStates, now);

  const bumped = bump(states, key, MAX_FAILURES, now);
  const accountLocked = bump(accountStates, account, MAX_ACCOUNT_FAILURES, now);
  return bumped || accountLocked;
}

function bump(store: Map<string, FailState>, key: string, limit: number, now: number): boolean {
  const s = store.get(key);
  if (!s || now - s.windowStart >= WINDOW_MS) {
    store.set(key, { count: 1, windowStart: now, lockedUntil: 0 });
    return false;
  }
  s.count += 1;
  if (s.count >= limit && now >= s.lockedUntil) {
    s.lockedUntil = now + LOCK_MS;
    s.count = 0;
    s.windowStart = now;
    return true;
  }
  return false;
}

/** Успешный вход сбрасывает счётчик неудач по адресу и по логину. */
export function registerSuccess(key: string, account: string): void {
  states.delete(key);
  accountStates.delete(account);
}

/**
 * Сколько записей сейчас в БОЛЬШЕЙ из карт счётчиков — диагностика
 * (гейт `lib/limits/counter-map.test.ts`).
 *
 * Наружу не отдаётся ничего: единственный потребитель — гейт, который проверяет, что
 * карта не растёт выше предела.
 */
export function loginGuardEntryCount(): number {
  return Math.max(states.size, accountStates.size);
}
