import 'server-only';
import { and, desc, eq, exists, sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { db } from '@/lib/db/client';
import { secretsCard, secretsCardField, secretsProject } from '@/lib/db/schema';
import { ownership, type SessionUser } from '@/lib/auth/rbac';
import {
  cardFieldAad,
  cardTitleAad,
  decryptSecret,
  encryptSecret,
} from '@/lib/secrets/crypto';
import { actorOwner } from '@/lib/secrets/actor';
import { parseCsv } from '@/lib/csv-parse';
import { mapCsvToCards } from '@/lib/secrets/csv-import';
import type {
  SecretCardCreateInput,
  SecretCardFieldUpsertInput,
  SecretCardUpdateInput,
} from '@/lib/validation/secret';
import { isoNow, logAudit, ownedProjectId } from './internal';

/**
 * Карточки секретов и их поля — зона 2 `secrets.ts` (вынос 05.10, R3).
 *
 * Отдельная зона потому, что здесь другая единица работы: не «ключ в комнате»,
 * а «карточка с зашифрованным наименованием и произвольными полями». Название
 * шифруется с AAD от id карточки, поэтому создание идёт транзакцией
 * (insert плейсхолдера → update), а значения полей — по AAD (card_id, name):
 * переставить поле между карточками в БД нельзя, расшифровка это увидит.
 *
 * Все точки входа гейтят владельца сами: `ownedProjectId` (комната) и
 * `ownedCardId` (карточка) — суперпользователь исключений не имеет
 * (см. `lib/auth/rbac.ts`).
 */

export type SecretCardFieldMeta = { id: number; name: string; kind: string; position: number };
export type SecretCardListItem = {
  id: number;
  envKey: string | null;
  title: string;
  fields: SecretCardFieldMeta[];
  updatedAt: string;
};

/**
 * Карточки комнаты с расшифрованными наименованиями и метаданными полей
 * (значения полей НЕ возвращаются — расшифровка по клику через revealCardField).
 */
export async function listCards(user: SessionUser, projectId: number): Promise<SecretCardListItem[] | null> {
  if ((await ownedProjectId(user, projectId)) === null) return null;
  const cards = await db
    .select()
    .from(secretsCard)
    .where(eq(secretsCard.projectId, projectId))
    .orderBy(desc(secretsCard.id));
  if (cards.length === 0) return [];

  const fields = await db
    .select({
      id: secretsCardField.id,
      cardId: secretsCardField.cardId,
      name: secretsCardField.name,
      kind: secretsCardField.kind,
      position: secretsCardField.position,
    })
    .from(secretsCardField)
    .innerJoin(secretsCard, eq(secretsCardField.cardId, secretsCard.id))
    .where(eq(secretsCard.projectId, projectId))
    .orderBy(secretsCardField.position, secretsCardField.id);

  return cards.map((c) => ({
    id: c.id,
    envKey: c.envKey,
    title: decryptSecret({ ciphertext: c.titleCt, iv: c.titleIv, authTag: c.titleTag }, cardTitleAad(c.id)),
    fields: fields.filter((f) => f.cardId === c.id).map(({ cardId: _cardId, ...f }) => f),
    updatedAt: c.updatedAt,
  }));
}

/**
 * Создаёт карточку. Наименование шифруется с AAD от id карточки, поэтому
 * insert и шифрование идут в одной транзакции (insert плейсхолдера → update).
 */
export async function createCard(user: SessionUser, input: SecretCardCreateInput): Promise<number | null> {
  if ((await ownedProjectId(user, input.projectId)) === null) return null;
  return db.transaction(async (tx) => {
    const [created] = await tx
      .insert(secretsCard)
      .values({ projectId: input.projectId, envKey: input.envKey ?? null, titleCt: '', titleIv: '', titleTag: '' })
      .returning({ id: secretsCard.id });
    const id = created!.id;
    const enc = encryptSecret(input.title, cardTitleAad(id));
    await tx
      .update(secretsCard)
      .set({ titleCt: enc.ciphertext, titleIv: enc.iv, titleTag: enc.authTag })
      .where(eq(secretsCard.id, id));
    return id;
  });
}

/**
 * Правило владения карточкой — ОДНО место (промт КАРМАНА #1102).
 *
 * «Карточка моя» — это «её комната моя»: карточка принадлежит комнате, а
 * комната — человеку (`secrets_project.user_id = мой id`). Правило было
 * написано в проекте в ДВУХ видах: предварительным SELECT'ом (`ownedCard`) и
 * предикатом `eq(secretsCard.id, id)` в UPDATE и DELETE. Два вида — две копии
 * одного решения: правка одной не трогала вторую.
 *
 * Проверка владения живёт В ПРЕДИКАТЕ запроса, а не предварительным SELECT:
 * иначе между проверкой и записью успевает исчезнуть комната или карточка, и
 * правка уезжает в чужую строку (или удаляет её). Соседние домены
 * (`credits.ts`, `payments.ts`) так и сделаны.
 */
export function myCard(user: SessionUser, cardId: number | PgColumn): SQL {
  return and(
    eq(secretsCard.id, cardId),
    exists(
      db
        .select({ one: sql`1` })
        .from(secretsProject)
        .where(
          and(
            eq(secretsProject.id, secretsCard.projectId),
            ownership(user, secretsProject.userId),
          ),
        ),
    ),
  )!;
}

/**
 * Правило владения полем карточки — ОДНО место (промт КАРМАНА #1102).
 *
 * Поле принадлежит карточке, а карточка — комнате: владение наследуется
 * цепочкой, а не своей копией правила.
 */
export function myCardField(user: SessionUser, fieldId: number | PgColumn): SQL {
  return and(
    eq(secretsCardField.id, fieldId),
    exists(
      db
        .select({ one: sql`1` })
        .from(secretsCard)
        .where(and(eq(secretsCard.id, secretsCardField.cardId), myCard(user, secretsCard.id))),
    ),
  )!;
}

/** Карточка (id + её комната), если комната принадлежит пользователю; иначе null. */
async function ownedCard(
  user: SessionUser,
  cardId: number,
): Promise<{ id: number; projectId: number } | null> {
  const [row] = await db
    .select({ id: secretsCard.id, projectId: secretsCard.projectId })
    .from(secretsCard)
    .innerJoin(secretsProject, eq(secretsCard.projectId, secretsProject.id))
    .where(and(eq(secretsCard.id, cardId), ownership(user, secretsProject.userId)))
    .limit(1);
  return row ?? null;
}

export async function updateCard(user: SessionUser, input: SecretCardUpdateInput): Promise<boolean> {
  const enc = encryptSecret(input.title, cardTitleAad(input.id));
  // Владение — В ПРЕДИКАТЕ, а не предварительным SELECT (см. `myCard`).
  // И число задетых строк смотрится явно: раньше правка возвращала «да» даже
  // тогда, когда UPDATE не задел НИ ОДНОЙ строки (карточку успели удалить), —
  // и человек видел «сохранено» при записи, которой не было.
  const result = await db
    .update(secretsCard)
    .set({
      envKey: input.envKey ?? null,
      titleCt: enc.ciphertext,
      titleIv: enc.iv,
      titleTag: enc.authTag,
      updatedAt: isoNow(),
    })
    .where(myCard(user, input.id))
    .returning({ id: secretsCard.id });
  return result.length > 0;
}

export async function deleteCard(user: SessionUser, cardId: number): Promise<boolean> {
  // Владение — В ПРЕДИКАТЕ, а не предварительным SELECT (см. `myCard`).
  // Раньше удаление возвращало «да» даже тогда, когда DELETE не задел ни
  // одной строки, — и в аудит писалась строка «карточка удалена» про карточку,
  // которую удалил не мы.
  const [card] = await db
    .delete(secretsCard)
    .where(myCard(user, cardId))
    .returning({ id: secretsCard.id, projectId: secretsCard.projectId });
  if (!card) return false;
  // Удаление карточки — та же операция по весу, что удаление секрета: без строки
  // аудита «кто удалил» недоказуемо (см. `deleteItem` в `secrets.ts`).
  await logAudit(card.projectId, null, 'card_deleted', `card=${cardId}`, null, actorOwner(user.id));
  return true;
}

/** Создаёт/обновляет поле карточки (по уникальному (card_id, name)). */
export async function upsertCardField(user: SessionUser, input: SecretCardFieldUpsertInput): Promise<boolean> {
  const enc = encryptSecret(input.value, cardFieldAad(input.cardId, input.name));
  return db.transaction(async (tx) => {
    // Владение карточкой — В ПРЕДИКАТЕ записи: показанная строка карточки
    // доказывает и владение, и живость карточки. Заодно строка карточки
    // заблокирована до конца транзакции, и вставка поля уже не может разойтись
    // с правкой (раньше карточку успевали удалить, и вставка падала ошибкой
    // внешнего ключа вместо внятного «карточка не найдена»).
    const [card] = await tx
      .update(secretsCard)
      .set({ updatedAt: isoNow() })
      .where(myCard(user, input.cardId))
      .returning({ id: secretsCard.id });
    if (!card) return false;

    const [posRow] = await tx
      .select({ maxPos: sql<number>`coalesce(max(position), 0)::int` })
      .from(secretsCardField)
      .where(eq(secretsCardField.cardId, input.cardId));
    const maxPos = posRow?.maxPos ?? 0;
    await tx
      .insert(secretsCardField)
      .values({
        cardId: input.cardId,
        name: input.name,
        kind: input.kind,
        ciphertext: enc.ciphertext,
        iv: enc.iv,
        authTag: enc.authTag,
        position: maxPos + 1,
      })
      .onConflictDoUpdate({
        target: [secretsCardField.cardId, secretsCardField.name],
        set: { kind: input.kind, ciphertext: enc.ciphertext, iv: enc.iv, authTag: enc.authTag, updatedAt: isoNow() },
      });
    return true;
  });
}

export async function deleteCardField(user: SessionUser, fieldId: number): Promise<boolean> {
  // Владение полем — В ПРЕДИКАТЕ, а не предварительным SELECT (см.
  // `myCardField`): раньше удаление возвращало «да» даже тогда, когда DELETE не
  // задел ни одной строки.
  const [field] = await db
    .delete(secretsCardField)
    .where(myCardField(user, fieldId))
    .returning({ id: secretsCardField.id, cardId: secretsCardField.cardId, name: secretsCardField.name });
  if (!field) return false;
  // Комната нужна для строки аудита — «кто удалил» без неё недоказуемо.
  const [card] = await db
    .select({ projectId: secretsCard.projectId })
    .from(secretsCard)
    .where(eq(secretsCard.id, field.cardId))
    .limit(1);
  // Поле карточки удаляется так же молча, если не писать строку аудита (см. `deleteItem`).
  await logAudit(
    card?.projectId ?? null,
    null,
    'card_field_deleted',
    `card=${field.cardId} field=${field.name}`,
    null,
    actorOwner(user.id),
  );
  return true;
}

/** Расшифровывает значение поля карточки (показ владельцу по клику). null — нет доступа. */
export async function revealCardField(user: SessionUser, fieldId: number): Promise<string | null> {
  const [field] = await db
    .select({
      cardId: secretsCardField.cardId,
      name: secretsCardField.name,
      ciphertext: secretsCardField.ciphertext,
      iv: secretsCardField.iv,
      authTag: secretsCardField.authTag,
    })
    .from(secretsCardField)
    .where(eq(secretsCardField.id, fieldId))
    .limit(1);
  if (!field || (await ownedCard(user, field.cardId)) === null) return null;
  const value = decryptSecret(field, cardFieldAad(field.cardId, field.name));
  const [card] = await db
    .select({ projectId: secretsCard.projectId })
    .from(secretsCard)
    .where(eq(secretsCard.id, field.cardId))
    .limit(1);
  await logAudit(
    card?.projectId ?? null,
    null,
    'reveal_card_field',
    `card=${field.cardId} field=${field.name}`,
    null,
    actorOwner(user.id),
  );
  return value;
}

/**
 * Импорт карточек из CSV (vault Ф3). Парсит, мапит колонки (браузерные
 * экспорты), создаёт карточки + поля с шифрованием. Каждая карточка — своя
 * транзакция (одна битая строка не откатывает весь импорт). null — нет доступа.
 */
export async function importCards(
  user: SessionUser,
  projectId: number,
  csvText: string,
): Promise<{ imported: number; skipped: number } | null> {
  if ((await ownedProjectId(user, projectId)) === null) return null;
  const { cards, skipped } = mapCsvToCards(parseCsv(csvText));

  let imported = 0;
  for (const card of cards) {
    await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(secretsCard)
        .values({ projectId, envKey: null, titleCt: '', titleIv: '', titleTag: '' })
        .returning({ id: secretsCard.id });
      const id = created!.id;
      const t = encryptSecret(card.title, cardTitleAad(id));
      await tx
        .update(secretsCard)
        .set({ titleCt: t.ciphertext, titleIv: t.iv, titleTag: t.authTag })
        .where(eq(secretsCard.id, id));
      if (card.fields.length > 0) {
        await tx.insert(secretsCardField).values(
          card.fields.map((f, idx) => {
            const enc = encryptSecret(f.value, cardFieldAad(id, f.name));
            return {
              cardId: id,
              name: f.name,
              kind: f.kind,
              ciphertext: enc.ciphertext,
              iv: enc.iv,
              authTag: enc.authTag,
              position: idx + 1,
            };
          }),
        );
      }
    });
    imported += 1;
  }
  return { imported, skipped };
}