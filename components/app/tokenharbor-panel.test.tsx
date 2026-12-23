import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { TokenHarborAccountView } from '@/lib/services/tokenharbor';
import { TokenHarborPanel } from './tokenharbor-panel';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

const base = {
  usedAt: null,
  availableAt: null,
};

const accounts: TokenHarborAccountView[] = [
  { id: 1, name: 'старый', createdAt: '2026-12-23T10:00:00.000Z', ...base },
  { id: 2, name: 'новый', createdAt: '2026-12-23T12:00:00.000Z', ...base },
  { id: 3, name: 'ранний по id', createdAt: '2026-12-23T09:00:00.000Z', ...base },
];

describe('TokenHarborPanel: последний добавленный аккаунт', () => {
  it('показывает над формой самый свежий по createdAt', () => {
    const html = renderToStaticMarkup(
      <TokenHarborPanel accounts={accounts} serverNow="2026-12-23T13:00:00.000Z" />,
    );
    expect(html).toContain('Последний добавленный аккаунт:');
    expect(html).toContain('«новый»');
  });

  it('без аккаунтов строку не показывает', () => {
    const html = renderToStaticMarkup(
      <TokenHarborPanel accounts={[]} serverNow="2026-12-23T13:00:00.000Z" />,
    );
    expect(html).not.toContain('Последний добавленный аккаунт:');
  });
});
