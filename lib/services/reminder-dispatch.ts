import 'server-only';
import { and, eq, isNotNull, lte, sql } from 'drizzle-orm';
import { db, pool } from '@/lib/db/client';
import { pgAdvisoryLockPool, withSessionAdvisoryLock } from '@/lib/db/advisory-lock';
import { reminder, reminderDelivery, reminderSchedule, telegramLink } from '@/lib/db/schema';
import { sendMessage } from '@/lib/telegram/client';
import { buildReminderKeyboard } from '@/lib/telegram/keyboards';
import { computeNextFire } from '@/lib/reminders/schedule';
import {
  reconcileDomainReminders,
  type DomainReminderSyncResult,
} from '@/lib/services/reminder-sync';
import { renderReminderMessage } from '@/lib/services/reminder-render';
import type { ScheduleSpec } from '@/lib/reminders/types';

// Произвольная константа advisory-lock — единственный диспетчер за раз (single-flight
// без redis): пересекающиеся тики воркера не шлют дважды.
//
// Блокировка СЕССИОННАЯ (Postgres: advisory-локи принадлежат сессии), поэтому её
// берут и снимают на ОДНОМ соединении — см. `lib/db/advisory-lock.ts`. Раньше замок
// и размок шли через `db.execute(...)`, то есть через ПУЛ, и размок уезжал на
// чужую сессию: он не срабатывал, блокировка висела на соединении навсегда, и
// следующие тики молча уходили («занято») — напоминания переставали доставляться,
// и ничего об этом не говорило.
const DISPATCH_LOCK_KEY = 738_201;
const BATCH_LIMIT = 200;

export type DispatchResult = {
  scanned: number;
  sent: number;
  failed: number;
  skipped: number;
  locked?: boolean;
  /** Что сделал проход синхронизации доменных напоминаний (след, мандат brain 19.11). */
  sync?: DomainReminderSyncResult;
};

export async function dispatchDueReminders(): Promise<DispatchResult> {
  const outcome = await withSessionAdvisoryLock(
    pgAdvisoryLockPool(pool),
    DISPATCH_LOCK_KEY,
    runDispatch,
  );
  if (!outcome.acquired) {
    // Блокировку держит другая сессия — тик пропускаем (как и раньше).
    return { scanned: 0, sent: 0, failed: 0, skipped: 0, locked: true };
  }
  return outcome.value!;
}

/**
 * Скан созревших напоминаний и отправка в Telegram. Идемпотентность — на
 * UNIQUE(reminder_id, fire_slot): claim слота через ON CONFLICT DO NOTHING.
 *
 * Вызывается под блокировкой (см. `dispatchDueReminders`).
 */
