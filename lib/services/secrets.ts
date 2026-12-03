import 'server-only';
import { and, asc, count, desc, eq, gt, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '@/lib/db/client';
import {
  secretsProject,
  secretsItem,
  secretsToken,
  secretsAudit,
  secretsGrant,
  passportIdentity,
} from '@/lib/db/schema';
import { ownership, type SessionUser } from '@/lib/auth/rbac';
import { encryptSecret, decryptSecret, secretAad } from '@/lib/secrets/crypto';
import { generateToken } from '@/lib/secrets/token';
import { actorOwner, actorRoom } from '@/lib/secrets/actor';
import { projectDeletedDetail } from '@/lib/secrets/audit-detail';
import { grantState, type GrantState } from '@/lib/secrets/grant-state';
import { isUniqueViolation } from '@/lib/db/pg-error';
import { matchGrantPolicy } from './secrets/policy';
import {
  clearDerivationsSourceUnavailable,
  markDerivationsOrphaned,
  markDerivationsSourceUnavailable,
} from './secrets/derive';
import type {
  SecretProjectCreateInput,
  SecretProjectUpdateInput,
  SecretItemUpsertInput,
  SecretTokenCreateInput,
  SecretGrantCreateInput,
  SecretGrantProposeInput,
} from '@/lib/validation/secret';

export type SecretProjectListItem = {
  id: number;
  name: string;
  slug: string;
  itemCount: number;
  tokenCount: number;
  createdAt: string;
};

export type SecretItemMeta = { id: number; key: string; updatedAt: string };
export type SecretTokenMeta = {
  id: number;
  name: string;
  tokenPrefix: string;
  canWrite: boolean;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
};
export type SecretAuditEntry = {
  action: string;
  detail: string | null;
  ip: string | null;
  at: string;
  /** Кто (ADR-0012 §6). null — строка старше миграции 0007, актор неизвестен. */
  actor: string | null;
};
export type SecretProjectDetail = {
  project: { id: number; name: string; slug: string };
  items: SecretItemMeta[];
  tokens: SecretTokenMeta[];
  audit: SecretAuditEntry[];
};

import { isoNow, logAudit, ownedProjectId, touchToken } from './secrets/internal';

// --- Зоны (R3). Машинный доступ по токену и карточки вынесены в подкаталог ---
// `resolveApiToken`/`pullByToken`/`pushByToken` — в `./secrets/token`,
// карточки и поля — в `./secrets/cards`, общие `isoNow`/`logAudit`/
// `ownedProjectId` — в `./secrets/internal` (цикла импортов нет: internal ни о
// какой зоне не знает). Реэкспорт ниже: адреса импортов снаружи не меняются.

export { isoNow, logAudit, ownedProjectId };
export {
  pullByToken,
  pushByToken,
  type PullResult,
  type PushResult,
} from './secrets/token';
export {
  listCards,
  createCard,
  updateCard,
  deleteCard,
  upsertCardField,
  deleteCardField,
  revealCardField,
  importCards,
  type SecretCardListItem,
  type SecretCardFieldMeta,
} from './secrets/cards';
export {
  provisionRoom,
  logProvisionAuthDenied,
  type ProvisionResult,
} from './secrets/provision';
export {
  listPolicies,
  listPoliciesByToken,
  listPoliciesForUser,
  declarePolicyByToken,
  revokePolicyByToken,
  createPolicy,
  revokePolicy,
  type SecretPolicyListItem,
  type SecretPolicyDeclareInput,
  type SecretPolicyCreateInput,
  type PolicyApiResult,
  type PolicyOwnerResult,
} from './secrets/policy';

// Гейт `resolveApiToken` нужен зоне выдач (машинный путь), но живёт в зоне
// машинного доступа — реэкспортируем, чтобы не было цикла импортов.
import { resolveApiToken, type ResolvedToken } from './secrets/token';

// --- Проекты (UI владельца) -------------------------------------------------

export async function listProjects(user: SessionUser): Promise<SecretProjectListItem[]> {
  // Счётчики — grouped-подзапросами через LEFT JOIN, НЕ коррелированными
  // подзапросами: drizzle рендерит `${secretsProject.id}` внутри raw-`sql` в
  // select-проекции как безымянный `"id"`, который в подзапросе резолвится в
  // столбец дочерней таблицы (`where project_id = id`) и даёт неверный счёт.
  // Разные алиасы (`item_n`/`token_n`) — чтобы неквалифицированные имена в
  // проекции не конфликтовали (drizzle их тоже не квалифицирует).
  const itemCounts = db
    .select({ projectId: secretsItem.projectId, itemN: count().as('item_n') })
    .from(secretsItem)
    .groupBy(secretsItem.projectId)
    .as('item_counts');
  const tokenCounts = db
    .select({ projectId: secretsToken.projectId, tokenN: count().as('token_n') })
    .from(secretsToken)
    .where(isNull(secretsToken.revokedAt))
    .groupBy(secretsToken.projectId)
    .as('token_counts');

  const rows = await db
    .select({
      id: secretsProject.id,
      name: secretsProject.name,
      slug: secretsProject.slug,
      createdAt: secretsProject.createdAt,
      itemCount: itemCounts.itemN,
      tokenCount: tokenCounts.tokenN,
    })
    .from(secretsProject)
    .leftJoin(itemCounts, eq(itemCounts.projectId, secretsProject.id))
    .leftJoin(tokenCounts, eq(tokenCounts.projectId, secretsProject.id))
    .where(ownership(user, secretsProject.userId))
    .orderBy(desc(secretsProject.id));

  // LEFT JOIN → комнаты без секретов/токенов дают NULL; наружу — 0.
  return rows.map((r) => ({ ...r, itemCount: r.itemCount ?? 0, tokenCount: r.tokenCount ?? 0 }));
}

export async function createProject(user: SessionUser, input: SecretProjectCreateInput): Promise<number> {
  const [created] = await db
    .insert(secretsProject)
    .values({ userId: user.id, name: input.name, slug: input.slug })
    .returning({ id: secretsProject.id });
  return created!.id;
}

export async function updateProject(user: SessionUser, input: SecretProjectUpdateInput): Promise<boolean> {
  const result = await db
    .update(secretsProject)
    .set({ name: input.name, slug: input.slug, updatedAt: isoNow() })
    .where(and(eq(secretsProject.id, input.id), ownership(user, secretsProject.userId)))
    .returning({ id: secretsProject.id });
  return result.length > 0;
}

/**
 * Удаление комнаты. Каскад сносит и её аудит (`secrets_audit.project_id` → cascade),
 * поэтому факт удаления пишется ОТДЕЛЬНОЙ строкой с `project_id = NULL` (как у
 * `provision_denied`) — **до** `DELETE`, в той же транзакции: удалилась комната —
 * есть строка, откатилось — нет ни того, ни другого. В detail — то, что каскад
 * уничтожит и о чём потом спросят (D-078: «комната исчезла, сколько в ней было»):
 * slug, число строк аудита, число токенов. Рекомендация Мозга 12.09.
 *
 * Смерть источника (D-191): перед удалением помечаем осиротевшими ВСЕ копии, чей
 * источник лежал в этой комнате, и — отдельно — копии, сделанные ИЗ ключей этой
 * комнаты (сама комната с её копиями уходит в каскад, а их собственные копии
 * остаются сиротами). Пометку ставит код удаления, в той же операции и в том же
 * аудите, что и сама смерть (G600: триггер БД правит строки молча, а след там и нужен).
 */
export async function deleteProject(user: SessionUser, id: number): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [project] = await tx
      .select({ id: secretsProject.id, slug: secretsProject.slug })
      .from(secretsProject)
      .where(and(eq(secretsProject.id, id), ownership(user, secretsProject.userId)))
      .limit(1);
    if (!project) return false;

    const [[auditN], [tokenN], [itemN]] = await Promise.all([
      tx.select({ n: count() }).from(secretsAudit).where(eq(secretsAudit.projectId, id)),
      tx.select({ n: count() }).from(secretsToken).where(eq(secretsToken.projectId, id)),
      tx.select({ n: count() }).from(secretsItem).where(eq(secretsItem.projectId, id)),
    ]);

    // Ключи комнаты: по каждому ищем копии, которые осиротеют вместе с ним.
    const keys = await tx
      .select({ key: secretsItem.key })
      .from(secretsItem)
      .where(eq(secretsItem.projectId, id));
    for (const k of keys) {
      await markDerivationsOrphaned(
        tx as unknown as typeof db,
        project.id,
        k.key,
        actorOwner(user.id),
      );
    }

    await tx.insert(secretsAudit).values({
      projectId: null,
      tokenId: null,
      action: 'project_deleted',
      detail: projectDeletedDetail(project.slug, {
        audit: auditN?.n ?? 0,
        tokens: tokenN?.n ?? 0,
        items: itemN?.n ?? 0,
      }),
      ip: null,
      actor: actorOwner(user.id),
    });

    const result = await tx
      .delete(secretsProject)
      .where(eq(secretsProject.id, project.id))
      .returning({ id: secretsProject.id });
    return result.length > 0;
  });
}

