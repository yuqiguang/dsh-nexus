import { AsyncLocalStorage } from 'node:async_hooks';
import type { ToolExecution } from '@deepseek-ai/dsh-tools';
import type { TaskRecord } from './types.js';
import { CODER_RUNTIME_CALL } from './runtime.js';

const actions = new AsyncLocalStorage<{ taskId: string; owner: string; requestId: string; open: boolean }>();
/** Explicit authenticated task-page intent, scoped to the checked task and native pipeline. No approval is stored here. */
export async function withHumanTaskAction<T>(task: TaskRecord, requestId: string, run: () => Promise<T>): Promise<T> {
  const scope = { taskId: task.id, owner: task.ownerSession, requestId, open: true };
  try { return await actions.run(scope, run); } finally { scope.open = false; }
}
export function humanTaskActionRequestId(owner: string, priorTaskId: string | undefined): string | undefined {
  const action = actions.getStore();
  return action?.open && action.owner === owner && action.taskId === priorTaskId ? action.requestId : undefined;
}
export function humanTaskContinuation(exec: ToolExecution, paused: TaskRecord): boolean {
  const action = actions.getStore();
  if (!action?.open || action.taskId !== paused.id || action.owner !== exec.agent?.id) return false;
  const args = exec.arguments as { resume_task_id?: unknown; retry_task_id?: unknown } | undefined;
  return exec.name === 'coder_task' && (args?.resume_task_id === paused.id || args?.retry_task_id === paused.id)
    || exec.name === 'load_workspace_dependencies' && String(exec.callId).endsWith(CODER_RUNTIME_CALL);
}
