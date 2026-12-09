import 'server-only';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { authOidcIdentity, authUser } from '@/lib/db/schema';
import { isUniqueViolation } from '@/lib/db/pg-error';
import { ciEq } from '@/lib/db/case-insensitive';
import type { OidcClaims } from '@/lib/auth/oidc';

/**
 * Разрешение личности ЕСА в пользователя КАРМАНа.
 *
 * Три исхода, и порядок между ними принципиален:
 *
 *  1. **Личность уже привязана** (issuer + sub) — берём её пользователя.
 *     Привязка по `sub`, а не по почте: `sub` у провайдера неизменяемый,
 *     а почта у человека меняется. Связь по почте означала бы, что смена
 *     почты меняет владельца аккаунта.
 *
 *  2. **Совпала ПОДТВЕРЖДЁННАЯ почта существующего пользователя** — привязываем
 *     к нему. Это единственный способ для владельца войти в СВОЙ аккаунт через
 *     ЕСА, не заводя вторую учётку: заранее связать личность неоткуда, пока GUI
 *     привязки нет. Риск класса «захват аккаунта по почте» закрыт не здесь,
 *     а вторым фактором: у пользователя с включённым TOTP вход всё равно
 *     упирается в код из приложения, которого у чужого владельца почты нет.
 *     Поэтому `email_verified` обязателен, и совпадение обязано быть РОВНО
 *     одно — иначе непонятно, к кому привязывать, и мы отказываемся угадывать.
 *
 *  3. **Иначе — отказ.** До 2026-09-03 здесь заводился новый пользователь:
 *     решение владельца 2026-08-25 звучало как «любой ЕСА-аккаунт заводит
 *     пользователя КАРМАНа». Оно отменено вместе с приходом персональных
 *     данных: теперь аккаунт заводит владелец приглашением
 *     (`lib/services/users.ts` → `createAccount`), а ЕСА остаётся способом
 *     ВОЙТИ, а не способом ЗАРЕГИСТРИРОВАТЬСЯ.
 *
 *     Причина смены решения конкретная, а не вкусовая: с ЕСА-регистрацией
 *     список пользователей КАРМАНа определялся списком пользователей чужой
 *     системы. Пока в базе лежали только кредиты владельца, это ничего не
 *     стоило; с паспортами и СНИЛСами родственников — круг людей, у которых
 *     есть учётка рядом с этими данными, обязан быть решением владельца.
 */

export type ResolvedLogin = {
  userId: number;
  username: string;
  /** Как разрешилась личность — уходит в аудит, чтобы отличать заведённых снаружи. */
  outcome: 'existing_identity' | 'linked_by_email';
};

export type ResolveFailure = {
  ok: false;
  reason: 'user_inactive' | 'ambiguous_email' | 'not_invited' | 'unlinked';
};
export type ResolveResult = { ok: true; login: ResolvedLogin } | ResolveFailure;

/**
 * Живая привязка личности — общий шаг для обоих путей входа.
 *
 * null — личности нет (её надо завести). Иначе — готовый результат входа.
 *
 * Шаг вынесен из `resolveOidcLogin`, потому что он нужен в ДВУХ местах: при
 * обычном входе и при гонке двух входов (когда личность завёл параллельный
 * запрос, а наш INSERT отказал по частичному уникальному индексу).
 */
async function boundIdentity(
  issuer: string,
  claims: OidcClaims,
  now: string,
): Promise<{ result: ResolveResult } | null> {
  const [existing] = await db
    .select({
      identityId: authOidcIdentity.id,
      userId: authUser.id,
      username: authUser.username,
      isActive: authUser.isActive,
    })
    .from(authOidcIdentity)
    .innerJoin(authUser, eq(authUser.id, authOidcIdentity.userId))
    .where(
      and(
        eq(authOidcIdentity.issuer, issuer),
        eq(authOidcIdentity.subject, claims.subject),
        // Отозванная связь пускать не вправе — иначе кнопка «Отвязать» была бы
        // украшением. Уникальность теперь ЧАСТИЧНАЯ (только живые строки),
        // поэтому без этого предиката .limit(1) мог бы вернуть отозванную.
        isNull(authOidcIdentity.revokedAt),
      ),
    )
    .limit(1);

  if (!existing) return null;

  // Деактивированный пользователь не пускается, даже если личность привязана:
  // отключение учётки обязано гасить ВСЕ пути входа, иначе оно декоративное.
  if (!existing.isActive) return { result: { ok: false, reason: 'user_inactive' } };
  await db
    .update(authOidcIdentity)
    // `?? undefined` — не затираем последнюю известную почту, когда ЕСА её
    // не отдал: иначе один деградировавший вход стирал бы подпись личности
    // в панели привязки и половину диагностики `esa_userinfo:*`.
    .set({ lastLoginAt: now, email: claims.email ?? undefined })
    .where(eq(authOidcIdentity.id, existing.identityId));
  return {
    result: {
      ok: true,
      login: { userId: existing.userId, username: existing.username, outcome: 'existing_identity' },
    },
  };
}

