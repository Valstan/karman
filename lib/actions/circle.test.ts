import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionUser } from '@/lib/auth/rbac';
import { createCircleAction, deleteCircleAction } from '@/lib/actions/circle';

/**
 * Контракт транспорта действий круга (вынесен в один `runCircleAction`):
 * без сессии — отказ до сервиса; кривое тело — первая ошибка схемы; отказ
 * сервиса — его текст и БЕЗ перечитки; успех — перечитать страницы один раз.
 */
const refs = vi.hoisted(() => ({
  user: undefined as SessionUser | undefined,
  calls: [] as string[],
  revalidated: 0,
  result: { ok: true } as { ok: true } | { ok: false; error: string },
}));

vi.mock('@/lib/actions/_internal', () => ({
  currentUserOrNull: async () => refs.user,
  revalidateAll: () => {
    refs.revalidated += 1;
  },
}));

vi.mock('@/lib/services/circle', () => ({
  createCircle: async () => {
    refs.calls.push('createCircle');
    return refs.result;
  },
  renameCircle: async () => refs.result,
  inviteToCircle: async () => refs.result,
  respondToInvite: async () => refs.result,
  leaveCircle: async () => refs.result,
  removeFromCircle: async () => refs.result,
  deleteCircle: async () => {
    refs.calls.push('deleteCircle');
    return refs.result;
  },
}));

const USER: SessionUser = {
  id: 1,
  username: 'owner',
  email: 'owner@example.test',
  firstName: '',
  lastName: '',
  isSuperuser: false,
};

beforeEach(() => {
  refs.user = USER;
  refs.calls = [];
  refs.revalidated = 0;
  refs.result = { ok: true };
});

describe('действия круга: один транспорт на семь действий', () => {
  it('без сессии не зовёт сервис и не перечитывает страницы', async () => {
    refs.user = undefined;

    expect(await createCircleAction({ name: 'Друзья' })).toEqual({
      ok: false,
      error: 'Требуется авторизация',
    });
    expect(refs.calls).toEqual([]);
    expect(refs.revalidated).toBe(0);
  });

  it('невалидное тело отдаёт первую ошибку схемы', async () => {
    expect(await createCircleAction({ name: 'A' })).toEqual({
      ok: false,
      error: 'Название круга — минимум 2 символа',
    });
    expect(refs.calls).toEqual([]);
    expect(refs.revalidated).toBe(0);
  });

  it('отказ сервиса отдаёт его текст без перечитки страниц', async () => {
    refs.result = { ok: false, error: 'Круг не найден' };

    expect(await deleteCircleAction({ circleId: 7 })).toEqual({
      ok: false,
      error: 'Круг не найден',
    });
    expect(refs.calls).toEqual(['deleteCircle']);
    expect(refs.revalidated).toBe(0);
  });

  it('успех зовёт сервис и перечитывает страницы однажды', async () => {
    expect(await createCircleAction({ name: 'Друзья' })).toEqual({ ok: true });
    expect(refs.calls).toEqual(['createCircle']);
    expect(refs.revalidated).toBe(1);
  });
});
