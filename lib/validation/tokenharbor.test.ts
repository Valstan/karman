import { describe, expect, it } from 'vitest';
import { parseTokenHarborAccountList, TOKENHARBOR_BATCH_MAX } from './tokenharbor';

const key = (n: number) => `thk_live_test_key_${n}`;

describe('TokenHarbor: разбор списка аккаунтов', () => {
  it('разбирает блоки «название / ключ» через пустую строку', () => {
    const result = parseTokenHarborAccountList(
      `основной\n${key(1)}\n\nрезервный\n${key(2)}\n`,
    );
    expect(result).toEqual({
      ok: true,
      items: [
        { name: 'основной', apiKey: key(1) },
        { name: 'резервный', apiKey: key(2) },
      ],
    });
  });

  it('терпит CRLF, лишние пробелы и несколько пустых строк', () => {
    const result = parseTokenHarborAccountList(
      `  основной  \r\n${key(1)}\r\n\r\n\r\n  резервный\r\n  ${key(2)}  `,
    );
    expect(result).toEqual({
      ok: true,
      items: [
        { name: 'основной', apiKey: key(1) },
        { name: 'резервный', apiKey: key(2) },
      ],
    });
  });

  it('отклоняет пустой список', () => {
    const result = parseTokenHarborAccountList('   \n\n  ');
    expect(result).toEqual({ ok: false, error: 'Вставьте список аккаунтов' });
  });

  it('требует ровно две строки в блоке и показывает его номер', () => {
    const result = parseTokenHarborAccountList(
      `основной\n${key(1)}\n\nрезервный\n${key(2)}\nлишняя строка`,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('№2');
    expect(result.error).toContain('ровно две строки');
  });

  it('проверяет ключ тем же правилом, что одиночная форма', () => {
    const result = parseTokenHarborAccountList('основной\nключ со пробелом');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('№1');
    expect(result.error).toContain('API-ключ не должен содержать пробелы');
  });

  it('ловит повтор названия внутри списка', () => {
    const result = parseTokenHarborAccountList(
      `основной\n${key(1)}\n\nосновной\n${key(2)}`,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('№2');
    expect(result.error).toContain('уже встречается');
  });

  it('ловит повтор ключа внутри списка', () => {
    const result = parseTokenHarborAccountList(
      `основной\n${key(1)}\n\nрезервный\n${key(1)}`,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('№2');
    expect(result.error).toContain('API-ключ уже встречается');
  });

  it('ограничивает размер пакета', () => {
    const text = Array.from(
      { length: TOKENHARBOR_BATCH_MAX + 1 },
      (_, index) => `аккаунт ${index + 1}\n${key(index)}`,
    ).join('\n\n');
    const result = parseTokenHarborAccountList(text);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain(String(TOKENHARBOR_BATCH_MAX));
  });
});
