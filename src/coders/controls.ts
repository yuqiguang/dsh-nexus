import { createHash, randomUUID } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Session, SessionId } from '@deepseek-ai/dsh-session';
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand';
import { z } from 'zod';
import type { ChannelWork } from '../channels/work.js';
import { ChannelError } from '../channels/types.js';
import { executeNativeTool } from '../dsh/tools.js';
import type { CoderBrief } from './brief.js';
import { canonical } from './permissions.js';
import { assertNoActiveDependents, taskRecovery } from './recovery.js';
import { isActive, type TaskRecord } from './types.js';
import type { CoderStore } from './store.js';
import { goalRelationship, liveNativeGoal, readNativeGoal, optionalHostService, type NativeGoalState } from './native-goal.js';
import { snapshotWorkTree } from './verify.js';
import { revisionEvidence, sameRevision } from './revision.js';
import { withHumanTaskAction } from './task-action-scope.js';
import { isInside } from './rules.js';

export const TASK_ACTIONS = ['cancel', 'steer', 'resume', 'retry', 'verify', 'worktree', 'request-commit', 'request-revert'] as const;
export type TaskAction = typeof TASK_ACTIONS[number];
export interface TaskActionResult { requestId: string; taskId: string; action: TaskAction; ok: boolean; message: string;
  newTaskId?: string; newSessionId?: string; unconfirmed?: boolean }
const resultSchema = z.object({ requestId: z.string(), taskId: z.string(), action: z.enum(TASK_ACTIONS), ok: z.boolean(), message: z.string(),
  newTaskId: z.string().optional(), newSessionId: z.string().optional(), unconfirmed: z.boolean().optional() });
export const taskActionReceiptSchema = z.object({ requestId: z.string(), taskId: z.string(), ownerSession: z.string(),
  digest: z.string(), action: z.enum(TASK_ACTIONS), at: z.number(), state: z.enum(['running', 'done']), result: resultSchema.optional() });
export type TaskActionReceipt = z.infer<typeof taskActionReceiptSchema>;
export interface TaskBinding { id: string; ownerSession: string; cwd: string; workspace: string; version: string }
export interface TaskControlsView { binding: TaskBinding; requiresVerifyCommands?: boolean; actions: Record<TaskAction, { enabled: boolean; reason?: string }> }
const requestSchema = z.object({ id: z.string().regex(/^ct-[a-f0-9]{8}$/), ownerSession: z.string().min(1).max(200),
  cwd: z.string().min(1).max(4000), workspace: z.string().min(1).max(4000), version: z.string().regex(/^[a-f0-9]{64}$/),
  requestId: z.string().uuid(), action: z.enum(TASK_ACTIONS), message: z.string().trim().max(4000).optional(), interrupt: z.boolean().optional(),
  verifyCommands: z.array(z.string().trim().min(1).max(1000)).min(1).max(10).optional() }).strict();
export type TaskActionRequest = z.infer<typeof requestSchema>;
export type TaskActionInput = TaskBinding & Pick<TaskActionRequest, 'requestId' | 'action' | 'message' | 'interrupt' | 'verifyCommands'>;

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function binding(task: TaskRecord, records: TaskRecord[], workspace: string, brief: CoderBrief | undefined, nativeGoal: NativeGoalState): TaskBinding {
  const version = hash({ id: task.id, owner: task.ownerSession, cwd: task.cwd, workspace, status: task.status, jobId: task.jobId,
    coderSession: task.coderSessionId, brief: task.brief && [task.brief.id, task.brief.revision], currentBrief: brief && [brief.id, brief.revision],
    nativeGoal: task.nativeGoal, currentGoal: nativeGoal.current && [nativeGoal.current.id, nativeGoal.current.revision], goalProblem: nativeGoal.problem,
    following: records.filter(item => (item.replaces ?? item.resumedFrom) === task.id).map(item => item.id).sort(),
    revision: task.result?.revision?.sha256, execution: task.result?.execution, verification: task.result?.verification });
  return { id: task.id, ownerSession: task.ownerSession, cwd: task.cwd, workspace, version };
}

