import { describe, expect, it } from 'vitest';
import { grantsGate } from './grants-gate';

/**
 * Контроль к разбору запроса на входе маршрутов выдач.
 *
 * Здесь жил СВОЙ `clientIp` — первый элемент `X-Forwarded-For`, то есть ровно то,
 * что подставил клиент (nginx этот заголовок дополняет, а не перезаписывает).
 * Отсюда два дефекта, оба из аудита #057 (находка R1), закрытые в остальных
 * девяти роутах:
 *
 * - адрес в rate-limit менялся на каждом запросе — счётчик обнулялся, лимит не
 *   срабатывал никогда;
 * - значение заголовка шло в `secrets_audit.ip` (varchar(64)) как есть — длинный
 *   хвост ронял INSERT анонимным запросом.
 */
function request(headers: Record<string, string>): Request {
  return new Request('https://example.test/api/secrets/grants', { headers });
}

function gateOf(req: Request): { token: string; ip: string | null } {
  const gate = grantsGate(req);
  if (gate instanceof Response) throw new Error('ожидался проход гейта');
  return gate;
}

describe('grantsGate — разбор запроса', () => {
  it('без Bearer-токена — 401', () => {
    const res = grantsGate(request({}));
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(401);
  });

  it('Bearer-токен комнаты разбирается по общему контракту', () => {
    expect(gateOf(request({ authorization: 'Bearer skm_secret' })).token).toBe('skm_secret');
  });

  it('адрес берётся из доверенного X-Real-IP, а не из первого элемента X-Forwarded-For', () => {
    // Ровно тот обход, которым счётчик неудач обнулялся на каждый запрос.
    const a = gateOf(
      request({
        authorization: 'Bearer skm_secret',
        'x-real-ip': '203.0.113.7',
        'x-forwarded-for': '10.0.0.1, 203.0.113.7',
      }),
    );
    const b = gateOf(
      request({
        authorization: 'Bearer skm_secret',
        'x-real-ip': '203.0.113.7',
        'x-forwarded-for': '10.0.0.2, 203.0.113.7',
      }),
    );
    expect(a.ip).toBe('203.0.113.7');
    expect(b.ip).toBe(a.ip);
  });

  it('мусорный адрес не доезжает до бакета и до аудита (ip — varchar(64))', () => {
    const gate = gateOf(
      request({ authorization: 'Bearer skm_secret', 'x-forwarded-for': 'A'.repeat(200) }),
    );
    expect(gate.ip).toBeNull();
  });

  it('без заголовков адрес — null, а не исключение', () => {
    expect(gateOf(request({ authorization: 'Bearer skm_secret' })).ip).toBeNull();
  });
});
