import type { Context } from '@deepseek-ai/cordis';
import type { Session, SessionId } from '@deepseek-ai/dsh-session';
import { relative } from 'node:path';
import { optionalHostService } from './native-goal.js';
import { revisionEvidence, sameRevision } from './revision.js';
import { snapshotWorkTree } from './verify.js';
import type { TaskRecord } from './types.js';

export interface TaskChangesView {
  status: 'unchecked' | 'current' | 'changed' | 'unavailable' | 'not-recorded';
  message: string; forge: boolean; worktrees: boolean;
  repositoryRoot?: string; branch?: string; baseCommit?: string; completedCommit?: string; fingerprint?: string;
  files: { path: string; relativePath?: string }[];
  pullRequests: { url: string; title?: string }[];
}
export { forgeChangesAddress } from './task-changes-address.js';

/** Binding reads stay local to the host cache; opening the official view performs its own provider checks. */
async function pullRequests(ctx: Context, task: TaskRecord, signal: AbortSignal): Promise<TaskChangesView['pullRequests']> {
  const session = ctx.agents?.get(task.ownerSession as SessionId)?.session ?? ctx.sessions?.get(task.ownerSession as SessionId);
  const service = optionalHostService(ctx, 'forgeSession') as { changeRequests(session: Session): { url: string; update?: { title?: string } | null }[] } | undefined;
  try {
    if (session && service?.changeRequests) return service.changeRequests(session).filter(row => /^https?:\/\//.test(row.url))
      .map(row => ({ url: row.url, ...(row.update?.title ? { title: row.update.title } : {}) }));
    const controller = ctx.sessionController as unknown as { projections?: (request: { sessionId: string }, signal: AbortSignal) => Promise<{ values: Record<string, unknown> } | null> };
    if (!controller.projections) return [];
    const rows = (await controller.projections({ sessionId: task.ownerSession }, signal))?.values.forgeChangeRequests;
    return Array.isArray(rows) ? rows.filter((row): row is { url: string } => !!row && typeof row === 'object' && row.dismissed === false && typeof row.url === 'string' && /^https?:\/\//.test(row.url))
      .map(row => ({ url: row.url })) : [];
  } catch { signal.throwIfAborted(); return []; }
}

/** Only an explicit version check fingerprints the current work tree; status polling does not rescan it. */
export async function taskChanges(ctx: Context, task: TaskRecord, signal: AbortSignal, inspect = false): Promise<TaskChangesView> {
  const revision = task.result?.revision;
  const repositoryRoot = revision?.repositoryRoot;
  const view: TaskChangesView = { status: revision ? 'unchecked' : 'not-recorded', message: revision
    ? '记录描述任务检查结束时的版本；打开的官方差异视图展示当前项目。' : '此历史任务没有记录完整版本身份，可沿原任务仅复验后补齐。',
    forge: !!optionalHostService(ctx, 'forgePanel'), worktrees: !!optionalHostService(ctx, 'worktrees'),
    ...(repositoryRoot ? { repositoryRoot } : {}), ...(revision?.branch ? { branch: revision.branch } : {}),
    ...(task.startRevision?.head ? { baseCommit: task.startRevision.head } : {}), ...(revision?.head ? { completedCommit: revision.head } : {}),
    ...(revision ? { fingerprint: revision.sha256 } : {}),
    files: (task.result?.changedFiles ?? []).map(path => {
      const local = repositoryRoot ? relative(repositoryRoot, path).replaceAll('\\', '/') : undefined;
      return { path, ...(local && local !== '..' && !local.startsWith('../') && !local.startsWith('/') ? { relativePath: local } : {}) };
    }), pullRequests: await pullRequests(ctx, task, signal) };
  if (inspect && revision) {
    try {
      const current = revisionEvidence(await snapshotWorkTree(task.cwd, signal), task.cwd);
      const matches = sameRevision(revision, current);
      view.status = matches ? 'current' : 'changed';
      view.message = matches ? '当前提交、暂存区与文件摘要和记录一致。' : '检查结束后项目已变化，旧检查不代表当前版本；请沿最新任务复验。';
    } catch {
      signal.throwIfAborted();
      view.status = 'unavailable'; view.message = '当前目录或 Git 状态无法完整核对，请在所属会话检查。';
    }
  }
  return view;
}