/** UI availability is advisory. Every operation repeats native owner, directory, plan and version checks. */
export function taskControlsView(task: TaskRecord, records: TaskRecord[], workspace: string, brief: CoderBrief | undefined,
  nativeGoal: NativeGoalState, capabilities: { steer: boolean; worktrees: boolean; prompt: boolean }): TaskControlsView {
  const state = taskRecovery(task, records, brief);
  const following = state.followingTasks.length > 0;
  const oldBrief = !!task.brief && (!brief || task.brief.id !== brief.id || task.brief.revision !== brief.revision);
  const oldGoal = !!task.nativeGoal && goalRelationship(task.nativeGoal, nativeGoal) !== 'same';
  const stopped = !isActive(task);
  let downstream: string | undefined;
  try { assertNoActiveDependents(task, records); } catch (error) { downstream = (error as Error).message; }
  const blocked = following ? '已有后续任务，请打开最新任务。' : oldBrief ? '说明单版本已变化，请先核对当前计划。'
    : oldGoal ? '所属原生目标已更新或不可用，请先核对目标。' : downstream;
  const enabled = (ok: boolean, reason: string, blocker?: string) => ({ enabled: ok && !blocker, ...(!ok || blocker ? { reason: blocker ?? reason } : {}) });
  const hasChecks = !!task.verify || !!task.outputs?.length || !!task.acceptanceChecks?.some(check => check.files.length);
  const recoveryBlocked = state.blockers.join('；') || undefined;
  const git = task.result?.revision?.kind === 'git' && !!task.result.revision.head;
  return { binding: binding(task, records, workspace, brief, nativeGoal), ...(!hasChecks ? { requiresVerifyCommands: true } : {}), actions: {
    cancel: enabled(isActive(task) && !!task.jobId, '任务已结束或尚未取得后台任务编号。'),
    steer: enabled(task.coder === 'codex' && capabilities.steer && (task.status === 'running' || task.status === 'waiting-user'),
      task.coder === 'codex' ? '编码工具当前无法接收补充。' : '此工具需要先停止，再在原任务续接。', blocked),
    resume: enabled(stopped && !!task.coderSessionId, stopped ? '没有原编码会话可续接，失败任务可选择重试。' : '请先停止当前任务。', blocked),
    retry: enabled(stopped && !task.coderSessionId && !!state.action && !state.action.arguments.verification_only,
      '本任务无需重新启动编码工具；请使用续接或仅复验。', blocked ?? recoveryBlocked),
    verify: enabled(stopped && task.result?.execution === 'completed', '仅复验需要编码已完成，并登记验证命令或交付文件。', following ? '已有后续任务，请打开最新任务。' : oldBrief ? '说明单版本已变化，请先核对当前验收。' : downstream),
    worktree: enabled(!!git && capabilities.worktrees, capabilities.worktrees ? '需要有已记录的 Git 提交。' : '请在插件页启用官方“变更请求与工作树”。'),
    'request-commit': enabled(stopped && !!git && capabilities.prompt, '任务结束且记录 Git 成果后，可在原会话请求审阅和提交。', following ? '已有后续任务，请打开最新任务。' : undefined),
    'request-revert': enabled(stopped && !!git && capabilities.prompt && task.startRevision?.kind === 'git', '需要任务开始及结束的 Git 版本证据。', following ? '已有后续任务，请打开最新任务。' : undefined),
  } };
}

