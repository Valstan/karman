import 'server-only';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { documentsDocument, familyPerson, familyRelation } from '@/lib/db/schema';
import type { TreePerson, TreeRelation } from '@/lib/family/kinship';
import { documentCountsFromRows, type DocumentCounts } from '@/lib/family/document-counts';
import { pickPersonFields } from '@/lib/family/person-fields';
import type {
  FamilyPersonCreateInput,
  FamilyPersonInput,
  FamilyPersonPatchInput,
  FamilyRelationInput,
} from '@/lib/validation/family';
import { ownership, type SessionUser } from '@/lib/auth/rbac';
import { isForeignKeyViolation, isUniqueViolation } from '@/lib/db/pg-error';

/**
 * Древо семьи — данные владельца и только его. Каждая мутация проверяет, что
 * все упомянутые id принадлежат `user.id`: связь «чужой человек → мой» иначе
 * позволила бы читать чужие ФИО через слово родства в своём древе.
 *
 * ## Правило владения — каноном проекта
 *
 * «Моя ли это строка» — это предикат `ownership(user, T.userId)` из
 * `lib/auth/rbac.ts` (решение владельца 2026-09-03: без исключений, в том
 * числе для суперпользователя). Здесь оно написано было РУКАМИ — девять раз,
 * и с разными отступами: правило, написанное в девяти местах, разъезжается
 * молча, и правка канона не тронет ни одну из копий. Теперь — один канон
 * (промт КАРМАНА #1478), и гейт `lib/services/family-ownership.test.ts`
 * сторожит и канон, и то, что запись не бывает частичной.
 */

export type FamilyTreeData = {
  people: TreePerson[];
  relations: TreeRelation[];
  /**
   * Сколько документов у каждого «чей документ» — для ссылки с узла.
   *
   * Словарь — `Map`, а не объект: имя «чей документ» задаёт человек, а такое
   * имя на объекте (`__proto__`) уходит в сеттер `Object.prototype` и теряется
   * МОЛЧА. Канон — `lib/family/document-counts.ts` (промт КАРМАНА #1478).
   */
  documentCounts: DocumentCounts;
};

function toPerson(row: typeof familyPerson.$inferSelect): TreePerson {
  // Поля человека — по именам, из `lib/family/person-fields.ts`: раньше этот
  // список был написан здесь руками (девятая копия одного правила).
  const values = pickPersonFields(row);
  return {
    id: row.id,
    ...values,
    // Пол из БД — строка; в дереве он либо 'm'/'f', либо пусто.
    sex: row.sex === 'm' || row.sex === 'f' ? row.sex : '',
    sortOrder: row.sortOrder,
  };
}

export async function getFamilyTree(user: SessionUser): Promise<FamilyTreeData> {
  const [people, relations, counts] = await Promise.all([
    db.select().from(familyPerson).where(ownership(user, familyPerson.userId)).orderBy(familyPerson.sortOrder, familyPerson.id),
    db.select().from(familyRelation).where(ownership(user, familyRelation.userId)).orderBy(familyRelation.id),
    db
      .select({ holder: documentsDocument.holder, n: sql<number>`count(*)::int` })
      .from(documentsDocument)
      .where(ownership(user, documentsDocument.userId))
      .groupBy(documentsDocument.holder),
  ]);
  const documentCounts = documentCountsFromRows(counts);
  return {
    people: people.map(toPerson),
    relations: relations.map((r) => ({ id: r.id, kind: r.kind, fromId: r.fromId, toId: r.toId, note: r.note })),
    documentCounts,
  };
}

/** Все ли id — люди этого владельца. */
async function ownsAll(user: SessionUser, ids: number[]): Promise<boolean> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return true;
  const rows = await db
    .select({ id: familyPerson.id })
    .from(familyPerson)
    .where(and(ownership(user, familyPerson.userId), inArray(familyPerson.id, unique)));
  return rows.length === unique.length;
}

/**
 * Поля человека для записи.
 *
 * Одна функция на оба пути: в СОЗДАНИИ все поля заданы умолчаниями схемы, в
 * ПРАВКЕ — только те, что прислали. `undefined` означает «не передали», и
 * Drizzle такую колонку НЕ трогает (`mapUpdateSet` отбрасывает undefined) —
 * то есть «не передали» и «стёрли» различаются и на записи, а не только на
 * разборе.
 *
 * Список полей — из `lib/family/person-fields.ts`: раньше он был написан здесь
 * руками, и поле, добавленное в схему, в запись не попадало — значение
 * принималось и молча терялось.
 */
function personValues(p: FamilyPersonInput | FamilyPersonPatchInput) {
  return pickPersonFields(p);
}

/**
 * Точка отсчёта одна: новый «я» снимает флаг с прежнего.
 *
 * Владение — каноном (`ownership`), как и в остальном проекте: этот UPDATE
 * снимает флаг со ВСЕХ людей владельца, и «владелец» здесь — тот же, чей
 * id стоит в предикате записи.
 */
async function clearSelf(tx: typeof db, user: SessionUser, exceptId?: number): Promise<void> {
  await tx
    .update(familyPerson)
    .set({ isSelf: false })
    .where(
      exceptId === undefined
        ? ownership(user, familyPerson.userId)
        : and(ownership(user, familyPerson.userId), sql`${familyPerson.id} <> ${exceptId}`),
    );
}