async function runDispatch(): Promise<DispatchResult> {
  // Синхронизируем доменные авто-напоминания (платежи/документы) с текущими данными.
  // След на каждый проход пишет сама синхронизация (мандат brain 19.11): иначе «задача
  // идёт» и «задача молчала» неразличимы.
  let sync: DomainReminderSyncResult | undefined;
  try {
    sync = await reconcileDomainReminders();
  } catch (error) {
    console.error('[reminders/dispatch] reconcile error', error);
  }

  const due = await db
    .select({
      scheduleId: reminderSchedule.id,
      reminderId: reminderSchedule.reminderId,
      nextFireAt: reminderSchedule.nextFireAt,
      spec: reminderSchedule.spec,
      fireCount: reminderSchedule.fireCount,
      userId: reminder.userId,
      title: reminder.title,
      body: reminder.bodyTemplate,
      sourceType: reminder.sourceType,
      sourceId: reminder.sourceId,
      silent: reminder.silent,
    })
    .from(reminderSchedule)
    .innerJoin(reminder, eq(reminder.id, reminderSchedule.reminderId))
    .where(
      and(
        isNotNull(reminderSchedule.nextFireAt),
        lte(reminderSchedule.nextFireAt, sql`now()`),
        eq(reminder.status, 'active'),
      ),
    )
    .orderBy(reminderSchedule.nextFireAt)
    .limit(BATCH_LIMIT);

  let sent = 0;
  let failed = 0;
  let skipped = 0;

  for (const row of due) {
    const fireSlot = row.nextFireAt!;

    // Claim слота — защита от двойной отправки.
    //
    // Слот, который остался 'pending' (Telegram ответил 429 — сообщение НЕ
    // доставлено), забираем СНОВА. Раньше claim был `ON CONFLICT DO NOTHING`,
    // и такой слот НАВСЕГДА оставался в журнале: следующий тик получал пусто,
    // слот не отправлялся больше НИКОГДА, а расписание не сдвигалось (advance()
    // в ветке 429 не зовётся) — и оставалось в due-сканировании навсегда.
    //
    // Условие обновления — только 'pending' (сообщение не доставлено, можно
    // повторить). Уже отправленные и заведённые слоты (sent/failed/skipped) не
    // трогаем: для них условие не выполняется, строка не возвращается, и защита
    // от двойной отправки остаётся прежней.
    //
    // Побочный край, честно: если процесс умрёт между «Telegram принял» и
    // записью 'sent', слот тоже останется 'pending' и уйдёт повторно — владелец
    // получит напоминание дважды. Окно там — миллисекунды, и это лучше, чем
    // прежнее «сообщение потеряно навсегда, расписание застряло».
    const claim = await db
      .insert(reminderDelivery)
      .values({
        reminderId: row.reminderId,
        scheduleId: row.scheduleId,
        fireSlot,
        status: 'pending',
      })
      .onConflictDoUpdate({
        target: [reminderDelivery.reminderId, reminderDelivery.fireSlot],
        set: { status: 'pending' },
        setWhere: sql`${reminderDelivery.status} = 'pending'`,
      })
      .returning({ id: reminderDelivery.id });

    if (claim.length === 0) {
      continue; // слот уже обработан другим тиком
    }
    const deliveryId = claim[0]!.id;

    const [link] = await db
      .select()
      .from(telegramLink)
      .where(eq(telegramLink.userId, row.userId))
      .limit(1);

    if (!link?.chatId || !link.isActive) {
      await markDelivery(deliveryId, 'skipped', 'Telegram не привязан');
      await advance(row.scheduleId, row.spec, fireSlot, row.fireCount);
      skipped += 1;
      continue;
    }

    // Доменные напоминания: подстановка из живой строки + проверка актуальности.
    const msg = await renderReminderMessage({
      sourceType: row.sourceType,
      sourceId: row.sourceId,
      userId: row.userId,
      title: row.title,
      body: row.body,
    });
    if (!msg.valid) {
      // Дайджесту нечего сообщить сегодня (или источник неактуален) — пропуск + перенос.
      await markDelivery(deliveryId, 'skipped', 'нет данных для сообщения');
      await advance(row.scheduleId, row.spec, fireSlot, row.fireCount);
      skipped += 1;
      continue;
    }
    const res = await sendMessage({
      chatId: link.chatId,
      text: msg.text,
      disableNotification: row.silent,
      // Кнопки Готово/Отложить — только у свободных напоминаний; дайджест информативный.
      replyMarkup: row.sourceType === 'freeform' ? buildReminderKeyboard(deliveryId) : undefined,
    });

    if (res.ok) {
      await db
        .update(reminderDelivery)
        .set({
          status: 'sent',
          tgChatId: link.chatId,
          tgMessageId: res.result.message_id,
          sentAt: new Date().toISOString(),
        })
        .where(eq(reminderDelivery.id, deliveryId));
      await advance(row.scheduleId, row.spec, fireSlot, row.fireCount);
      sent += 1;
    } else if (res.kind === 'rate_limited') {
      // Бэкофф: оставляем pending, прерываем батч — добьём на следующем тике.
      await db
        .update(reminderDelivery)
        .set({ attempts: sql`${reminderDelivery.attempts} + 1`, lastError: res.description })
        .where(eq(reminderDelivery.id, deliveryId));
      break;
    } else {
      if (res.kind === 'blocked') {
        await db.update(telegramLink).set({ isActive: false }).where(eq(telegramLink.id, link.id));
      }
      await markDelivery(deliveryId, 'failed', res.description);
      await advance(row.scheduleId, row.spec, fireSlot, row.fireCount);
      failed += 1;
    }
  }

  return { scanned: due.length, sent, failed, skipped, ...(sync ? { sync } : {}) };
}

async function markDelivery(id: number, status: 'failed' | 'skipped', error: string): Promise<void> {
  await db
    .update(reminderDelivery)
    .set({ status, lastError: error, attempts: sql`${reminderDelivery.attempts} + 1` })
    .where(eq(reminderDelivery.id, id));
}

async function advance(
  scheduleId: number,
  spec: ScheduleSpec,
  firedSlotIso: string,
  oldFireCount: number,
): Promise<void> {
  const newCount = oldFireCount + 1;
  await db
    .update(reminderSchedule)
    .set({
      // Следующее срабатывание строго после только что сработавшего слота.
      nextFireAt: computeNextFire(spec, firedSlotIso, newCount),
      lastFiredAt: new Date().toISOString(),
      fireCount: newCount,
    })
    .where(eq(reminderSchedule.id, scheduleId));
}
