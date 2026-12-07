import { z } from 'zod';
import { idValue, formBoolean } from './common';
import { secretKeyMapFromRecord } from '@/lib/secrets/secret-key';

/** Валидация менеджера секретов. */

export const secretProjectCreateSchema = z.object({
  name: z.string().trim().min(1, 'Введите название').max(200),
  slug: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{0,98}[a-z0-9]$|^[a-z0-9]$/, 'Слаг: латиница в нижнем регистре, цифры, дефис'),
});

/**
 * Правка комнаты — схема написана ПОИМЕННО, а не через
 * `secretProjectCreateSchema.extend(...)`.
 *
 * В Zod v4 `.extend()` умолчаний НЕ снимает: отсутствующий ключ приходит
 * готовым значением. Сегодня у схемы создания умолчаний нет, поэтому поведение
 * прежнее, но одна строка `.default('')` — и правка начала бы затирать поля,
 * которых в запросе не было (как в кредитах, промт КАРМАНА #964). Требования
 * прежние: и название, и слаг в правке обязательны.
 */
export const secretProjectUpdateSchema = z.object({
  id: idValue(),
  name: z.string().trim().min(1, 'Введите название').max(200),
  slug: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{0,98}[a-z0-9]$|^[a-z0-9]$/, 'Слаг: латиница в нижнем регистре, цифры, дефис'),
});

// Имя ключа в стиле env-переменной (переиспользуется в UI-upsert и в push-по-токену).
const secretKeyName = z
  .string()
  .trim()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Ключ: буквы/цифры/_, начинается с буквы или _')
  .max(200);
const secretValue = z.string().min(1, 'Пустое значение').max(65536, 'Слишком большое значение (макс 64 КБ)');

/**
 * Необязательная пометка формы: пустое поле обязано стать `undefined`, а не `''`,
 * иначе в nullable-колонку уезжает пустая строка вместо NULL.
 *
 * Прежняя форма — `.optional().or(z.literal('').transform(...))` — здесь молча
 * не работает: ветка `.or` срабатывает, только если ПЕРВАЯ отвергает пустую
 * строку. У полей с регэкспом (`aliasKey`) так и есть, а у свободного текста
 * первая ветка пустую строку принимает, и до `.or` дело не доходит.
 */
const optionalNote = z
  .string()
  .trim()
  .max(500)
  .optional()
  .transform((v) => (v ? v : undefined));

export const secretItemUpsertSchema = z.object({
  projectId: idValue(),
  key: secretKeyName,
  value: secretValue,
});

export const secretTokenCreateSchema = z.object({
  projectId: idValue(),
  name: z.string().trim().min(1, 'Введите название токена').max(200),
  // read-write токен (проект сможет писать секреты). По умолчанию read-only.
  //
  // Флаг разбирается общим правилом `formBoolean` (`lib/validation/common.ts`):
  // НЕ `z.coerce.boolean()`, под которым обычный `Boolean(v)` любую непустую
  // строку считает истиной — `'false'` и `'0'` дали бы `true`. Здесь это не
  // теория: `canWrite` — это право писать в комнату с чужими секретами, и
  // выбор «нельзя», приехавший строкой, молча превратился бы в «можно».
  // Право доступа не должно зависеть от того, чем нарисовано поле.
  canWrite: formBoolean,
});

// --- Карточки секретов (vault Ф1) -------------------------------------------

// Значение поля карточки: без обрезания длинных ключей/JWT/сертификатов —
// кап 256 КБ только как анти-abuse (требование ADR-0006 «не обрезать»).
const cardFieldValue = z
  .string()
  .min(1, 'Пустое значение')
  .max(262144, 'Слишком большое значение (макс 256 КБ)');

export const secretCardCreateSchema = z.object({
  projectId: idValue(),
  title: z.string().trim().min(1, 'Введите наименование').max(500),
  // Программное обозначение (как в env прода); пусто — личная карточка без env-связки.
  envKey: secretKeyName.optional().or(z.literal('').transform(() => undefined)),
});

