import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { createTestDb, type TestDb } from '@/lib/db/test-db';
import { creditsBank, creditsCredit, creditsPayment, documentsDocument } from '@/lib/db/schema';
import { getDashboard } from '@/lib/services/dashboard';
import { renderReminderMessage } from '@/lib/services/reminder-render';
import { betweenDays, untilDays } from '@/lib/services/day-window';
import { formatMoney } from '@/lib/format';
import { moscowToday } from '@/lib/moscow';
import { shiftDate } from '@/lib/accounts/stats';
import { DOCUMENT_EXPIRY_SOON_DAYS, UPCOMING_PAYMENTS_WINDOW_DAYS } from '@/lib/constants';
import { UPCOMING_WINDOW_DAYS } from '@/lib/reminders/domain-templates';
import type { SessionUser } from '@/lib/auth/rbac';

/**
 * Гейт «граница суток — одна» (промт КАРМАНА #903).
 *
 * ## Что ловит
 *
 * Четыре запроса (дашборд и ежедневный дайджест) начинали день от
 * `CURRENT_DATE` — «сегодня» в поясе СЕССИИ postgres. Пояс сессии приложение
 * не задаёт (`lib/db/client.ts` — обычный пул без `options`), значит календарь
 * определяла настройка бокса, а не правило проекта. Правило проекта — и оно
 * объявлено прямо — московские сутки (`lib/moscow.ts`: «Московское время —
 * единственный календарь проекта»).
 *
 * Чем это видно: в ночном окне (между 21:00 и 24:00 МСК, если бокс в UTC)
 * календарь базы уже завтрашний, и окно «к оплате» уезжает на сутки — платёж,
 * который надо оплатить сегодня, из дайджеста выпадает.
 *
 * ## Почему гейт смотрит на БАЗУ, а не на исходник
 *
 * Поведением проверяется то самое, что важно: **день приходит из приложения**,
 * а не из календаря базы. Поэтому гейт:
 *
 * 1. ставит сессии базы пояс, у которого календарная дата ЗАВЕДОМО отличается от
 *    московской (иначе «сегодня» базы случайно совпало бы с московским и
 *    расхождение не показалось бы);
 * 2. проверяет, что окна дашборда и дайджеста всё равно считаются от
 *    московского дня;
 * 3. отдельно проверяет, что дефолтный день сервисов — тоже московский.
 *
 * Фикстуры расставлены РОВНО по краям окон (день, день+N, день+N+1), поэтому
 * смещение границы на сутки меняет выборку, а не только счётчик.
 */
const refs = vi.hoisted(() => ({ current: undefined as TestDb | undefined }));
vi.mock('@/lib/db/client', () => ({
  get db() {
    return refs.current;
  },
}));

const owner: SessionUser = {
  id: 1,
  username: 'admin',
  email: '',
  firstName: '',
  lastName: '',
  isSuperuser: true,
};

/** «Сегодня» гейта — московские сутки, снятые ОДИН раз. */
const TODAY = moscowToday();

/** День со сдвигом на сутки вперёд/назад от «сегодня». */
function day(offset: number): string {
  return shiftDate(TODAY, offset);
}

/**
 * Пояс, у которого календарная дата заведомо отличается от московской.
 *
 * Список разбросан по часовым поясам: UTC+14 и UTC−11 не могут оба попасть
 * в московский день, значит хотя бы один подойдёт ВСЕГДА.
 */
function zoneWithOtherDate(today: string): string {
  for (const zone of [
    'Pacific/Kiritimati',
    'Pacific/Midway',
    'Pacific/Pago_Pago',
    'Asia/Kathmandu',
    'Etc/GMT-12',
  ]) {
    if (dateInZone(zone) !== today) return zone;
  }
  throw new Error('не нашёлся часовой пояс с календарной датой, отличной от московской');
}

