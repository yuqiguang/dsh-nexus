import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { SessionId } from '@deepseek-ai/dsh-session';
import { z } from 'zod';

export const nativeGoalRefSchema = z.object({ id: z.string().min(1), revision: z.number().int().positive(), objective: z.string() });
export type NativeGoalRef = z.infer<typeof nativeGoalRefSchema>;
const viewSchema = nativeGoalRefSchema.extend({ phase: z.enum(['active', 'paused', 'blocked', 'complete']),
  blockedReason: z.object({ code: z.string(), message: z.string() }).optional(), maxGoalRounds: z.number().int().positive(),
  roundsStarted: z.number().int().nonnegative(), activation: z.enum(['armed', 'disarmed']).optional(),
});
export type NativeGoalView = z.infer<typeof viewSchema>;
export interface NativeGoalState { available: boolean; current?: NativeGoalView; problem?: string }

export function optionalHostService(ctx: Context, name: string): unknown {
  return typeof ctx.get === 'function' ? ctx.get(name) : (ctx as unknown as Record<string, unknown>)[name];
}

/** Optional host capability; Nexus neither creates a goal nor changes its lifecycle. */
export function liveNativeGoal(ctx: Context, agent: Agent): NativeGoalState {
  const service = optionalHostService(ctx, 'goals') as { get(agent: Agent): unknown } | undefined;
  if (!service?.get) return { available: false };
  try {
    const current = service.get(agent);
    if (current == null) return { available: true };
    const parsed = viewSchema.safeParse(current);
    return parsed.success ? { available: true, current: parsed.data } : { available: true, problem: '原生目标记录格式不可用。' };
  } catch { return { available: true, problem: '暂时无法读取原生目标，请在所属会话核对。' }; }
}

/** Cold task views use public projections and never resume an Agent. */
export async function readNativeGoal(ctx: Context, owner: string, signal: AbortSignal): Promise<NativeGoalState> {
  signal.throwIfAborted();
  const live = ctx.agents?.get(owner as SessionId);
  if (live && optionalHostService(ctx, 'goals')) return liveNativeGoal(ctx, live);
  const controller = ctx.sessionController as unknown as {
    projections?: (request: { sessionId: string }, signal: AbortSignal) => Promise<{ values: Record<string, unknown> } | null>;
  };
  if (!controller.projections) return { available: false };
  try {
    const projection = await controller.projections({ sessionId: owner }, signal);
    if (!projection || !Object.hasOwn(projection.values, 'goal')) return { available: false };
    const value = projection.values.goal;
    if (value == null) return { available: true };
    const record = value as { goal?: object; roundsStarted?: unknown };
    const parsed = viewSchema.safeParse({ ...record.goal, roundsStarted: record.roundsStarted });
    return parsed.success ? { available: true, current: parsed.data } : { available: true, problem: '原生目标投影格式不可用。' };
  } catch {
    signal.throwIfAborted();
    return { available: !!optionalHostService(ctx, 'goals'), problem: '暂时无法读取原生目标，请在所属会话核对。' };
  }
}

export function goalRef(state: NativeGoalState): NativeGoalRef | undefined {
  const goal = state.current;
  return goal ? { id: goal.id, revision: goal.revision, objective: goal.objective } : undefined;
}

export function goalRelationship(saved: NativeGoalRef | undefined, current: NativeGoalState): 'unlinked' | 'same' | 'revised' | 'replaced' | 'missing' {
  if (!saved) return 'unlinked';
  if (!current.current) return 'missing';
  return saved.id !== current.current.id ? 'replaced' : saved.revision !== current.current.revision ? 'revised' : 'same';
}