/**
 * Правка карточки — схема написана ПОИМЕННО, а не через
 * `secretCardCreateSchema.omit({ projectId }).extend(...)`.
 *
 * Причина та же (Zod v4 не снимает умолчания при наследовании схемы — см.
 * `secretProjectUpdateSchema`). Требования прежние: наименование карточки в
 * правке обязательно, `envKey` — необязателен.
 */
export const secretCardUpdateSchema = z.object({
  id: idValue(),
  title: z.string().trim().min(1, 'Введите наименование').max(500),
  // Программное обозначение (как в env прода); пусто — личная карточка без env-связки.
  envKey: secretKeyName.optional().or(z.literal('').transform(() => undefined)),
});

export const secretCardFieldUpsertSchema = z.object({
  cardId: idValue(),
  name: z.string().trim().min(1, 'Введите имя поля').max(200),
  kind: z.enum(['text', 'secret', 'url']).default('text'),
  value: cardFieldValue,
});

/** Импорт карточек из CSV (vault Ф3). Кап 8 МБ на файл (анти-abuse). */
export const secretCardImportSchema = z.object({
  projectId: idValue(),
  csv: z.string().min(1, 'Пустой файл').max(8 * 1024 * 1024, 'Файл слишком большой (макс 8 МБ)'),
});

/**
 * Выдача доступа к ключу другой комнате (мандат brain 2026-07-26). Значение не
 * копируется: получатель читает ключ источника под именем aliasKey (по умолчанию —
 * то же имя). note — кто инициатор выдачи, уходит в аудит обеих комнат.
 */
export const secretGrantCreateSchema = z
  .object({
    sourceProjectId: idValue(),
    sourceKey: secretKeyName,
    targetProjectId: idValue(),
    aliasKey: secretKeyName.optional().or(z.literal('').transform(() => undefined)),
    note: optionalNote,
  })
  .refine((v) => v.sourceProjectId !== v.targetProjectId, {
    message: 'Комната-источник и комната-получатель совпадают',
    path: ['targetProjectId'],
  });

/**
 * Тело POST /api/secrets/grants — ПРЕДЛОЖЕНИЕ выдачи токеном комнаты-источника
 * (двусторонний grant, мандат brain 2026-09-03). Имена полей — из мандата, в
 * snake_case, как остальной машинный контракт (`target_slug`). `note` обязателен:
 * основание уходит в аудит обеих комнат, безосновательное предложение получателю
 * нечем оценить. Принятие — отдельный запрос без тела (`…/grants/<id>/accept`).
 */
export const secretGrantProposeSchema = z.object({
  key: secretKeyName,
  target_slug: secretProjectCreateSchema.shape.slug,
  alias: secretKeyName.optional().or(z.literal('').transform(() => undefined)),
  note: z.string().trim().min(1, 'Укажите основание выдачи (note)').max(500),
});

/** Тело DELETE /api/secrets/grants — отзыв выдачи токеном любой из сторон. */
export const secretGrantApiRevokeSchema = z.object({
  id: idValue(),
});

/**
 * Тело POST /api/secrets/policies — объявление политики приёма
 * (S2, D-119). Комната-получатель объявляет СВОЙ allowlist своим
 * пишущим токеном: «принимаю source_key от source_slug как alias».
 * note необязателен: политика — согласие получателя, основание
 * хранится в самой политике; авто-приём включается сразу.
 */
export const secretPolicyDeclareSchema = z.object({
  source_slug: secretProjectCreateSchema.shape.slug,
  source_key: secretKeyName,
  alias: secretKeyName.optional().or(z.literal('').transform(() => undefined)),
  note: optionalNote,
});

/** Тело DELETE /api/secrets/policies — отзыв политики приёма токеном получателя. */
export const secretPolicyRevokeSchema = z.object({
  id: idValue(),
});

/**
 * Форма GUI «Политика приёма»: комната-получатель — своя (server action
 * проверит владение), комнаты по id, как у выдачи (secretGrantCreateSchema).
 */
export const secretPolicyCreateSchema = z
  .object({
    targetProjectId: idValue(),
    sourceProjectId: idValue(),
    sourceKey: secretKeyName,
    aliasKey: secretKeyName.optional().or(z.literal('').transform(() => undefined)),
    note: optionalNote,
  })
  .refine((v) => v.sourceProjectId !== v.targetProjectId, {
    message: 'Комната-источник и комната-получатель совпадают',
    path: ['targetProjectId'],
  });

