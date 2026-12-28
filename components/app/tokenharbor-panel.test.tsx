import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { TokenHarborAccountView } from '@/lib/services/tokenharbor';
import { TokenHarborPanel } from './tokenharbor-panel';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

const base = {
  project: null,
  usedAt: null,
  availableAt: null,
  windowStartedAt: null,
  windowEndsAt: null,
  allowanceUsedPct: null,
  allowanceExhausted: null,
  allowanceResetAt: null,
  allowanceTrackedUntil: null,
  allowancePlan: null,
  allowanceCheckedAt: null,
  allowanceError: null,
  allowanceErrorAt: null,
  allowanceInvalid: false,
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

describe('TokenHarborPanel: окно, остаток и проект', () => {
  const active: TokenHarborAccountView = {
    id: 4,
    name: 'в окне',
    project: 'сарафан',
    createdAt: '2026-12-23T09:00:00.000Z',
    usedAt: '2026-12-23T10:00:00.000Z',
    availableAt: '2026-12-30T11:00:00.000Z',
    windowStartedAt: '2026-12-23T10:00:00.000Z',
    windowEndsAt: '2026-12-30T11:00:00.000Z',
    allowanceUsedPct: 48,
    allowanceExhausted: false,
    allowanceResetAt: '2026-12-30T10:00:00.000Z',
    allowanceTrackedUntil: '2026-12-23T15:00:00.000Z',
    allowancePlan: 'Free tier',
    allowanceCheckedAt: '2026-12-23T12:55:00.000Z',
    allowanceError: null,
    allowanceErrorAt: null,
    allowanceInvalid: false,
  };

  it('показывает активированный аккаунт, проект и полоску остатка', () => {
    const html = renderToStaticMarkup(
      <TokenHarborPanel
        accounts={[active]}
        serverNow="2026-12-23T13:00:00.000Z"
        passwordSet
        stats={[
          {
            project: 'сарафан',
            activations: 3,
            active: 1,
            lastActivatedAt: '2026-12-23T12:00:00.000Z',
          },
        ]}
      />,
    );
    expect(html).toContain('Всего аккаунтов:');
    expect(html).toContain('в окне: 1');
    expect(html).toContain('сарафан');
    expect(html).toContain('Использовано 48%');
    expect(html).toContain('Осталось 52%');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="48"');
    expect(html).toContain('Скопировать пароль');
    expect(html).toContain('Изменить');
    expect(html).toContain('Изменить пароль');
    expect(html).toContain('в зашифрованном виде.');
    expect(html).not.toContain('Один пароль для всех аккаунтов');
    expect(html).not.toContain('Пароль сохранён.');
    expect(html).not.toContain('Сохранить пароль');
    expect(html).not.toContain('«Скопировать ключ» доступна всегда');
    expect(html).not.toContain('Сверху — активированные');
    expect(html).toContain('Проверить остаток только этого аккаунта');
    expect(html).toContain('Статистика по проектам');
    expect(html).toContain('сейчас в окне');
    expect(html).toContain('сброс через');
    expect(html).toContain('Free tier · проверка');
    expect(html).not.toContain('Последнее копирование:');
    expect(html).not.toContain('Сброс лимита TokenHarbor:');
    expect(html).not.toContain('В окне 7 суток');
    expect(html).not.toContain('Автопроверка');
    expect(html).not.toContain('(МСК)');
  });

  it('показывает исчерпанный лимит, но кнопку копирования не прячет', () => {
    const exhausted: TokenHarborAccountView = {
      ...active,
      allowanceUsedPct: 100,
      allowanceExhausted: true,
      allowanceResetAt: '2026-12-30T10:00:00.000Z',
    };
    const html = renderToStaticMarkup(
      <TokenHarborPanel
        accounts={[exhausted]}
        serverNow="2026-12-23T13:00:00.000Z"
      />,
    );
    expect(html).toContain('Лимит исчерпан');
    expect(html).toContain('Скопировать ключ');
    expect(html).not.toContain('Лимит исчерпан — проверка остановлена');
    expect(html).not.toContain('Автопроверка остановлена');
    const copyButtons = html.match(/<button[^>]*>[^<]*Скопировать ключ<\/button>/g) ?? [];
    expect(copyButtons.length).toBeGreaterThan(0);
    for (const button of copyButtons) {
      expect(button).not.toMatch(/\sdisabled(?:=|>|\s)/);
    }
  });

  it('держит сетку, ставит активированные выше свободных, а исчерпанные вниз', () => {
    const activeOk: TokenHarborAccountView = {
      ...active,
      id: 10,
      name: 'активный-ок',
    };
    const activeExhausted: TokenHarborAccountView = {
      ...active,
      id: 11,
      name: 'активный-исчерпан',
      allowanceUsedPct: 100,
      allowanceExhausted: true,
    };
    const freeOk: TokenHarborAccountView = {
      ...base,
      id: 12,
      name: 'свободный-ок',
      createdAt: '2026-12-23T09:00:00.000Z',
    };
    const freeExhausted: TokenHarborAccountView = {
      ...base,
      id: 13,
      name: 'свободный-исчерпан',
      createdAt: '2026-12-23T09:00:00.000Z',
      allowanceUsedPct: 100,
      allowanceExhausted: true,
      allowanceResetAt: '2026-12-30T10:00:00.000Z',
    };
    const newest: TokenHarborAccountView = {
      ...base,
      id: 14,
      name: 'самый-новый',
      createdAt: '2026-12-23T12:00:00.000Z',
      usedAt: '2026-12-23T12:00:00.000Z',
    };

    const html = renderToStaticMarkup(
      <TokenHarborPanel
        accounts={[activeExhausted, freeExhausted, freeOk, activeOk, newest]}
        serverNow="2026-12-23T13:00:00.000Z"
      />,
    );
    expect(html).toContain('lg:grid-cols-2');
    expect(html).not.toContain('row-span-2');
    expect(html).not.toContain('order-first');
    expect(html).not.toContain('order-last');
    expect(html.indexOf('>Статистика по проектам<')).toBeLessThan(
      html.indexOf('>Аккаунты<'),
    );
    const listHtml = html.slice(html.indexOf('data-account-id'));
    expect(listHtml.indexOf('активный-ок')).toBeLessThan(listHtml.indexOf('самый-новый'));
    expect(listHtml.indexOf('самый-новый')).toBeLessThan(listHtml.indexOf('свободный-ок'));
    expect(listHtml.indexOf('свободный-ок')).toBeLessThan(
      listHtml.indexOf('свободный-исчерпан'),
    );
    expect(listHtml.indexOf('свободный-исчерпан')).toBeLessThan(
      listHtml.indexOf('активный-исчерпан'),
    );
    const cardClasses = [...html.matchAll(/<article[^>]*class="([^"]*)"/g)].map(
      (match) => match[1],
    );
    expect(cardClasses).toHaveLength(5);
    expect(cardClasses[0]).toContain('bg-muted');
    expect(cardClasses[1]).toContain('bg-card');
    expect(cardClasses[2]).toContain('bg-muted');
    expect(cardClasses[3]).toContain('bg-card');
    expect(cardClasses[4]).toContain('bg-muted');

    const firstCardStart = listHtml.indexOf('<article');
    const firstCardHtml = listHtml.slice(
      firstCardStart,
      listHtml.indexOf('</article>', firstCardStart),
    );
    expect(firstCardHtml.indexOf('Проект:')).toBeLessThan(
      firstCardHtml.indexOf('Скопировать ключ'),
    );
  });

  it('ставит свежий активированный аккаунт выше, даже если у него меньше остатка', () => {
    const older = {
      ...active,
      id: 20,
      name: 'старый-активен',
      usedAt: '2026-12-23T09:00:00.000Z',
      allowanceUsedPct: 5,
      allowanceResetAt: '2026-12-30T10:00:00.000Z',
    };
    const recent = {
      ...active,
      id: 21,
      name: 'свежий-активен',
      usedAt: '2026-12-23T12:30:00.000Z',
      allowanceUsedPct: 90,
      allowanceResetAt: '2026-12-30T10:00:00.000Z',
    };
    const free = {
      ...base,
      id: 22,
      name: 'свободный-ниже',
      createdAt: '2026-12-23T09:00:00.000Z',
    };

    const html = renderToStaticMarkup(
      <TokenHarborPanel
        accounts={[free, older, recent]}
        serverNow="2026-12-23T13:00:00.000Z"
      />,
    );
    const listHtml = html.slice(html.indexOf('data-account-id'));
    expect(listHtml.indexOf('свежий-активен')).toBeLessThan(
      listHtml.indexOf('старый-активен'),
    );
    expect(listHtml.indexOf('старый-активен')).toBeLessThan(
      listHtml.indexOf('свободный-ниже'),
    );
  });
});
