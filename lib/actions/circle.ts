'use server';

import type { ZodType } from 'zod';
import type { SessionUser } from '@/lib/auth/rbac';
import {
  circleIdSchema,
  circleInviteSchema,
  circleMemberSchema,
  circleNameSchema,
  circleRenameSchema,
  circleRespondSchema,
} from '@/lib/validation/circle';
import {
  createCircle,
  deleteCircle,
  inviteToCircle,
  leaveCircle,
  removeFromCircle,
  renameCircle,
  respondToInvite,
  type CircleActionResult,
} from '@/lib/services/circle';
import { currentUserOrNull, revalidateAll, type ActionResult } from './_internal';

/**
 * Действия круга. Все они меняют ВИДИМОСТЬ персональных данных, поэтому каждое
 * проверяет права внутри сервиса, а не здесь: экшен — это транспорт, и проверка
 * в нём означала бы, что вызов сервиса откуда-то ещё проходит без проверки.
 *
 * Транспорт у всех семи действий одинаковый: взять сессию, разобрать тело,
 * отдать его сервису и перечитать страницы. Он живёт здесь один раз, а различие
 * действий — только схема и вызов сервиса.
 */
async function runCircleAction<T>(
  user: SessionUser | null,
  values: unknown,
  schema: ZodType<T>,
  run: (user: SessionUser, data: T) => Promise<CircleActionResult>,
): Promise<ActionResult> {
  if (!user) return { ok: false, error: 'Требуется авторизация' };
  const parsed = schema.safeParse(values);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Некорректные данные' };
  }
  const result = await run(user, parsed.data);
  if (!result.ok) return { ok: false, error: result.error };
  revalidateAll();
  return { ok: true };
}

export async function createCircleAction(values: unknown): Promise<ActionResult> {
  return runCircleAction(await currentUserOrNull(), values, circleNameSchema, (user, data) =>
    createCircle(user, data.name),
  );
}

export async function renameCircleAction(values: unknown): Promise<ActionResult> {
  return runCircleAction(await currentUserOrNull(), values, circleRenameSchema, (user, data) =>
    renameCircle(user, data.circleId, data.name),
  );
}

export async function inviteToCircleAction(values: unknown): Promise<ActionResult> {
  return runCircleAction(await currentUserOrNull(), values, circleInviteSchema, (user, data) =>
    inviteToCircle(user, data.circleId, data.username),
  );
}

export async function respondToInviteAction(values: unknown): Promise<ActionResult> {
  return runCircleAction(await currentUserOrNull(), values, circleRespondSchema, (user, data) =>
    respondToInvite(user, data.circleId, data.accept),
  );
}

export async function leaveCircleAction(values: unknown): Promise<ActionResult> {
  return runCircleAction(await currentUserOrNull(), values, circleIdSchema, (user, data) =>
    leaveCircle(user, data.circleId),
  );
}

export async function removeFromCircleAction(values: unknown): Promise<ActionResult> {
  return runCircleAction(await currentUserOrNull(), values, circleMemberSchema, (user, data) =>
    removeFromCircle(user, data.circleId, data.userId),
  );
}

export async function deleteCircleAction(values: unknown): Promise<ActionResult> {
  return runCircleAction(await currentUserOrNull(), values, circleIdSchema, (user, data) =>
    deleteCircle(user, data.circleId),
  );
}