/**
 * Тело POST /api/secrets/provision — self-serve onboarding комнаты (мандат brain
 * 2026-07-12). name опционально: по умолчанию совпадает со slug.
 */
export const secretProvisionSchema = z.object({
  slug: secretProjectCreateSchema.shape.slug,
  name: z.string().trim().min(1).max(200).optional(),
});

/**
 * Выпуск времянки — одноразового bootstrap-кода комнаты (задача владельца
 * 2026-08-10). Срок зажимается в сервисе (`clampTtlMinutes`), поэтому здесь
 * достаточно числа: форма может прислать пустую строку, и падать на этом незачем.
 */
export const secretBootstrapCreateSchema = z.object({
  projectId: idValue(),
  ttlMinutes: z.coerce.number().optional().default(30),
  canWrite: formBoolean,
  note: optionalNote,
});

/**
 * Заведение личности в реестре паспорта (веха 2 ADR-0012). Формы GUI приходят
 * строками, поэтому числа приводятся `coerce`, а флаг — через `formBoolean`.
 *
 * `identityValue` — значение claim'а из `identity_claim` издателя; у GitHub это
 * `repository_id`, то есть цифры. Регэксп нарочно шире цифр: другой издатель
 * может нумеровать иначе, а вот пробел или кавычка внутри — всегда опечатка,
 * которая позже проявится безмолвным `403` на входе проекта.
 */
export const passportIdentityCreateSchema = z.object({
  issuerId: idValue(),
  identityValue: z
    .string()
    .trim()
    .min(1, 'Укажите идентификатор личности')
    .max(200)
    .regex(/^[A-Za-z0-9_.:@/-]+$/, 'Идентификатор: латиница, цифры и . _ : @ / - без пробелов'),
  label: z
    .string()
    .trim()
    .min(1, 'Укажите метку (например, Valstan/MyRepo)')
    .max(200),
  projectId: idValue('Выберите комнату'),
  canWrite: formBoolean,
  note: optionalNote,
});

/**
 * Тело POST /api/secrets/derive — вывод производной (D-191).
 *
 * `source_key` — то имя, под которым источник видит потребитель: алиас выданной
 * ему выдачи (по умолчанию — то же имя, что и у оригинала). Истинный источник
 * (комната и ключ оригинала) сервис дочитывает сам — по выданной выдаче, и в
 * родословной лежит ОРИГИНАЛ, а не то имя, под которым источник увидел
 * потребитель. `source_slug` — та же комната-источник, но явно: если она
 * указана и не совпадает с комнатой выдачи, вывод отклоняется (409).
 *
 * `note` — основание вывода; уходит в аудит обеих комнат (в комнате-источнике
 * это строка реестра домов: «дом: комната X, ключ Y, создано Z»).
 */
export const secretDeriveSchema = z.object({
  source_key: secretKeyName,
  source_slug: secretProjectCreateSchema.shape.slug.optional(),
  target_key: secretKeyName,
  note: z.string().trim().max(500).optional(),
});

/**
 * Тело POST /api/secrets/derivations/restore — снять пометку «источник умер»
 * с производной (мандат brain 08.11: «Отмена: снять пометку, если копия ещё
 * жива и нужна»). Ключ — имя копии В МОЕЙ комнате.
 */
export const secretDeriveRestoreSchema = z.object({
  key: secretKeyName,
});

/**
 * Запрос GET /api/secrets/derivations — без source_key получатель смотрит свои
 * производные (родословная каждой копии), с source_key — «дома» своего ключа:
 * кто и когда завёл копии (реестр домов, #226).
 */
export const secretDerivationsQuerySchema = z.object({
  source_key: secretKeyName.optional(),
});

/**
 * Максимум ключей в одной машинной записи.
 */
const MAX_SECRET_KEYS = 200;

/**
 * Гейт «ключ и значение» записи — та же запись Zod'а, что была раньше:
 * решения и тексты ошибок берутся ИЗ НЕЁ, поэтому ответ 400 не меняется.
 */
const secretRecordGate = z.record(secretKeyName, secretValue);

