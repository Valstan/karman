import { describe, expect, it, vi } from 'vitest';
import type { SessionUser } from '@/lib/auth/rbac';

/**
 * Гейт действия «сохранить поля документа» (промт КАРМАНА #931).
 *
 * ## Что было сломано
 *
 * Панель полей документа после сохранения сбрасывала форму на ЛОКАЛЬНЫЕ
 * значения (`reset(values)`), хотя сервер сохраняет не их:
 *
 * - строка с пустым названием выбрасывается (человек добавил строку, не
 *   заполнил и нажал «Сохранить»);
 * - значения обрезаются по краям (валидатор режет их `.trim()`).
 *
 * То есть форма показывала то, чего в базе нет, и человек уходил с мыслью,
 * что пустая строка и несохранённые пробелы лежат в документе. Комментарий в
 * коде прямо обещал обратное — «перечитываем с сервера», — а код этого не
 * делал.
 *
 * ## Что теперь
 *
 * Действие возвращает СОХРАНЁННЫЕ строки, и панель сбрасывается на них. Значит
 * форма показывает ровно то, что лежит в базе.
 *
 * Гейт проверяет контракт действия: что оно отдаёт те же строки, которые
 * ушли в запись — без пустых названий и с обрезанными значениями.
 */

const refs = vi.hoisted(() => ({
  user: undefined as SessionUser | undefined,
  saved: [] as { name: string; value: string }[][],
}));

vi.mock('@/lib/actions/_internal', () => ({
  currentUserOrNull: () => refs.user,
  revalidateAll: () => {},
}));

vi.mock('@/lib/services/documents', () => ({
  createDocument: async () => 1,
  updateDocument: async () => true,
  deleteDocument: async () => true,
  setCircleShared: async () => 0,
  replaceDocumentFields: async (
    _user: SessionUser,
    _id: number,
    fields: { name: string; value: string }[],
  ) => {
    refs.saved.push(fields);
    return true;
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

async function callAction() {
  const { saveDocumentFieldsAction } = await import('@/lib/actions/documents');
  return saveDocumentFieldsAction({
    id: 7,
    fields: [
      { name: 'Серия', value: ' 1234 ' },
      { name: '   ', value: 'без названия' },
      { name: 'Код', value: '001' },
    ],
  });
}

describe('сохранение полей документа отдаёт то, что реально сохранено', () => {
  it('действие возвращает сохранённые строки: без пустых названий, с обрезанными значениями', async () => {
    refs.user = USER;
    refs.saved = [];

    const result = await callAction();

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data?.fields).toEqual([
      { name: 'Серия', value: '1234' },
      { name: 'Код', value: '001' },
    ]);
  });

  it('в запись уходят ровно те же строки, что и в ответе', async () => {
    refs.user = USER;
    refs.saved = [];

    const result = await callAction();

    expect(refs.saved).toHaveLength(1);
    expect(refs.saved[0]).toEqual([
      { name: 'Серия', value: '1234' },
      { name: 'Код', value: '001' },
    ]);
    expect(result.ok && result.data?.fields).toEqual(refs.saved[0]);
  });
});