/** Календарная дата сейчас в указанном поясе. */
function dateInZone(zone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

describe('граница суток: день приходит из приложения, а не из календаря сессии базы', () => {
  let pg: PGlite | undefined;

  beforeAll(async () => {
    const t = await createTestDb();
    pg = t.pg;
    refs.current = t.db;

    // Сид bootstrap.sql приносит кредиты, платежи и документы владельца —
    // гейту нужны только свои строки, иначе счётчики считают чужие.
    await refs.current!.delete(creditsPayment);
    await refs.current!.delete(creditsCredit);
    await refs.current!.delete(documentsDocument);

    // Календарь сессии базы — заведомо не московский.
    await pg.exec(`SET TIME ZONE '${zoneWithOtherDate(TODAY)}'`);

    const [bank] = await refs.current!.select({ id: creditsBank.id }).from(creditsBank).limit(1);
    const [credit] = await refs.current!
      .insert(creditsCredit)
      .values({
        userId: owner.id,
        bankId: bank!.id,
        name: 'Кредит гейта',
        amount: '100000.00',
        interestRate: '10.00',
        monthlyPayment: '5000.00',
        paymentType: 'annuity',
        startDate: day(-30),
        status: 'active',
        termMonths: 12,
      })
      .returning({ id: creditsCredit.id });

    await refs.current!.insert(creditsPayment).values([
      // Просроченный — попадает и в дашборд, и в счётчик «Просрочено».
      { creditId: credit!.id, amount: '500.00', principalAmount: '400.00', interestAmount: '100.00', dueDate: day(-10), status: 'overdue' },
      { creditId: credit!.id, amount: '100.00', principalAmount: '80.00', interestAmount: '20.00', dueDate: day(-1), status: 'scheduled' },
      { creditId: credit!.id, amount: '1000.00', principalAmount: '800.00', interestAmount: '200.00', dueDate: day(0), status: 'scheduled' },
      { creditId: credit!.id, amount: '2000.00', principalAmount: '1600.00', interestAmount: '400.00', dueDate: day(UPCOMING_WINDOW_DAYS), status: 'scheduled' },
      { creditId: credit!.id, amount: '3000.00', principalAmount: '2400.00', interestAmount: '600.00', dueDate: day(UPCOMING_WINDOW_DAYS + 1), status: 'scheduled' },
      { creditId: credit!.id, amount: '4000.00', principalAmount: '3200.00', interestAmount: '800.00', dueDate: day(29), status: 'scheduled' },
      { creditId: credit!.id, amount: '5000.00', principalAmount: '4000.00', interestAmount: '1000.00', dueDate: day(UPCOMING_PAYMENTS_WINDOW_DAYS), status: 'scheduled' },
      // За день за окном — в дашборд не попадает.
      { creditId: credit!.id, amount: '6000.00', principalAmount: '4800.00', interestAmount: '1200.00', dueDate: day(UPCOMING_PAYMENTS_WINDOW_DAYS + 1), status: 'scheduled' },
    ]);

    await refs.current!.insert(documentsDocument).values([
      { userId: owner.id, categoryId: 1, title: 'Старый', documentType: 'passport', expiryDate: day(-1), isActive: true },
      { userId: owner.id, categoryId: 1, title: 'Сегодня', documentType: 'passport', expiryDate: day(0), isActive: true },
      { userId: owner.id, categoryId: 1, title: 'На краю окна', documentType: 'passport', expiryDate: day(DOCUMENT_EXPIRY_SOON_DAYS), isActive: true },
      // За день за окном — не попадает.
      { userId: owner.id, categoryId: 1, title: 'За окном', documentType: 'passport', expiryDate: day(DOCUMENT_EXPIRY_SOON_DAYS + 1), isActive: true },
      // Неактивный и без срока — не попадают никогда.
      { userId: owner.id, categoryId: 1, title: 'Неактивный', documentType: 'passport', expiryDate: day(0), isActive: false },
      { userId: owner.id, categoryId: 1, title: 'Без срока', documentType: 'passport', expiryDate: null, isActive: true },
    ]);
  });

  afterAll(async () => {
    refs.current = undefined;
    await pg?.close();
  });

  it('календарь сессии базы заведомо отличается от московского', async () => {
    const res = await pg!.query<{ d: string }>('select current_date::text as d');
    expect(res.rows[0]!.d, 'календарь сессии совпал с московским — расхождение не проверено').not.toBe(
      TODAY,
    );
  });

  it('дашборд считает окна от московского дня, а не от календаря базы', async () => {
    const data = await getDashboard(owner, TODAY);

    expect(data.upcomingPayments.map((p) => p.dueDate)).toEqual([
      day(-10),
      day(-1),
      day(0),
      day(UPCOMING_WINDOW_DAYS),
      day(UPCOMING_WINDOW_DAYS + 1),
      day(29),
      day(UPCOMING_PAYMENTS_WINDOW_DAYS),
    ]);

    expect(data.expiringDocuments.map((d) => d.expiryDate)).toEqual([
      day(-1),
      day(0),
      day(DOCUMENT_EXPIRY_SOON_DAYS),
    ]);
  });

  it('дайджест считает окна от московского дня, а не от календаря базы', async () => {
    const msg = await renderReminderMessage(
      { sourceType: 'digest', sourceId: null, userId: owner.id, title: '', body: '' },
      TODAY,
    );

    expect(msg.valid).toBe(true);
    expect(msg.text).toBe(
      [
        '📋 <b>Сводка KARMAN</b>',
        `💳 К оплате (${UPCOMING_WINDOW_DAYS} дн.): <b>2</b> на ${formatMoney('3000.00')}`,
        `🔴 Просрочено: <b>1</b> на ${formatMoney('500.00')}`,
        `📄 Истекает документов (${DOCUMENT_EXPIRY_SOON_DAYS} дн.): <b>2</b>`,
      ].join('\n'),
    );
  });

  it('дефолтный день сервисов — московские сутки', async () => {
    // Если московские сутки сменились прямо во время прогона — повторить:
    // иначе сравнение дня «до» и «после» дало бы ложный красный.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = moscowToday();
      const implicit = await getDashboard(owner);
      const after = moscowToday();
      if (before !== after) continue;

      const explicit = await getDashboard(owner, before);
      expect(implicit.upcomingPayments.map((p) => p.dueDate)).toEqual(
        explicit.upcomingPayments.map((p) => p.dueDate),
      );
      expect(implicit.expiringDocuments.map((d) => d.expiryDate)).toEqual(
        explicit.expiringDocuments.map((d) => d.expiryDate),
      );
      return;
    }
    throw new Error('московские сутки сменились во время прогона гейта');
  });

  it('некорректная дата суток — внятная ошибка, а не ошибка SQL', () => {
    expect(() => betweenDays(creditsPayment.dueDate, '2026-13-40', 7)).toThrow(
      /Некорректная дата суток/,
    );
    expect(() => untilDays(documentsDocument.expiryDate, 'сегодня', 30)).toThrow(
      /Некорректная дата суток/,
    );
  });
});