/**
 * Тело POST /api/secrets — машинная запись секретов по токену (bulk upsert).
 *
 * Словарь ключей — `Map`, а не объект: имя ключа задаёт владелец комнаты, и
 * среди законных env-имён есть имена СВОЙСТВ `Object.prototype`
 * (`constructor`, `toString`, `valueOf`, `__proto__`).
 *
 * `z.record` в Zod v4 копирует ключи в обычный объект ПРИСВАИВАНИЕМ, и
 * `__proto__` уходит в сеттер прототипа: ключ ТЕРЯЛСЯ МОЛЧА — владелец просил
 * два секрета, записался один, а ответ сообщал `written: 1`. Тело разбирается
 * по СОБСТВЕННЫМ свойствам и складывается в `Map`, где имя ключа — данные, а не
 * свойство (канон — `lib/secrets/secret-key.ts`; там же — чтение: выдача уже на
 * `Map`).
 *
 * Проверки прежние, побайтно: тот же гейт Zod'а (те же решения и те же
 * сообщения), те же границы — пустой набор и 200 ключей. Изменилось только то,
 * ЧЕМ тело разбирается, и одно намеренное следствие: тело, где `__proto__` —
 * единственный ключ, теперь записывается (раньше оно отвергалось как «пустой
 * набор», потому что ключ терялся по дороге).
 */
export const secretPushSchema = z.object({
  secrets: z
    // Проверка всегда истинна — поле обязано разбираться САМИМ: иначе Zod
    // считает его необязательным и пропустит тело без `secrets` мимо гейта.
    .custom<unknown>(() => true)
    .superRefine((raw, ctx) => {
      const gate = secretRecordGate.safeParse(raw);
      if (!gate.success) {
        for (const issue of gate.error.issues) {
          ctx.addIssue({ code: 'custom', message: issue.message, path: issue.path });
        }
        return;
      }
      // Счёт — по СОБСТВЕННЫМ свойствам тела: `__proto__` в счёт идёт, а в
      // объекте Zod'а его не было (там он молча пропадал).
      const names = Object.getOwnPropertyNames(raw as object);
      if (names.length < 1) {
        ctx.addIssue({ code: 'custom', message: 'Пустой набор секретов' });
        return;
      }
      if (names.length > MAX_SECRET_KEYS) {
        ctx.addIssue({
          code: 'custom',
          message: `Слишком много ключей за раз (макс ${MAX_SECRET_KEYS})`,
        });
      }
    })
    .transform((raw) => secretKeyMapFromRecord(raw as Record<string, unknown>)),
});

// Алиасы заводим ПО ФАКТУ импорта, а не «по одному на схему»: симметрия здесь
// соблазнительна, но каждый неиспользованный алиас потом всплывает в deadcode.
// Так уже вышло трижды — `SecretPushInput` (удалён 07-10), `SecretCardImportInput`
// и `SecretProvisionInput` (удалены 08-10). Нужен тип у новой схемы — допиши строку.
export type SecretProjectCreateInput = z.infer<typeof secretProjectCreateSchema>;
export type SecretProjectUpdateInput = z.infer<typeof secretProjectUpdateSchema>;
export type SecretItemUpsertInput = z.infer<typeof secretItemUpsertSchema>;
export type SecretTokenCreateInput = z.infer<typeof secretTokenCreateSchema>;
export type SecretCardCreateInput = z.infer<typeof secretCardCreateSchema>;
export type SecretCardUpdateInput = z.infer<typeof secretCardUpdateSchema>;
export type SecretCardFieldUpsertInput = z.infer<typeof secretCardFieldUpsertSchema>;
export type SecretGrantCreateInput = z.infer<typeof secretGrantCreateSchema>;
export type SecretGrantProposeInput = z.infer<typeof secretGrantProposeSchema>;
export type PassportIdentityCreateInput = z.infer<typeof passportIdentityCreateSchema>;
export type SecretBootstrapCreateInput = z.infer<typeof secretBootstrapCreateSchema>;
export type SecretDeriveInput = z.infer<typeof secretDeriveSchema>;
export type SecretDeriveRestoreInput = z.infer<typeof secretDeriveRestoreSchema>;
