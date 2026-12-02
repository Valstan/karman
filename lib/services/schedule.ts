import { addMonths } from '@/lib/dates';
import { fromKopecks, toKopecks } from '@/lib/money';
import type { PaymentType } from '@/lib/db/schema';

export type ScheduleRow = {
  dueDate: string;
  amount: string;
  principalAmount: string | null;
  interestAmount: string | null;
  status: 'scheduled';
};

export type GenerateScheduleParams = {
  amount: string; // тело кредита
  annualRatePercent: string; // годовая ставка, %
  termMonths: number;
  startDate: string; // дата выдачи; первый платёж — через месяц
  paymentType: PaymentType;
  monthlyPayment?: string | null;
};

/**
 * Чистая функция генерации графика платежей.
 * Вся арифметика — в копейках (целые), последний платёж добирает округление,
 * так что Σprincipal == amount ровно.
 */
export function generateSchedule(params: GenerateScheduleParams): ScheduleRow[] {
  const { amount, annualRatePercent, termMonths, startDate, paymentType, monthlyPayment } = params;
  const n = Math.trunc(termMonths);
  if (n < 1) {
    return [];
  }

  const principal = toKopecks(amount);
  if (principal <= 0) {
    return [];
  }

  // Ставка — число. Без этой проверки график собирался из NaN: проценты
  // «−NaN», платежи «NaN.NaN» — и такая строка молча уезжала в
  // `credits_payment` (в базе нет ограничения «сумма ≥ 0»).
  const rateText = String(annualRatePercent).trim().replace(',', '.');
  const ratePercent = rateText === '' ? Number.NaN : Number(rateText);
  if (!Number.isFinite(ratePercent) || ratePercent < 0) {
    return [];
  }

  const monthlyRate = ratePercent / 100 / 12;

  if (paymentType === 'other') {
    if (!monthlyPayment) {
      return [];
    }
    const pay = fromKopecks(toKopecks(monthlyPayment));
    return Array.from({ length: n }, (_, k) => ({
      dueDate: addMonths(startDate, k + 1),
      amount: pay,
      principalAmount: null,
      interestAmount: null,
      status: 'scheduled' as const,
    }));
  }

  if (paymentType === 'differentiated') {
    return generateDifferentiated(principal, monthlyRate, n, startDate);
  }

  return generateAnnuity(principal, monthlyRate, n, startDate);
}

function generateAnnuity(
  principal: number,
  i: number,
  n: number,
  startDate: string,
): ScheduleRow[] {
  const rows: ScheduleRow[] = [];
  let balance = principal;

  // Размер аннуитетного платежа (копейки). При нулевой ставке — равные доли тела.
  const annuity = i === 0 ? Math.round(principal / n) : Math.round((principal * i) / (1 - Math.pow(1 + i, -n)));

  for (let m = 1; m <= n; m += 1) {
    const interest = i === 0 ? 0 : Math.round(balance * i);
    let principalPart = annuity - interest;
    let payment = annuity;

    // Платёж не может быть больше остатка: остаток — это всё, что осталось
    // погасить. Пока долг жив, платёж плановый; платёж, который перекрывает
    // остаток, гасит долг целиком — тело равно остатку, проценты начислены
    // на него за этот месяц.
    //
    // Раньше здесь стояло только «последний платёж гасит остаток». Но проценты
    // округляются по месяцам, а платёж считается один раз по формуле, и
    // накопленная ошибка округления (до ±0,5 копейки на месяц) уводила
    // остаток в минус ещё ДО последнего месяца: в график попадали
    // отрицательные проценты, тело и платёж (на 600-месячном графике под 25%
    // — платёж −28 691,20 ₽), и такая строка молча уезжала в
    // `credits_payment`.
    if (m === n || principalPart >= balance) {
      principalPart = balance > 0 ? balance : 0;
      payment = principalPart + interest;
    }

    balance -= principalPart;

    rows.push({
      dueDate: addMonths(startDate, m),
      amount: fromKopecks(payment),
      principalAmount: fromKopecks(principalPart),
      interestAmount: fromKopecks(interest),
      status: 'scheduled',
    });

    // Долг погашен раньше срока — дальше платить нечего.
    if (balance <= 0) {
      break;
    }
  }

  return rows;
}

function generateDifferentiated(
  principal: number,
  i: number,
  n: number,
  startDate: string,
): ScheduleRow[] {
  const rows: ScheduleRow[] = [];
  let balance = principal;
  const basePrincipal = Math.floor(principal / n);

  for (let m = 1; m <= n; m += 1) {
    const interest = i === 0 ? 0 : Math.round(balance * i);
    const principalPart = m === n ? balance : basePrincipal;
    balance -= principalPart;

    rows.push({
      dueDate: addMonths(startDate, m),
      amount: fromKopecks(principalPart + interest),
      principalAmount: fromKopecks(principalPart),
      interestAmount: fromKopecks(interest),
      status: 'scheduled',
    });
  }

  return rows;
}