export async function resolveOidcLogin(
  issuer: string,
  claims: OidcClaims,
  // ISO-строка, а не Date: колонки времени в схеме объявлены с mode:'string'.
  now: string = new Date().toISOString(),
): Promise<ResolveResult> {
  // --- 1. Уже привязанная личность -------------------------------------------
  const bound = await boundIdentity(issuer, claims, now);
  if (bound) return bound.result;

  // --- 2. Подтверждённая почта существующего пользователя ---------------------
  if (claims.emailVerified && claims.email) {
    // Отвязка — зафиксированное «нет», и почтовое совпадение не вправе его
    // отменять. Без этой проверки кнопка «Отвязать» была бы обманом: человек
    // убирает связь, а первый же вход через ЕСА молча заводит её заново, и
    // частичный индекс этому не мешает — в том и смысл частичности.
    const [revoked] = await db
      .select({ id: authOidcIdentity.id })
      .from(authOidcIdentity)
      .where(
        and(eq(authOidcIdentity.issuer, issuer), eq(authOidcIdentity.subject, claims.subject)),
      )
      .limit(1);
    if (revoked) return { ok: false, reason: 'unlinked' };

    const matches = await db
      .select({ id: authUser.id, username: authUser.username })
      .from(authUser)
      .where(
        and(
          ciEq(authUser.email, claims.email),
          // Только ЖИВЫЕ: правило говорит «ровно одна живая учётка на почту».
          // Отбор живых обязан быть В ЗАПРОСЕ, а не после него: лимит режет
          // нефильтрованную выборку, и при трёх и более учётках с одной почтой
          // (две живые, одна отключённая) старая схема резала выборку ДО фильтра
          // — то есть либо угадывала между двумя живыми (вместо отказа), либо
          // отвергала единственную живую. Порядок фильтра и лимита — часть
          // правила, а не деталь реализации.
          eq(authUser.isActive, true),
        ),
      )
      .limit(2);

    if (matches.length > 1) {
      // Двое живых с одной почтой — привязка была бы угадыванием.
      return { ok: false, reason: 'ambiguous_email' };
    }
    const user = matches[0];
    if (user) {
      try {
        await db.insert(authOidcIdentity).values({
          issuer,
          subject: claims.subject,
          userId: user.id,
          email: claims.email,
          origin: 'linked_by_email',
          lastLoginAt: now,
        });
      } catch (e) {
        // Гонка двух входов по одному удостоверению: предпроверка выше успела
        // увидеть «личности нет», а параллельный запрос завёл её раньше нас.
        // Отказ частичного индекса (`issuer, subject` / `issuer, user_id`) — это
        // НЕ «сервер сломался»: личность уже есть, значит вход тот же. Без этой
        // ловли отказ ушёл бы наружу 500-кой — то есть человек не смог бы войти
        // из-за двойного клика по «войти».
        if (!isUniqueViolation(e)) throw e;
        const afterRace = await boundIdentity(issuer, claims, now);
        if (afterRace) return afterRace.result;
        return { ok: false, reason: 'not_invited' };
      }
      return {
        ok: true,
        login: { userId: user.id, username: user.username, outcome: 'linked_by_email' },
      };
    }
  }

  // --- 3. Незнакомая личность — отказ, аккаунт не заводим ---------------------
  // Ничего не пишем в БД: ни пользователя, ни строку личности. Запись «личность
  // приходила, но её развернули» жила бы вечно и без хозяина — а факт попытки
  // и так фиксируется в auth_audit вызывающим роутом (esa_resolve_fail:*).
  return { ok: false, reason: 'not_invited' };
}
