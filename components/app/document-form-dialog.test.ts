import { describe, expect, it, vi } from 'vitest';
import { documentFormPayload, type DocumentFormValues } from './document-form-dialog';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

describe('DocumentFormDialog: payload правки', () => {
  it('передаёт текущее description, чтобы правка его не стирала', () => {
    const values: DocumentFormValues = {
      title: 'Паспорт',
      description: 'старое описание',
      documentType: 'Паспорт',
      documentNumber: '123',
      issueDate: '2020-01-01',
      expiryDate: '',
      issuingAuthority: 'МВД',
      holder: '',
      isActive: true,
      categoryId: '8',
      templateId: '',
      fields: [],
    };

    expect(documentFormPayload(values).description).toBe('старое описание');
  });
});
