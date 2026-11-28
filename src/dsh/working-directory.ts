import type { Context } from '@deepseek-ai/cordis';
import type { Session, SessionId } from '@deepseek-ai/dsh-session';

/** New hosts keep the creation header immutable and project directory changes separately. */
export function sessionDirectory(ctx: Context, session: Session): string | undefined {
  const service = (typeof ctx.get === 'function' ? ctx.get('workingDirectory') : (ctx as unknown as { workingDirectory?: unknown }).workingDirectory) as
    { get(session: Session): string } | undefined;
  return service?.get ? service.get(session) : session.header?.cwd;
}

/** Cold observations use public projections and never activate an Agent or change its directory. */
export async function readSessionDirectory(ctx: Context, owner: string, signal: AbortSignal): Promise<string | undefined> {
  signal.throwIfAborted();
  const live = ctx.agents?.get(owner as SessionId)?.session ?? ctx.sessions?.get(owner as SessionId);
  if (live) return sessionDirectory(ctx, live);
  const controller = ctx.sessionController as unknown as {
    projections?: (request: { sessionId: string }, signal: AbortSignal) => Promise<{ values: Record<string, unknown> } | null>;
  };
  if (controller.projections) {
    const projection = await controller.projections({ sessionId: owner }, signal);
    const value = projection?.values.workingDirectory;
    if (typeof value === 'string' && value) return value;
  }
  return (await ctx.sessionPersistence.stat(owner as SessionId, { signal }))?.header.cwd;
}