export async function createFamilyPerson(user: SessionUser, input: FamilyPersonCreateInput): Promise<number | null> {
  if (input.link && !(await ownsAll(user, [input.link.anchorId]))) return null;
  try {
    return await db.transaction(async (tx) => {
      if (input.person.isSelf) await clearSelf(tx as unknown as typeof db, user);
      const maxRows = await tx
        .select({ max: sql<number>`coalesce(max(${familyPerson.sortOrder}), 0)::int` })
        .from(familyPerson)
        .where(ownership(user, familyPerson.userId));
      const [row] = await tx
        .insert(familyPerson)
        .values({ userId: user.id, ...personValues(input.person), sortOrder: (maxRows[0]?.max ?? 0) + 1 })
        .returning({ id: familyPerson.id });
      const id = row!.id;
      if (input.link) {
        const { anchorId, as } = input.link;
        const rel =
          as === 'parent'
            ? { kind: 'parent' as const, fromId: id, toId: anchorId }
            : as === 'child'
              ? { kind: 'parent' as const, fromId: anchorId, toId: id }
              : { kind: 'spouse' as const, fromId: anchorId, toId: id };
        await tx.insert(familyRelation).values({ userId: user.id, ...rel, note: '' });
      }
      return id;
    });
  } catch (e) {
    // Якорь привязки исчез между проверкой владения и вставкой связи — отказ
    // внешнего ключа. Это тот же ответ, что дала бы предпроверка («человека
    // нет»), а не 500 на странице: транзакция откатилась целиком, человек не
    // заведён.
    if (!isForeignKeyViolation(e)) throw e;
    return null;
  }
}

/**
 * Правка человека — ПАТЧ: «не передали» ≠ «стёрли».
 *
 * Поля, которых в запросе нет, не пишутся (см. `personValues`), поэтому правка
 * с неполным телом не стирает остальное: имя, даты, занятие, заметки и флаг
 * «это я». Раньше схема правки переиспользовала схему создания с её
 * умолчаниями, отсутствующий ключ приходил готовым (`''` / `false`), а запись
 * шла безусловно — то есть правка с неполным телом затирала человека целиком
 * (промт КАРМАНА #1290).
 *
 * ## Почему запись идёт ПЕРЕД снятием флага «это я»
 *
 * Владение проверяет запись целевой строки — и только она. Пока строка не
 * заделана (она чужая или её успели удалить гонкой), трогать нечего: снять
 * флаг «это я» у того, кого мы не тронули, — значит молча увести точку
 * отсчёта родства (слова «мама», «сын», «брат» считаются от неё).
 *
 * Раньше `clearSelf` снимал флаг ДО записи, и при провале записи действие
 * честно отвечало «человек не найден» — а флаг у владельца к этому моменту
 * уже был снят, и об этом никто не узнавал (промт КАРМАНА #1478).
 */
export async function updateFamilyPerson(
  user: SessionUser,
  id: number,
  p: FamilyPersonPatchInput,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .update(familyPerson)
      .set({ ...personValues(p), updatedAt: new Date().toISOString() })
      .where(and(eq(familyPerson.id, id), ownership(user, familyPerson.userId)))
      .returning({ id: familyPerson.id });
    if (rows.length === 0) return false;
    // Точка отсчёта одна: новый «я» снимает флаг с прежнего. Теперь это
    // делается ПОСЛЕ успешной записи: у чужого или исчезнувшего человека
    // своего флага нет, и снимать нечего.
    if (p.isSelf) await clearSelf(tx as unknown as typeof db, user, id);
    return true;
  });
}

export async function deleteFamilyPerson(user: SessionUser, id: number): Promise<boolean> {
  const rows = await db
    .delete(familyPerson)
    .where(and(eq(familyPerson.id, id), ownership(user, familyPerson.userId)))
    .returning({ id: familyPerson.id });
  return rows.length > 0;
}

export async function addFamilyRelation(user: SessionUser, r: FamilyRelationInput): Promise<'ok' | 'not-found' | 'self' | 'exists'> {
  if (r.fromId === r.toId) return 'self';
  if (!(await ownsAll(user, [r.fromId, r.toId]))) return 'not-found';
  // Пара хранится один раз в любом порядке; «родитель» — направленно.
  const dup = await db
    .select({ id: familyRelation.id })
    .from(familyRelation)
    .where(
      and(
        ownership(user, familyRelation.userId),
        eq(familyRelation.kind, r.kind),
        r.kind === 'spouse'
          ? sql`((${familyRelation.fromId} = ${r.fromId} and ${familyRelation.toId} = ${r.toId}) or (${familyRelation.fromId} = ${r.toId} and ${familyRelation.toId} = ${r.fromId}))`
          : and(eq(familyRelation.fromId, r.fromId), eq(familyRelation.toId, r.toId)),
      ),
    )
    .limit(1);
  if (dup.length > 0) return 'exists';
  try {
    await db.insert(familyRelation).values({ userId: user.id, kind: r.kind, fromId: r.fromId, toId: r.toId, note: r.note });
  } catch (e) {
    // Гонка двух добавлений одной связи: предпроверка успела увидеть «связи нет»,
    // а параллельный запрос вставил её раньше нас. Отказ индекса
    // `family_relation_uniq` — тот же ответ, что дала бы предпроверка: связь уже
    // есть. Без ловли отказ ушёл бы наружу 500-кой.
    if (isUniqueViolation(e)) return 'exists';
    // Человек исчез между проверкой владения и вставкой связи — отказ внешнего
    // ключа. Ответ тот же, что у предпроверки: человека нет.
    if (isForeignKeyViolation(e)) return 'not-found';
    throw e;
  }
  return 'ok';
}

export async function deleteFamilyRelation(user: SessionUser, id: number): Promise<boolean> {
  const rows = await db
    .delete(familyRelation)
    .where(and(eq(familyRelation.id, id), ownership(user, familyRelation.userId)))
    .returning({ id: familyRelation.id });
  return rows.length > 0;
}