export async function getProjectDetail(
  user: SessionUser,
  projectId: number,
): Promise<SecretProjectDetail | null> {
  const [project] = await db
    .select({ id: secretsProject.id, name: secretsProject.name, slug: secretsProject.slug })
    .from(secretsProject)
    .where(and(eq(secretsProject.id, projectId), ownership(user, secretsProject.userId)))
    .limit(1);
  if (!project) return null;

  const items = await db
    .select({ id: secretsItem.id, key: secretsItem.key, updatedAt: secretsItem.updatedAt })
    .from(secretsItem)
    .where(eq(secretsItem.projectId, projectId))
    .orderBy(secretsItem.key);

  const tokens = await db
    .select({
      id: secretsToken.id,
      name: secretsToken.name,
      tokenPrefix: secretsToken.tokenPrefix,
      canWrite: secretsToken.canWrite,
      lastUsedAt: secretsToken.lastUsedAt,
      revokedAt: secretsToken.revokedAt,
      createdAt: secretsToken.createdAt,
    })
    .from(secretsToken)
    .where(eq(secretsToken.projectId, projectId))
    .orderBy(desc(secretsToken.id));

  const audit = await db
    .select({
      action: secretsAudit.action,
      detail: secretsAudit.detail,
      ip: secretsAudit.ip,
      at: secretsAudit.at,
      actor: secretsAudit.actor,
    })
    .from(secretsAudit)
    .where(eq(secretsAudit.projectId, projectId))
    .orderBy(desc(secretsAudit.id))
    .limit(20);

  return { project, items, tokens, audit };
}

