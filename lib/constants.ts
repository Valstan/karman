import type { CreditStatus, PaymentStatus, PaymentType } from '@/lib/db/schema';
import { daysUntil } from '@/lib/dates';

type BadgeVariant = 'default' | 'secondary' | 'destructive' | 'outline';

/**
 * Документ считается «истекающим скоро», если до конца срока ≤ этого числа дней.
 *
 * Одно правило — три потребителя: бейдж на карточке (`documentExpiryBadge`),
 * список истекающих на дашборде и счётчик в ежедневном дайджесте. Раньше оно
 * было написано в двух местах (`DOCUMENT_EXPIRY_SOON_DAYS` и `DOC_WINDOW_DAYS`
 * в `lib/reminders/domain-templates.ts`) — два числа с одним смыслом, и они
 * могли разъехаться молча.
 */
export const DOCUMENT_EXPIRY_SOON_DAYS = 30;

/**
 * Окно «платежи в ближайшие N дней» на дашборде. Без нижней границы:
 * просроченные платежи тоже показываются.
 */
export const UPCOMING_PAYMENTS_WINDOW_DAYS = 30;

export const CREDIT_STATUS_LABELS: Record<CreditStatus, string> = {
  active: 'Активен',
  overdue: 'Просрочен',
  closed: 'Закрыт',
};

export const CREDIT_STATUS_VARIANT: Record<CreditStatus, BadgeVariant> = {
  active: 'default',
  overdue: 'destructive',
  closed: 'secondary',
};

export const PAYMENT_STATUS_LABELS: Record<PaymentStatus, string> = {
  scheduled: 'Запланирован',
  overdue: 'Просрочен',
  paid: 'Оплачен',
};

export const PAYMENT_STATUS_VARIANT: Record<PaymentStatus, BadgeVariant> = {
  scheduled: 'secondary',
  overdue: 'destructive',
  paid: 'default',
};

export const PAYMENT_TYPE_LABELS: Record<PaymentType, string> = {
  annuity: 'Аннуитетный',
  differentiated: 'Дифференцированный',
  other: 'Другой',
};

export function creditStatusLabel(status: string): string {
  return CREDIT_STATUS_LABELS[status as CreditStatus] ?? status;
}

export function creditStatusVariant(status: string): BadgeVariant {
  return CREDIT_STATUS_VARIANT[status as CreditStatus] ?? 'outline';
}

export function paymentStatusLabel(status: string): string {
  return PAYMENT_STATUS_LABELS[status as PaymentStatus] ?? status;
}

export function paymentStatusVariant(status: string): BadgeVariant {
  return PAYMENT_STATUS_VARIANT[status as PaymentStatus] ?? 'outline';
}

export function paymentTypeLabel(type: string): string {
  return PAYMENT_TYPE_LABELS[type as PaymentType] ?? type;
}

/**
 * Бейдж срока действия документа по дате `expiryDate` (`YYYY-MM-DD`).
 * Возвращает `null`, если срока нет или до него далеко (> DOCUMENT_EXPIRY_SOON_DAYS).
 */
export function documentExpiryBadge(
  expiryDate: string | null | undefined,
  today?: string,
): { label: string; variant: BadgeVariant } | null {
  if (!expiryDate) return null;
  const left = daysUntil(expiryDate, today);
  if (left < 0) return { label: 'Просрочен', variant: 'destructive' };
  if (left === 0) return { label: 'Истекает сегодня', variant: 'destructive' };
  if (left <= DOCUMENT_EXPIRY_SOON_DAYS) {
    return { label: `Истекает через ${left} дн.`, variant: 'outline' };
  }
  return null;
}
