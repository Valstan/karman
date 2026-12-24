import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionUser } from '@/lib/auth/rbac';
import { createCardAction, revealCardFieldAction } from '@/lib/actions/secrets';

/**
 * Транспорт карточных действий секретов: общий хелпер не меняет контракт —
 * без доступа сервис не зовётся, ошибка уникальности отдаётся текстом,
 * перечитка идёт только после успешной записи, а расшифровка не перечитывает.
 */
const refs = vi.hoisted(() => ({
  guard: { user: null as SessionUser | null, error: null as string | null },
  created: 0,
  revalidated: 0,
  revealValue: null as string | null,
  createError: null as unknown,
}));

vi.mock('@/lib/actions/_internal', () => ({
  requireSecretsAccess: async () => refs.guard,
  revalidateAll: () => {
    refs.revalidated += 1;
  },
}));

vi.mock('@/lib/services/secrets', () => {
  const unused = async () => {
    throw new Error('не должен вызываться в этом тесте');
  };
  return {
    createProject: unused,
    updateProject: unused,
    deleteProject: unused,
    upsertItem: unused,
    deleteItem: unused,
    revealItem: unused,
    createToken: unused,
    revokeToken: unused,
    createCard: async () => {
      refs.created += 1;
      if (refs.createError) throw refs.createError;
      return 5;
    },
    updateCard: unused,
    deleteCard: unused,
    upsertCardField: unused,
    deleteCardField: unused,
    revealCardField: async () => refs.revealValue,
    importCards: unused,
    createGrant: unused,
    revokeGrant: unused,
    createPolicy: unused,
    revokePolicy: unused,
  };
});

vi.mock('@/lib/services/bootstrap', () => ({
  createBootstrap: async () => null,
  revokeBootstrap: async () => false,
}));

const USER: SessionUser = {
  id: 1,
  username: 'owner',
  email: 'owner@example.test',
  firstName: '',
  lastName: '',
  isSuperuser: true,
};

beforeEach(() => {
  refs.guard = { user: USER, error: null };
  refs.created = 0;
  refs.revalidated = 0;
  refs.revealValue = null;
  refs.createError = null;
});

describe('карточные действия секретов', () => {
  it('без доступа не зовёт сервис и не перечитывает страницы', async () => {
    refs.guard = { user: null, error: 'Недостаточно прав' };

    expect(await createCardAction({ projectId: 1, title: 'Карточка' })).toEqual({
      ok: false,
      error: 'Недостаточно прав',
    });
    expect(refs.created).toBe(0);
    expect(refs.revalidated).toBe(0);
  });

  it('успешное создание возвращает id и перечитывает страницы', async () => {
    expect(await createCardAction({ projectId: 1, title: 'Карточка' })).toEqual({
      ok: true,
      data: { id: 5 },
    });
    expect(refs.created).toBe(1);
    expect(refs.revalidated).toBe(1);
  });

  it('гонка уникальности отдаётся внятной ошибкой без перечитки', async () => {
    refs.createError = { code: '23505' };

    expect(await createCardAction({ projectId: 1, title: 'Карточка' })).toEqual({
      ok: false,
      error: 'Карточка с таким программным обозначением уже есть',
    });
    expect(refs.revalidated).toBe(0);
  });

  it('расшифровка поля не перечитывает страницы', async () => {
    refs.revealValue = 'секрет';

    expect(await revealCardFieldAction(7)).toEqual({ ok: true, data: { value: 'секрет' } });
    expect(refs.revalidated).toBe(0);
  });

  it('некорректный id отсекается до сервиса', async () => {
    expect(await revealCardFieldAction(0)).toEqual({ ok: false, error: 'Некорректный id' });
    expect(refs.revalidated).toBe(0);
  });
});
