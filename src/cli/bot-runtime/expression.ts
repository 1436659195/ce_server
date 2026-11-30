import { z } from 'zod/v4'

/** Short-lived expression, separate from facts about the owner. Updated in the Router's existing turn. */
export const EXPRESSION = z.strictObject({
  emotion: z.enum(['neutral', 'happy', 'relieved', 'curious', 'concerned', 'tired', 'frustrated', 'sad']),
  intensity: z.number().min(0).max(1),
  reason: z.string().trim().min(1).max(200),
})
export type Expression = z.infer<typeof EXPRESSION> & { updatedAt: number }
export function currentExpression(stored: Expression | undefined, now: number): Expression | undefined {
  if (!stored) return
  const intensity = Math.round(stored.intensity * 2 ** (-Math.max(0, now - stored.updatedAt) / 3_600_000) * 100) / 100
  return { emotion: intensity < 0.05 ? 'neutral' : stored.emotion, intensity: intensity < 0.05 ? 0 : intensity, reason: intensity < 0.05 ? '情绪已随时间平复' : stored.reason, updatedAt: stored.updatedAt }
}