// --- Инвентарь токенов (S1: «видно, что живо, что протухло») ----------------

export type SecretTokenInventoryEntry = {
  id: number;
  projectId: number;
  projectSlug: string;
  projectName: string;
  name: string;
  tokenPrefix: string;
  canWrite: boolean;
  /** Паспортная личность, которой выдан токен (ADR-0012); null — статический токен владельца. */
  identityLabel: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
};

/**
 * Инвентарь токенов по всем комнатам хранилища. Только админский вид: страница
 * `/secrets/tokens` стоит за `requireSecretsUser` (суперпользователь + 2FA),
 * поэтому фильтр по владельцу комнаты здесь не нужен — комнаты заводит владелец.
 * Без него же: фильтр `ownership()` показал бы владельцу только «свои» комнаты
 * и скрыл чужие токены, а инвентарь обязан видеть весь vault.
 *
 * Порядок: свежее использование сверху, ни-разу-не-использованные внизу
 * («потерянные» видны последними), отозванные — по времени отзыва.
 */
export async function listTokenInventory(): Promise<SecretTokenInventoryEntry[]> {
  return db
    .select({
      id: secretsToken.id,
      projectId: secretsProject.id,
      projectSlug: secretsProject.slug,
      projectName: secretsProject.name,
      name: secretsToken.name,
      tokenPrefix: secretsToken.tokenPrefix,
      canWrite: secretsToken.canWrite,
      identityLabel: passportIdentity.label,
      lastUsedAt: secretsToken.lastUsedAt,
      revokedAt: secretsToken.revokedAt,
      expiresAt: secretsToken.expiresAt,
      createdAt: secretsToken.createdAt,
    })
    .from(secretsToken)
    .innerJoin(secretsProject, eq(secretsProject.id, secretsToken.projectId))
    .leftJoin(passportIdentity, eq(passportIdentity.id, secretsToken.identityId))
    .orderBy(
      sql`secrets_token.last_used_at DESC NULLS LAST`,
      sql`secrets_token.revoked_at ASC NULLS FIRST`,
      asc(secretsToken.id),
    );
}

// --- Секреты ----------------------------------------------------------------

/** Создаёт/обновляет секрет (по уникальному (project_id, key)). Шифрует значение. */
export async function upsertItem(user: SessionUser, input: SecretItemUpsertInput): Promise<boolean> {
  if ((await ownedProjectId(user, input.projectId)) === null) return false;
  const enc = encryptSecret(input.value, secretAad(input.projectId, input.key));
  await db
    .insert(secretsItem)
    .values({
      projectId: input.projectId,
      key: input.key,
      ciphertext: enc.ciphertext,
      iv: enc.iv,
      authTag: enc.authTag,
    })
    .onConflictDoUpdate({
      target: [secretsItem.projectId, secretsItem.key],
      set: { ciphertext: enc.ciphertext, iv: enc.iv, authTag: enc.authTag, updatedAt: isoNow() },
    });
  return true;
}

/**
 * Удаление секрета. Смерть источника (D-191): копии этого ключа помечаются
 * осиротевшими — в той же транзакции и в том же аудите, что и сама смерть (G600).
 * Сами копии при этом НЕ удаляются: каскад по умолчанию «пометить», а не «убить»
 * (мандат brain 08.11) — копия к тому моменту может быть рабочим секретом прода.
 */
export async function deleteItem(user: SessionUser, itemId: number): Promise<boolean> {
  // Удаляем только если родительский проект принадлежит пользователю.
  const [item] = await db
    .select({ id: secretsItem.id, projectId: secretsItem.projectId, key: secretsItem.key })
    .from(secretsItem)
    .where(eq(secretsItem.id, itemId))
    .limit(1);
  if (!item || (await ownedProjectId(user, item.projectId)) === null) return false;
  await db.transaction(async (tx) => {
    await markDerivationsOrphaned(
      tx as unknown as typeof db,
      item.projectId,
      item.key,
      actorOwner(user.id),
    );
    await tx.delete(secretsItem).where(eq(secretsItem.id, itemId));
    // Удаление секрета — операция того же веса, что раскрытие, и до 02.11 оно не
    // оставляло в аудите ни строки: «кто удалил» было недоказуемо (инцидент 12.10 —
    // HOTLINE_RELAY_SECRET исчез из комнаты молча, выручил только env-фолбэк).
    await tx.insert(secretsAudit).values({
      projectId: item.projectId,
      tokenId: null,
      action: 'item_deleted',
      detail: `key=${item.key}`,
      ip: null,
      actor: actorOwner(user.id),
    });
  });
  return true;
}

/** Расшифровывает одно значение (для показа владельцу по клику). null — нет доступа. */
export async function revealItem(user: SessionUser, itemId: number): Promise<string | null> {
  const [item] = await db
    .select({
      projectId: secretsItem.projectId,
      key: secretsItem.key,
      ciphertext: secretsItem.ciphertext,
      iv: secretsItem.iv,
      authTag: secretsItem.authTag,
    })
    .from(secretsItem)
    .where(eq(secretsItem.id, itemId))
    .limit(1);
  if (!item || (await ownedProjectId(user, item.projectId)) === null) return null;
  const value = decryptSecret(item, secretAad(item.projectId, item.key));
  // Раскрытие секрета владельцем — операция того же веса, что машинный pull,
  // и до ADR-0012 §6 она не оставляла в аудите ни строки.
  await logAudit(item.projectId, null, 'reveal', `key=${item.key}`, null, actorOwner(user.id));
  return value;
}