export class TaskControls {
  private readonly running = new Map<string, { digest: string; promise: Promise<TaskActionResult> }>();
  private readonly busy = new Set<string>();
  constructor(private readonly ctx: Context, private readonly store: CoderStore, private readonly options: {
    signal: AbortSignal; channelWork?: ChannelWork; brief(task: TaskRecord): CoderBrief | undefined;
    scope(session: Session): Promise<{ workspace: string; roots: string[] }>; steer(task: TaskRecord): boolean;
  }) {}
  workspace(task: TaskRecord) {
    return task.workspace ?? this.options.channelWork?.get(task.id)?.workspace ?? task.permissions?.reviewRoots?.[0] ?? task.cwd;
  }
  view(task: TaskRecord, goal: NativeGoalState) {
    return taskControlsView(task, this.store.list(), this.workspace(task), this.options.brief(task), goal, {
      steer: this.options.steer(task), worktrees: !!optionalHostService(this.ctx, 'worktrees'), prompt: typeof this.ctx.sessionController.prompt === 'function',
    });
  }
  receipts(task: TaskRecord) { return this.store.actions(task.id).slice(0, 5); }
  receipt(payload: unknown): TaskActionResult | undefined {
    const parsed = z.object({ id: z.string(), ownerSession: z.string(), requestId: z.string().uuid() }).strict().safeParse(payload);
    if (!parsed.success) throw new ChannelError('invalid_request');
    const row = this.store.action(parsed.data.requestId);
    if (!row || row.taskId !== parsed.data.id || row.ownerSession !== parsed.data.ownerSession) throw new ChannelError('task_action_not_found');
    return row.result ?? { requestId: row.requestId, taskId: row.taskId, action: row.action, ok: false, unconfirmed: true,
      message: this.running.has(row.requestId) ? '操作仍在处理，请稍后核对。' : '上次操作的最终回执尚未确认，请先查看后续任务或所属会话；不会自动重放。' };
  }
  handle(payload: unknown): Promise<TaskActionResult> {
    const parsed = requestSchema.safeParse(payload);
    if (!parsed.success) return Promise.reject(new ChannelError('invalid_request'));
    const request = parsed.data;
    const digest = hash(request);
    const existing = this.running.get(request.requestId);
    if (existing) return existing.digest === digest ? existing.promise : Promise.reject(new ChannelError('task_action_id_reused'));
    const receipt = this.store.action(request.requestId);
    if (receipt) {
      if (receipt.digest !== digest) return Promise.reject(new ChannelError('task_action_id_reused'));
      return Promise.resolve(receipt.result ?? this.receipt({ id: request.id, ownerSession: request.ownerSession, requestId: request.requestId })!);
    }
    if (this.busy.has(request.id)) return Promise.reject(new ChannelError('task_action_busy'));
    this.busy.add(request.id);
    const promise = this.run(request, digest).finally(() => { this.running.delete(request.requestId); this.busy.delete(request.id); });
    this.running.set(request.requestId, { digest, promise });
    return promise;
  }
  private async run(request: TaskActionRequest, digest: string): Promise<TaskActionResult> {
    const task = this.store.get(request.id);
    if (!task || task.ownerSession !== request.ownerSession || task.cwd !== request.cwd || this.workspace(task) !== request.workspace) throw new ChannelError('task_scope_changed');
    const receipt: TaskActionReceipt = { requestId: request.requestId, taskId: task.id, ownerSession: task.ownerSession, action: request.action, digest, at: Date.now(), state: 'running' };
    await this.store.putAction(receipt);
    let begun = false;
    let newSessionId: string | undefined;
    let result: TaskActionResult;
    try {
      if (request.action === 'cancel') {
        // Stopping a known task needs its exact native job owner, even if the
        // session is now read-only, cold, busy or its directory was removed.
        this.options.signal.throwIfAborted();
        const current = this.store.get(task.id)!;
        if (this.view(current, await readNativeGoal(this.ctx, task.ownerSession, this.options.signal)).binding.version !== request.version) throw new Error('任务状态或目标版本已变化，请刷新后再操作。');
        begun = true;
        const outcome = isActive(current) && current.jobId === task.jobId && task.jobId
          ? this.ctx.jobs.kill(task.jobId as Parameters<typeof this.ctx.jobs.kill>[0], task.ownerSession as SessionId, '用户从任务页取消') : 'already-finished';
        result = { requestId: request.requestId, taskId: task.id, action: request.action, ok: true,
          message: outcome === 'already-finished' ? '任务已经结束，请刷新结果。' : '已请求取消；等待编码工具和验证进程停止后可以续接。' };
        await this.store.putAction({ ...receipt, state: 'done', result });
        return result;
      }
      const resolved = await this.ctx.sessionController.resolveAgent(task.ownerSession as SessionId);
      if ('error' in resolved || !resolved.agent || resolved.agent.id !== task.ownerSession) throw new Error('所属会话不可用，请在 DSH 中打开原会话。');
      const agent = resolved.agent;
      const check = async () => {
        this.options.signal.throwIfAborted();
        const current = this.store.get(task.id)!;
        const scope = await this.options.scope(agent.session);
        if (scope.workspace !== request.workspace || await canonical(task.cwd) !== task.cwd || !scope.roots.some(root => isInside(root, task.cwd))) throw new Error('原任务的工作区已变化，请先核对所属会话目录。');
        const view = this.view(current, liveNativeGoal(this.ctx, agent));
        if (view.binding.version !== request.version) throw new Error('任务状态或目标版本已变化，请刷新后再操作。');
        if (!view.actions[request.action].enabled) throw new Error(view.actions[request.action].reason!);
      };
      await check();
      result = await agent.runMaintenance(async maintenanceSignal => {
          const signal = AbortSignal.any([maintenanceSignal, this.options.signal]);
          signal.throwIfAborted();
          await check();
          signal.throwIfAborted();
          if (request.action === 'worktree') {
            const worktrees = optionalHostService(this.ctx, 'worktrees') as { create(agent: Agent, request: { from: string }, signal: AbortSignal): Promise<{ path: string; branch: string; baseCommit: string }> } | undefined;
            if (!worktrees?.create) throw new Error('请在插件页启用官方“变更请求与工作树”。');
            begun = true;
            const session = await this.ctx.sessionController.create({ cwd: task.cwd, ...(agent.session.header.agentPreset ? { agentPreset: agent.session.header.agentPreset } : {}) });
            newSessionId = session.sessionId;
            const fresh = await this.ctx.sessionController.resolveAgent(session.sessionId);
            if ('error' in fresh || !fresh.agent || fresh.agent.id !== session.sessionId) throw new Error('新会话尚未可用，请打开它后检查。');
            const created = await fresh.agent.runMaintenance(innerSignal => worktrees.create(fresh.agent, { from: task.result!.revision!.head }, AbortSignal.any([signal, innerSignal])));
            return { requestId: request.requestId, taskId: task.id, action: request.action, ok: true, newSessionId,
              message: `已从提交 ${created.baseCommit.slice(0, 12)} 新建工作树会话，分支 ${created.branch}。未提交文件保留在原目录，原任务不迁移。` };
          }
          if (request.action === 'request-commit' || request.action === 'request-revert') {
            const current = revisionEvidence(await snapshotWorkTree(task.cwd, signal), task.cwd);
            if (!sameRevision(task.result?.revision, current)) throw new Error('当前文件、暂存区或提交已变化，请先沿原任务复验，再请求处理成果。');
            const prompt = [request.action === 'request-commit' ? `请审阅编码任务 ${task.id} 的成果并准备 Git 提交。` : `请核对编码任务 ${task.id} 的改动，向我说明按任务范围撤销的具体方案，确认后再执行。`,
              `所属会话：${task.ownerSession}；目录：${task.cwd}；任务成果摘要：${current.sha256}；完成时提交：${current.head}。`,
              `任务开始前的提交：${task.startRevision?.head || '未记录'}；开始前已有改动 ${task.startRevision?.dirtyPaths?.length ?? '未记录'} 项：${JSON.stringify(task.startRevision?.dirtyPaths?.slice(0, 100) ?? [])}。`,
              `本任务观察到的改动 ${task.result?.changedFiles.length ?? 0} 项：${JSON.stringify(task.result?.changedFiles.slice(0, 100) ?? [])}。列表最多展示 100 项；完整记录在任务页。保留任务开始前的用户改动、其他任务成果和审批范围；不把整棵工作树当成本任务成果。`,
              task.result?.verification === 'passed' ? '原任务登记的独立检查通过；执行前重新核对版本，发生变化时沿原任务复验。' : '原任务尚未通过独立检查，先解释检查状态并补齐所需验证。',
              ...(request.message ? [`用户补充：${request.message}`] : []),
            ].join('\n');
            begun = true;
            await this.ctx.sessionController.prompt({ sessionId: agent.id, requestId: request.requestId as Parameters<typeof this.ctx.sessionController.prompt>[0]['requestId'],
              mode: 'queue', content: [{ type: 'text', text: prompt }] }, signal);
            return { requestId: request.requestId, taskId: task.id, action: request.action, ok: true,
              message: '请求已进入原会话，请在所属会话查看审阅和操作结果；此回执表示请求受理。' };
          }
          const args: Record<string, unknown> = request.action === 'steer'
            ? { task_id: task.id, message: request.message, ...(request.interrupt ? { interrupt: true } : {}) }
            : { ...(request.action === 'retry' ? { retry_task_id: task.id } : { resume_task_id: task.id }),
              ...(request.action === 'verify' ? { verification_only: true } : {}), ...(request.message ? { continuation: request.message } : {}),
              ...(request.verifyCommands ? { verify_commands: request.verifyCommands } : {}) };
          if ((request.action === 'steer' || request.action === 'resume' || request.action === 'retry') && !request.message) throw new Error('请填写要补充的执行细节或需要继续的工作。');
          const invoke = () => withHumanTaskAction(task, request.requestId, () => executeNativeTool(this.ctx, request.action === 'steer' ? 'coder_steer' : 'coder_task', args, { agent, signal }, ToolCallId(`nexus-task-${randomUUID()}`)));
          begun = true;
          const outcome = this.options.channelWork ? await this.options.channelWork.withTaskOrigin(task.id, task.ownerSession, request.workspace, invoke) : await invoke();
          const newTasks = this.store.list().filter(item => item.actionRequestId === request.requestId && item.resumedFrom === task.id && item.ownerSession === task.ownerSession);
          const value = outcome.isError ? undefined : outcome.value as Record<string, unknown>;
          const newTaskId = typeof value?.task_id === 'string' ? value.task_id : newTasks.length === 1 ? newTasks[0]!.id : undefined;
          if (newTaskId) {
            const accepted = this.store.get(newTaskId);
            if (!accepted || accepted.actionRequestId !== request.requestId || accepted.ownerSession !== task.ownerSession || accepted.resumedFrom !== task.id) throw new Error('原生任务回执与本次操作不匹配，请核对最新记录。');
          }
          const text = outcome.content.map(part => part.type === 'text' ? part.text : '').join('\n').slice(0, 2000);
          if (outcome.isError && !newTaskId) throw new Error(text || '原生工具未确认操作结果，请检查所属会话。');
          return { requestId: request.requestId, taskId: task.id, action: request.action, ok: true, ...(newTaskId ? { newTaskId } : {}),
            message: text || (newTaskId ? `已受理后续任务 ${newTaskId}。` : '补充已转交原任务。') };
      });
    } catch (error) {
      const following = begun && this.store.list().find(item => item.actionRequestId === request.requestId && item.resumedFrom === task.id && item.ownerSession === task.ownerSession);
      result = { requestId: request.requestId, taskId: task.id, action: request.action, ok: !!following,
        ...(following ? { newTaskId: following.id } : {}), ...(newSessionId ? { newSessionId } : {}),
        ...(begun && !following ? { unconfirmed: true } : {}),
        message: `${(error as Error).message.slice(0, 1500)}${begun ? ' 请核对后续任务或所属会话，操作不会自动重放。' : ''}` };
    }
    await this.store.putAction({ ...receipt, state: 'done', result }).catch(() => { result.message += ' 操作回执暂未保存，请核对所属会话。'; });
    return result;
  }
}
