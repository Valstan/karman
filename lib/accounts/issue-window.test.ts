import { describe, expect, it } from 'vitest';
import {
  issuedInWindow,
  issueOrder,
  issueWindowCounts,
  issueWindowKey,
  pickIssuedAccount,
} from '@/lib/accounts/issue-window';

/**
 * Гейт окна выдачи аккаунтов (решение владельца 15.12.2026, 14:54).
 *
 * Правило одно на весь проект (`lib/accounts/issue-window.ts`):
 *
 * - окно суток — **05:00 → 05:00 МСК** (на сервере 02:00 → 02:00 UTC);
 * - в окне аккаунт отдают ОДИН раз: выдали — пометили, второй раз не отдаём;
 * - на следующем окне аккаунт снова доступен;
 * - предварительной проверки нет: отдаём следующий по кругу.
 */

const WINDOW = '2026-12-15';
// 12:00 UTC = 15:00 МСК — внутри окна 15.12.
const NOW = new Date('2026-12-15T12:00:00Z');
// 00:30 UTC = 03:30 МСК — ещё окно 14.12 (сброс в 05:00 МСК).
const BEFORE_RESET = new Date('2026-12-15T00:30:00Z');

/** Аккаунт в форме правила окна. */
function account(id: number, usedOn: string | null, usedAt: string | null = null) {
  return { id, usedOn, usedAt, email: `acc${id}@example.test` };
}

describe('окно суток выдачи — 05:00 → 05:00 МСК', () => {
  it('в 15:00 МСК окно — сегодняшнее', () => {
    expect(issueWindowKey(NOW)).toBe(WINDOW);
  });

  it('в 03:30 МСК окно — ещё вчерашнее (сброс в 05:00, не в полночь)', () => {
    expect(issueWindowKey(BEFORE_RESET)).toBe('2026-12-14');
  });

  it('ровно в 05:00 МСК — новое окно (02:00 UTC)', () => {
    expect(issueWindowKey(new Date('2026-12-15T02:00:00Z'))).toBe(WINDOW);
    expect(issueWindowKey(new Date('2026-12-15T01:59:59Z'))).toBe('2026-12-14');
  });
});

describe('отметка «использован в окне»', () => {
  it('аккаунт, отданный в этом окне, помечен', () => {
    expect(issuedInWindow(account(1, WINDOW), NOW)).toBe(true);
  });

  it('аккаунт, отданный в прошлом окне, в этом окне свободен', () => {
    expect(issuedInWindow(account(1, '2026-12-14'), NOW)).toBe(false);
  });

  it('никогда не отданный — свободен', () => {
    expect(issuedInWindow(account(1, null), NOW)).toBe(false);
  });

  it('в ночном окне (03:30 МСК) метка вчерашнего окна — «сегодняшняя»', () => {
    // Окно 14.12 идёт до 05:00 МСК 15.12: в 03:30 аккаунт, отданный 14.12,
    // в ЭТОМ окне уже отдавали — второй раз его не выдают.
    expect(issuedInWindow(account(1, '2026-12-14'), BEFORE_RESET)).toBe(true);
  });
});

describe('подбор аккаунта к выдаче — по кругу, без проверок (17.12.2026)', () => {
  it('отданный в этом окне НЕ отсекается — круга не останавливает окно', () => {
    const picked = pickIssuedAccount(
      [account(1, WINDOW, '2026-12-15T10:00:00.000Z'), account(2, null)],
      NOW,
    );
    // Никогда не отданный — самый первый в круге.
    expect(picked.account?.id).toBe(2);
    expect(picked.issued).toBe(1);
    expect(picked.free).toBe(2);
  });

  it('выданный в окне аккаунт отдаётся снова (в круге он уехал в конец)', () => {
    const pool = [account(1, WINDOW, '2026-12-15T10:00:00.000Z')];
    const picked = pickIssuedAccount(pool, NOW);
    expect(picked.account?.id).toBe(1);
    expect(picked.reason).toBeNull();
  });

  it('второй вызов в том же окне даёт ДРУГОЙ аккаунт (круг идёт по очереди)', () => {
    const pool = [account(1, null), account(2, null), account(3, null)];
    const first = pickIssuedAccount(pool, NOW);
    expect(first.account?.id).toBe(1);
    // Пометили выданный — как это делает выдача.
    const marked = pool.map((row) =>
      row.id === first.account!.id
        ? { ...row, usedOn: WINDOW, usedAt: '2026-12-15T10:00:00.000Z' }
        : row,
    );
    const second = pickIssuedAccount(marked, NOW);
    expect(second.account?.id).toBe(2);
  });

  it('никогда не отданный — первый; дальше по времени последней выдачи', () => {
    const pool = [
      account(1, '2026-12-14', '2026-12-14T08:00:00.000Z'),
      account(2, '2026-12-13', '2026-12-13T08:00:00.000Z'),
      account(3, null),
    ];
    const picked = pickIssuedAccount(pool, NOW);
    expect(picked.account?.id).toBe(3);
    const withoutNew = pool.slice(0, 2);
    expect(pickIssuedAccount(withoutNew, NOW).account?.id).toBe(2);
  });

  it('наличие пары токенов НЕ проверяется — аккаунт отдаётся и без неё', () => {
    const picked = pickIssuedAccount([account(1, null)], NOW);
    expect(picked.account?.id).toBe(1);
    expect(picked.reason).toBeNull();
  });

  it('исчерпанная неделя НЕ отсекается — «будто все полные»', () => {
    const pool = [{ ...account(1, null), weekExhausted: true }, account(2, null)];
    expect(pickIssuedAccount(pool, NOW).account?.id).toBe(1);
  });

  it('все аккаунты отсечены фильтрами — честная пустота', () => {
    const picked = pickIssuedAccount([account(1, null), account(2, null)], NOW, {
      excludeIds: [1, 2],
    });
    expect(picked.account).toBeNull();
    expect(picked.reason).toBe('no_handable_accounts');
  });

  it('пустой пул — «аккаунтов нет вовсе»', () => {
    const picked = pickIssuedAccount([], NOW);
    expect(picked.account).toBeNull();
    expect(picked.reason).toBe('no_free_accounts');
  });

  it('фильтры запроса: exclude и emails', () => {
    const pool = [account(1, null), account(2, null)];
    expect(pickIssuedAccount(pool, NOW, { excludeIds: [1] }).account?.id).toBe(2);
    expect(
      pickIssuedAccount(pool, NOW, { emails: ['acc2@example.test'] }).account?.id,
    ).toBe(2);
  });

  it('порядок карусели: никогда не отданный — раньше', () => {
    const a = account(1, '2026-12-14', '2026-12-14T08:00:00.000Z');
    const b = account(2, null);
    expect(issueOrder(a, b)).toBeGreaterThan(0);
    expect(issueOrder(b, a)).toBeLessThan(0);
  });
});

describe('счётчики круга для страницы', () => {
  it('выдано, свободно и готовы — за одно окно', () => {
    const pool = [
      account(1, WINDOW, '2026-12-15T10:00:00.000Z'),
      account(2, null),
      account(3, null),
    ];
    const counts = issueWindowCounts(pool, NOW);
    expect(counts.issued).toBe(1);
    expect(counts.free).toBe(3);
    // Готовы = все: выдача идёт по кругу, без проверок.
    expect(counts.ready).toBe(3);
  });
});