// --- Токены доступа ---------------------------------------------------------

/**
 * Создаёт токен; возвращает сам токен ОДИН раз (в БД только хэш). null — нет доступа.
 *
 * Новый живой токен означает, что комната снова доступна, — снимается пометка
 * «источник недоступен» на копиях её секретов (D-191). Смертью источника это не
 * является: `orphaned` не трогаем.
 */
export async function createToken(
  user: SessionUser,
  input: SecretTokenCreateInput,
): Promise<string | null> {
  if ((await ownedProjectId(user, input.projectId)) === null) return null;
  const t = generateToken();
  await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(secretsToken)
      .values({
        projectId: input.projectId,
        name: input.name,
        tokenPrefix: t.prefix,
        tokenHash: t.hash,
        canWrite: input.canWrite,
      })
      .returning({ id: secretsToken.id });
    // Выпуск токена владельцем — вторая GUI-операция из долга ADR-0012 §6.
    await tx.insert(secretsAudit).values({
      projectId: input.projectId,
      tokenId: created?.id ?? null,
      action: 'token_created',
      detail: `${input.canWrite ? 'rw' : 'ro'}-токен «${input.name}» (${t.prefix})`,
      ip: null,
      actor: actorOwner(user.id),
    });
    await clearDerivationsSourceUnavailable(
      tx as unknown as typeof db,
      input.projectId,
      actorOwner(user.id),
    );
  });
  return t.token;
}

/**
 * Отзыв токена. Отзыв — НЕ смерть источника (мандат brain 12.11): комнату можно
 * перевыпустить, поэтому копии её секретов получают пометку «источник недоступен»
 * (без `orphaned`) и подъём в аудите.
 *
 * Пометка ставится, когда комната осталась БЕЗ живых токенов: отзыв одного токена
 * при живых соседях ничего не меняет — источник по-прежнему доступен.
 */
export async function revokeToken(user: SessionUser, tokenId: number): Promise<boolean> {
  const [tok] = await db
    .select({ id: secretsToken.id, projectId: secretsToken.projectId })
    .from(secretsToken)
    .where(eq(secretsToken.id, tokenId))
    .limit(1);
  if (!tok || (await ownedProjectId(user, tok.projectId)) === null) return false;
  await db.transaction(async (tx) => {
    await tx.update(secretsToken).set({ revokedAt: isoNow() }).where(eq(secretsToken.id, tokenId));
    await tx.insert(secretsAudit).values({
      projectId: tok.projectId,
      tokenId,
      action: 'token_revoked',
      detail: null,
      ip: null,
      actor: actorOwner(user.id),
    });
    const live = await tx
      .select({ n: count() })
      .from(secretsToken)
      .where(
        and(
          eq(secretsToken.projectId, tok.projectId),
          isNull(secretsToken.revokedAt),
          or(isNull(secretsToken.expiresAt), gt(secretsToken.expiresAt, isoNow())),
        ),
      );
    if ((live[0]?.n ?? 0) === 0) {
      await markDerivationsSourceUnavailable(
        tx as unknown as typeof db,
        tok.projectId,
        actorOwner(user.id),
      );
    }
  });
  return true;
}

// --- Выдача доступа между комнатами (grant, мандат brain 2026-07-26) ---------

export type SecretGrantIssued = {
  id: number;
  sourceKey: string;
  targetProjectId: number;
  targetSlug: string;
  aliasKey: string;
  note: string | null;
  /** Есть ли в комнате-источнике ключ с таким именем (grant можно выдать заранее). */
  sourceExists: boolean;
  createdAt: string;
  /** Согласие получателя. null — предложение, значения не даёт (двусторонний grant). */
  acceptedAt: string | null;
  revokedAt: string | null;
  state: GrantState;
};
export type SecretGrantReceived = {
  id: number;
  aliasKey: string;
  sourceProjectId: number;
  sourceSlug: string;
  sourceKey: string;
  note: string | null;
  /** Заслонён ли grant собственным ключом комнаты (свой всегда выигрывает). */
  shadowed: boolean;
  createdAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
  state: GrantState;
};
export type SecretGrants = { issued: SecretGrantIssued[]; received: SecretGrantReceived[] };

/** Что комната выдала другим (общее для GUI владельца и API по токену). */
async function issuedGrantsOf(projectId: number): Promise<SecretGrantIssued[]> {
  const targetProject = alias(secretsProject, 'target_project');
  const rows = await db
    .select({
      id: secretsGrant.id,
      sourceKey: secretsGrant.sourceKey,
      targetProjectId: secretsGrant.targetProjectId,
      targetSlug: targetProject.slug,
      aliasKey: secretsGrant.aliasKey,
      note: secretsGrant.note,
      sourceItemId: secretsItem.id,
      createdAt: secretsGrant.createdAt,
      acceptedAt: secretsGrant.acceptedAt,
      revokedAt: secretsGrant.revokedAt,
    })
    .from(secretsGrant)
    .innerJoin(targetProject, eq(targetProject.id, secretsGrant.targetProjectId))
    .leftJoin(
      secretsItem,
      and(eq(secretsItem.projectId, secretsGrant.sourceProjectId), eq(secretsItem.key, secretsGrant.sourceKey)),
    )
    .where(eq(secretsGrant.sourceProjectId, projectId))
    .orderBy(desc(secretsGrant.id));
  return rows.map(({ sourceItemId, ...r }) => ({
    ...r,
    sourceExists: sourceItemId !== null,
    state: grantState(r),
  }));
}