describe('правило границы суток живёт в одном месте', () => {
  const ROOT = join(__dirname, '..', '..');

  /** Исходники `lib/services/` — без тестов. */
  function serviceSources(): { file: string; source: string }[] {
    const dir = join(ROOT, 'lib', 'services');
    const out: { file: string; source: string }[] = [];
    const walk = (current: string) => {
      for (const entry of readdirSync(current)) {
        const full = join(current, entry);
        if (statSync(full).isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.endsWith('.ts') || entry.endsWith('.test.ts')) continue;
        out.push({
          file: relative(ROOT, full).split(sep).join('/'),
          source: readFileSync(full, 'utf8'),
        });
      }
    };
    walk(dir);
    return out;
  }

  /** Исходник без комментариев: объяснение правила — не его применение. */
  function withoutComments(source: string): string {
    return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
  }

  it('в сервисах нет календаря сессии базы — день приходит из приложения', () => {
    const offenders = serviceSources()
      .filter((mod) => /current_date/i.test(withoutComments(mod.source)))
      .map((mod) => mod.file);
    expect(
      offenders,
      'В сервисах снова появился CURRENT_DATE: это календарь СЕССИИ postgres, а не ' +
        'московские сутки — правило проекта. Берите день из приложения ' +
        '(lib/services/day-window.ts).',
    ).toEqual([]);
  });
});