/**
 * Что комната получает от других (общее для GUI владельца и API по токену).
 * Предложения (`pending`) сюда входят — получатель обязан их видеть, чтобы
 * принять или отказать; в `GET /api/secrets` они при этом не попадают.
 */
async function receivedGrantsOf(projectId: number): Promise<SecretGrantReceived[]> {
  const sourceProject = alias(secretsProject, 'source_project');
  const rows = await db
    .select({
      id: secretsGrant.id,
      aliasKey: secretsGrant.aliasKey,
      sourceProjectId: secretsGrant.sourceProjectId,
      sourceSlug: sourceProject.slug,
      sourceKey: secretsGrant.sourceKey,
      note: secretsGrant.note,
      createdAt: secretsGrant.createdAt,
      acceptedAt: secretsGrant.acceptedAt,
      revokedAt: secretsGrant.revokedAt,
    })
    .from(secretsGrant)
    .innerJoin(sourceProject, eq(sourceProject.id, secretsGrant.sourceProjectId))
    .where(eq(secretsGrant.targetProjectId, projectId))
    .orderBy(desc(secretsGrant.id));

  // Собственные ключи комнаты — чтобы показать заслонённые выдачи (свой выигрывает).
  const ownKeys = new Set(
    (
      await db.select({ key: secretsItem.key }).from(secretsItem).where(eq(secretsItem.projectId, projectId))
    ).map((r) => r.key),
  );
  return rows.map((r) => ({ ...r, shadowed: ownKeys.has(r.aliasKey), state: grantState(r) }));
}

/** Выдачи комнаты: кому она дала доступ и что получает сама. null — нет доступа. */
export async function listGrants(user: SessionUser, projectId: number): Promise<SecretGrants | null> {
  if ((await ownedProjectId(user, projectId)) === null) return null;
  return { issued: await issuedGrantsOf(projectId), received: await receivedGrantsOf(projectId) };
}

export type GrantCreateResult = { ok: true; id: number } | { ok: false; error: string };

/**
 * Выдаёт комнате-получателю доступ к одному ключу комнаты-источника. Значение НЕ
 * копируется и не расшифровывается здесь — получатель читает исходную запись своим
 * токеном под именем aliasKey. Полномочие — у владельца комнаты-ИСТОЧНИКА.
 * Обе операции (выдача у источника, получение у адресата) пишутся в аудит.
 */
export async function createGrant(
  user: SessionUser,
  input: SecretGrantCreateInput,
): Promise<GrantCreateResult> {
  const [source] = await db
    .select({ id: secretsProject.id, slug: secretsProject.slug })
    .from(secretsProject)
    .where(and(eq(secretsProject.id, input.sourceProjectId), ownership(user, secretsProject.userId)))
    .limit(1);
  if (!source) return { ok: false, error: 'Комната-источник не найдена' };

  const [target] = await db
    .select({ id: secretsProject.id, slug: secretsProject.slug })
    .from(secretsProject)
    .where(eq(secretsProject.id, input.targetProjectId))
    .limit(1);
  if (!target) return { ok: false, error: 'Комната-получатель не найдена' };

  // Владелец — полномочие над обеими комнатами: его выдача принята сразу.
  return insertGrant({
    source,
    target,
    sourceKey: input.sourceKey,
    aliasKey: input.aliasKey ?? input.sourceKey,
    basis: input.note ?? null,
    actor: actorOwner(user.id),
    ip: null,
    accepted: true,
  });
}

type GrantParty = { id: number; slug: string };
type GrantInsert = {
  source: GrantParty;
  target: GrantParty;
  sourceKey: string;
  aliasKey: string;
  /** Основание выдачи (номер решения / инициатор) — уходит в аудит обеих комнат. */
  basis: string | null;
  actor: string;
  ip: string | null;
  /** true — выдача действует сразу (владелец); false — предложение, ждёт accept получателя. */
  accepted: boolean;
};

/**
 * Ядро выдачи — общее для GUI владельца (принята сразу) и машинного предложения
 * токеном комнаты-источника (ждёт согласия получателя, D-061). Полномочие
 * проверено вызывающим: сюда приходит уже разрешённая пара комнат.
 * Значение НЕ копируется и не расшифровывается: получатель читает исходную запись
 * своим токеном под именем aliasKey. Обе стороны получают строку аудита.
 */
async function insertGrant(g: GrantInsert): Promise<GrantCreateResult> {
  const { source, target, sourceKey, aliasKey } = g;

  // Собственный ключ получателя всегда выигрывает — не даём завести заведомо
  // мёртвую выдачу (иначе «выдал, а значение не приходит» без объяснения).
  // Для предложения проверка повторяется в момент принятия: между ними получатель
  // мог завести свой ключ.
  const ownKey = await ownKeyBlocksAlias(target, aliasKey);
  if (ownKey) return ownKey;

  // Имя у получателя занимает только принятая действующая выдача (индекс 0014).
  // Предложение имя не резервирует, поэтому дубль здесь ищем среди принятых.
  const [dup] = await db
    .select({ id: secretsGrant.id })
    .from(secretsGrant)
    .where(
      and(
        eq(secretsGrant.targetProjectId, target.id),
        eq(secretsGrant.aliasKey, aliasKey),
        isNull(secretsGrant.revokedAt),
        isNotNull(secretsGrant.acceptedAt),
      ),
    )
    .limit(1);
  if (dup) {
    return { ok: false, error: `Комнате «${target.slug}» уже выдан доступ под именем ${aliasKey}` };
  }

  let id: number;
  try {
    const [created] = await db
      .insert(secretsGrant)
      .values({
        sourceProjectId: source.id,
        sourceKey,
        targetProjectId: target.id,
        aliasKey,
        note: g.basis,
        acceptedAt: g.accepted ? isoNow() : null,
      })
      .returning({ id: secretsGrant.id });
    id = created!.id;
  } catch (e) {
    // Гонка двух принятых выдач на одно имя — индекс частичный, onConflict
    // неприменим (42P10), ловим нарушение уникальности.
    if (isUniqueViolation(e)) {
      return { ok: false, error: `Комнате «${target.slug}» уже выдан доступ под именем ${aliasKey}` };
    }
    throw e;
  }

  const basis = g.basis ? `; основание: ${g.basis}` : '';
  if (g.accepted) {
    await logAudit(
      source.id,
      null,
      'grant_out',
      `выдан доступ к ${sourceKey} → комната «${target.slug}» как ${aliasKey}${basis}`,
      g.ip,
      g.actor,
    );
    await logAudit(
      target.id,
      null,
      'grant_in',
      `получен доступ к ${aliasKey} ← комната «${source.slug}» (ключ ${sourceKey})${basis}`,
      g.ip,
      g.actor,
    );
  } else {
    await logAudit(
      source.id,
      null,
      'grant_proposed',
      `предложен доступ к ${sourceKey} → комната «${target.slug}» как ${aliasKey}, ждёт принятия${basis}`,
      g.ip,
      g.actor,
    );
    await logAudit(
      target.id,
      null,
      'grant_proposed',
      `комната «${source.slug}» предлагает доступ к ${aliasKey} (ключ ${sourceKey}), ждёт принятия${basis}`,
      g.ip,
      g.actor,
    );
  }
  return { ok: true, id };
}

/** Свой ключ получателя с этим именем — выдача была бы мёртвой; текст ошибки общий. */
async function ownKeyBlocksAlias(target: GrantParty, aliasKey: string): Promise<GrantCreateResult | null> {
  const [ownItem] = await db
    .select({ id: secretsItem.id })
    .from(secretsItem)
    .where(and(eq(secretsItem.projectId, target.id), eq(secretsItem.key, aliasKey)))
    .limit(1);
  if (!ownItem) return null;
  return {
    ok: false,
    error: `У комнаты «${target.slug}» есть собственный ключ ${aliasKey} — он выигрывает у выданного доступа. Выберите другое имя или удалите свой ключ.`,
  };
}

type GrantRow = {
  id: number;
  sourceProjectId: number;
  sourceKey: string;
  targetProjectId: number;
  aliasKey: string;
  acceptedAt: string | null;
  revokedAt: string | null;
};

async function grantRow(grantId: number): Promise<GrantRow | null> {
  const [row] = await db
    .select({
      id: secretsGrant.id,
      sourceProjectId: secretsGrant.sourceProjectId,
      sourceKey: secretsGrant.sourceKey,
      targetProjectId: secretsGrant.targetProjectId,
      aliasKey: secretsGrant.aliasKey,
      acceptedAt: secretsGrant.acceptedAt,
      revokedAt: secretsGrant.revokedAt,
    })
    .from(secretsGrant)
    .where(eq(secretsGrant.id, grantId))
    .limit(1);
  return row ?? null;
}

/**
 * Ядро отзыва: гасит выдачу и пишет аудит обеим комнатам. Полномочие проверено
 * вызывающим. Отзыв предложения — тоже отзыв (со стороны получателя это отказ):
 * в аудите видно, что гасили именно предложение.
 */
async function revokeGrantRow(row: GrantRow, actor: string, ip: string | null): Promise<void> {
  const [source] = await db
    .select({ slug: secretsProject.slug })
    .from(secretsProject)
    .where(eq(secretsProject.id, row.sourceProjectId))
    .limit(1);
  const [target] = await db
    .select({ slug: secretsProject.slug })
    .from(secretsProject)
    .where(eq(secretsProject.id, row.targetProjectId))
    .limit(1);

  const what = row.acceptedAt ? 'отозван доступ' : 'отозвано предложение доступа';
  await db.update(secretsGrant).set({ revokedAt: isoNow() }).where(eq(secretsGrant.id, row.id));
  await logAudit(
    row.sourceProjectId,
    null,
    'grant_revoked',
    `${what} к ${row.sourceKey} у комнаты «${target?.slug ?? row.targetProjectId}»`,
    ip,
    actor,
  );
  await logAudit(
    row.targetProjectId,
    null,
    'grant_revoked',
    `${what} к ${row.aliasKey} (комната «${source?.slug ?? row.sourceProjectId}»)`,
    ip,
    actor,
  );
}

/** Отзывает выдачу. Полномочие — у владельца комнаты-источника. */
export async function revokeGrant(user: SessionUser, grantId: number): Promise<boolean> {
  const row = await grantRow(grantId);
  if (!row || row.revokedAt) return false;
  if ((await ownedProjectId(user, row.sourceProjectId)) === null) return false;
  await revokeGrantRow(row, actorOwner(user.id), null);
  return true;
}

// --- Grant машинным путём: токен комнаты-источника (D-061, второй ход) --------

export type GrantApiError = { ok: false; status: 401 | 403 | 404 | 409; error: string };

type GrantRoom = {
  token: ResolvedToken;
  // (ResolvedToken — тип из `./secrets/token`, см. экспорт ниже.)
  room: GrantParty;
  /** Принципал аудита — комната; что предъявили — в detail. */
  actor: string;
  presented: string;
};

/**
 * Разбирает токен для операций с выдачами. Право выдавать свои ключи — у токена
 * с правом ЗАПИСИ: read-only токен раздавать секреты комнаты не может, иначе
 * «токен только на чтение» перестал бы что-либо ограничивать. Отказы — в аудит.
 */
async function resolveGrantRoom(rawToken: string, ip: string | null): Promise<GrantRoom | GrantApiError> {
  const resolved = await resolveApiToken(rawToken);
  if (!resolved.ok) {
    await logAudit(resolved.projectId, resolved.tokenId, 'grant_denied', resolved.reason, ip);
    return { ok: false, status: 401, error: 'Недействительный токен' };
  }
  const tok = resolved.token;
  if (!tok.canWrite) {
    await logAudit(tok.projectId, tok.id, 'grant_denied', 'токен только для чтения', ip, resolved.actor);
    return { ok: false, status: 403, error: 'Выдавать доступ может только токен с правом записи' };
  }
  const [room] = await db
    .select({ id: secretsProject.id, slug: secretsProject.slug })
    .from(secretsProject)
    .where(eq(secretsProject.id, tok.projectId))
    .limit(1);
  if (!room) return { ok: false, status: 401, error: 'Недействительный токен' };

  const presented = tok.identityLabel ? `паспорт ${tok.identityLabel}` : `токен ${tok.tokenPrefix}`;
  return { token: tok, room, actor: actorRoom(room.slug), presented };
}

// Машинная выдача — ДВУСТОРОННЯЯ, и это граница, а не форма (D-061, «Границы v1»
// в `docs/passport-server.md`). Одностороннюю выдачу токеном источника открыли
// и закрыли 2026-09-03: она писала ИМЯ ключа в чужое пространство имён, значение
// приезжало получателю в общий `pullByToken`, а клиентский рецепт раскладывает
// полученное в переменные окружения CI — токен одной комнаты подставлял
// произвольную переменную в чужую сборку. Ошибка довода «та же граница, что у
// `POST /api/secrets`»: запись в свою комнату остаётся в своей, выдача
// пересекает границу доверия, и цену платит не тот, кто её совершает.
//
// Поэтому: источник ПРЕДЛАГАЕТ (строка с accepted_at = NULL — в выдачу не
// входит, имя не занимает), получатель ПРИНИМАЕТ своим пишущим токеном — принять
// чужое имя в своё окружение есть операция класса записи. Обе стороны машины,
// владелец не нужен, согласие цели есть.

/** Предложение выдачи токеном комнаты-источника: строка `pending`, аудит обеим сторонам.
 * Живая политика приёма по тройке принимает сразу — `autoAccepted` (S2, D-119). */
export async function proposeGrantByToken(
  rawToken: string,
  ip: string | null,
  input: SecretGrantProposeInput,
): Promise<{ ok: true; id: number; autoAccepted: boolean } | GrantApiError> {
  const r = await resolveGrantRoom(rawToken, ip);
  if ('ok' in r) return r;

  const [target] = await db
    .select({ id: secretsProject.id, slug: secretsProject.slug })
    .from(secretsProject)
    .where(eq(secretsProject.slug, input.target_slug))
    .limit(1);
  if (!target) return { ok: false, status: 404, error: 'Комната-получатель не найдена' };
  if (target.id === r.room.id) {
    return { ok: false, status: 409, error: 'Комната-источник и комната-получатель совпадают' };
  }

  // S2 (D-119): живая политика приёма получателя — согласие,
  // выраженное один раз. По тройке (получатель, источник, ключ)
  // предложение принимается автоматически; имя приёма фиксирует
  // политика (воля получателя), а не предложение. Номер политики
  // уходит в аудит обеих сторон основанием.
  const policy = await matchGrantPolicy(target.id, r.room.id, input.key);
  const created = await insertGrant({
    source: r.room,
    target,
    sourceKey: input.key,
    aliasKey: policy ? policy.aliasKey : (input.alias ?? input.key),
    basis: policy ? `авто-приём по политике приёма #${policy.id}` : input.note,
    actor: r.actor,
    ip,
    accepted: policy !== null,
  });
  await touchToken(r.token.id);
  if (!created.ok) return { ok: false, status: 409, error: created.error };
  return { ok: true, id: created.id, autoAccepted: policy !== null };
}

/**
 * Принятие предложения токеном комнаты-ПОЛУЧАТЕЛЯ (пишущим). Гейт «ещё не
 * принято и не отозвано» стоит в WHERE самого UPDATE: между чтением и записью
 * источник успевает отозвать предложение. Чужое предложение не видно (404).
 */
export async function acceptGrantByToken(
  rawToken: string,
  ip: string | null,
  grantId: number,
): Promise<{ ok: true; id: number } | GrantApiError> {
  const r = await resolveGrantRoom(rawToken, ip);
  if ('ok' in r) return r;

  const row = await grantRow(grantId);
  if (!row || row.targetProjectId !== r.room.id) {
    return { ok: false, status: 404, error: 'Предложение не найдено' };
  }
  if (row.revokedAt) return { ok: false, status: 409, error: 'Предложение отозвано' };
  if (row.acceptedAt) return { ok: false, status: 409, error: 'Выдача уже принята' };

  // Свой ключ получателя мог появиться после предложения — он выигрывает, и
  // принятая выдача была бы мёртвой. Отказываем внятно, строку не трогаем.
  const ownKey = await ownKeyBlocksAlias(r.room, row.aliasKey);
  if (ownKey && !ownKey.ok) return { ok: false, status: 409, error: ownKey.error };

  // `accepted` не инициализируется заранее: значение читается только после
  // успешной записи, а `catch` либо отвечает 409, либо пробрасывает ошибку.
  // Мёртвый инициализатор `= false` читался как «при сбое записи отвечаем
  // 409» — но при сбое записи пробрасывается ошибка, и 409 означает совсем
  // другое («предложение уже отозвано или принято»). Мёртвое значение ещё и
  // маскировало будущую правку: новый путь в `catch`, который ответил бы 500,
  // молча превратился бы в 409 с чужой формулировкой.
  let accepted: boolean;
  try {
    const updated = await db
      .update(secretsGrant)
      .set({ acceptedAt: isoNow() })
      .where(and(eq(secretsGrant.id, row.id), isNull(secretsGrant.acceptedAt), isNull(secretsGrant.revokedAt)))
      .returning({ id: secretsGrant.id });
    accepted = updated.length === 1;
  } catch (e) {
    // Имя уже занято другой принятой выдачей (частичный индекс 0014).
    if (isUniqueViolation(e)) {
      return { ok: false, status: 409, error: `Комнате уже выдан доступ под именем ${row.aliasKey}` };
    }
    throw e;
  }
  if (!accepted) return { ok: false, status: 409, error: 'Предложение уже отозвано или принято' };

  const [source] = await db
    .select({ slug: secretsProject.slug })
    .from(secretsProject)
    .where(eq(secretsProject.id, row.sourceProjectId))
    .limit(1);
  const sourceSlug = source?.slug ?? String(row.sourceProjectId);
  await logAudit(
    row.targetProjectId,
    null,
    'grant_in',
    `принят доступ к ${row.aliasKey} ← комната «${sourceSlug}» (ключ ${row.sourceKey}); предъявлен ${r.presented}`,
    ip,
    r.actor,
  );
  await logAudit(
    row.sourceProjectId,
    null,
    'grant_out',
    `комната «${r.room.slug}» приняла доступ к ${row.sourceKey} как ${row.aliasKey}`,
    ip,
    r.actor,
  );
  await touchToken(r.token.id);
  return { ok: true, id: row.id };
}

/**
 * Отзыв выдачи токеном ЛЮБОЙ из сторон: источник забирает свой ключ, получатель
 * отказывается от чужого имени в своём окружении. Чужую выдачу не видно (404).
 */
export async function revokeGrantByToken(
  rawToken: string,
  ip: string | null,
  grantId: number,
): Promise<{ ok: true; id: number } | GrantApiError> {
  const r = await resolveGrantRoom(rawToken, ip);
  if ('ok' in r) return r;

  const row = await grantRow(grantId);
  if (!row || (row.sourceProjectId !== r.room.id && row.targetProjectId !== r.room.id)) {
    return { ok: false, status: 404, error: 'Выдача не найдена' };
  }
  if (row.revokedAt) return { ok: false, status: 409, error: 'Выдача уже отозвана' };

  await revokeGrantRow(row, r.actor, ip);
  await touchToken(r.token.id);
  return { ok: true, id: row.id };
}

/**
 * Выдачи комнаты с обеих сторон: что она выдала/предложила и что ей выдали/
 * предложили. `pendingOnly` — только входящие предложения: этим запросом CI
 * получателя узнаёт, что ему предложили, и принимает по своему allowlist имён.
 */
export async function listGrantsByToken(
  rawToken: string,
  ip: string | null,
  pendingOnly = false,
): Promise<
  { ok: true; slug: string; issued: SecretGrantIssued[]; received: SecretGrantReceived[] } | GrantApiError
> {
  const r = await resolveGrantRoom(rawToken, ip);
  if ('ok' in r) return r;
  const received = await receivedGrantsOf(r.room.id);
  if (pendingOnly) {
    return { ok: true, slug: r.room.slug, issued: [], received: received.filter((g) => g.state === 'pending') };
  }
  return { ok: true, slug: r.room.slug, issued: await issuedGrantsOf(r.room.id), received };
}

