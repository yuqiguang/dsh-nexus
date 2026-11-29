import { qualityPassed, taskQuality } from '../coders/quality.js';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { JobHandle, JobId, JobOutcome } from '@deepseek-ai/dsh-jobs';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import { defineTool, type ToolRunContext, type ToolExecutionResult } from '@deepseek-ai/dsh-tools';
import type { ChannelWork } from '../channels/work.js';
import { ChannelError } from '../channels/types.js';
import type { CoderTasksService } from '../coders/service.js';
import type { TaskRecord } from '../coders/types.js';
import { canonical } from '../coders/permissions.js';
import { isInside } from '../coders/rules.js';
import { dependencyPassed } from '../coders/dependencies.js';
import { briefTasks, criterionEvidence } from '../coders/delivery.js';
import { currentArtifactEvidence } from '../coders/artifacts.js';
import { goalRelationship, readNativeGoal } from '../coders/native-goal.js';
import { revisionEvidence, sameRevision } from '../coders/revision.js';
import { snapshotWorkTree } from '../coders/verify.js';
import { releaseArtifacts, manifestHash } from './artifacts.js';
import { DeploymentStore } from './store.js';
import { DeploymentTurns, type DeploymentTurn } from './turns.js';
import { NativeShellError, checkCommandSize, runNativeShell, type NativeShellResult } from './native.js';
import { activateCommand, abandonCommand, applicationDirectory, checksumCommand, connectCommand, healthCommand, parseProbe,
  previewHash, probeCommand, releaseMetadata, remoteStepCommand, sameMetadata, unlockCommand, uploadCommands } from './ssh.js';
import { deployActionSchema, targetConfigSchema, type DeploymentActionInput, type DeploymentActionResult, type DeploymentOperation,
  type DeploymentRelease, type DeploymentTarget, type DeploymentStepName, type DeploymentView, type ReleaseReconciliation, type RemoteReleaseMetadata } from './types.js';

declare module '@deepseek-ai/dsh-jobs' { interface JobKindMap { deployment: 'deployment' } }
const ACTIVE = ['preparing', 'publishing', 'rolling-back', 'reconciling'];
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const idPattern = /^ct-[a-f0-9]{8}$/;
class DeploymentStartedError extends Error {
  constructor(readonly jobId: string, cause: unknown) { super(`部署任务已启动，但记录保存未确认：${(cause as Error).message}`); }
}
const viewRequest = z.object({ sourceTaskId: z.string().regex(idPattern), ownerSession: z.string().min(1) }).strict();
const targetRequest = viewRequest.extend({ cwd: z.string(), workspace: z.string(), targetId: z.string().regex(/^dt-[0-9a-f-]{36}$/),
  targetRevision: z.number().int().nonnegative(), config: targetConfigSchema }).strict();
interface DeploymentOptions { source: CoderTasksService; channelWork?: ChannelWork; turns?: DeploymentTurns;
  registerRpc?: (family: string, methods: readonly string[], handle: (method: string, payload: unknown) => Promise<unknown>) => void }
type ActionContext = { exec?: ToolRunContext };
const labels: Record<DeploymentStepName, string> = { build: '本地构建', verify: '本地检查', connect: '远端发布锁与目录', upload: '上传明确产物',
  checksum: '远端产物校验', migration: '数据库迁移', deploy: '部署脚本', activate: '切换应用版本', start: '启动应用', health: '健康检查',
  probe: '核对线上状态', rollback: '回退脚本', unlock: '释放发布锁' };

/** Same acceptance contract as delivery; a finished CLI or an unchecked old task cannot be published. */
export function sourceProblem(task: TaskRecord, source: CoderTasksService, records = source.list()): string | undefined {
  if (!qualityPassed(task)) return taskQuality(task).message + '请在所属会话完成复核后再准备发布。';
  if (!dependencyPassed(task)) return '源任务需要执行完成且独立检查通过；失败、未检查或主动跳过验证的任务不能发布。';
  if (!task.result?.revision) return '源任务没有成果版本记录，请先沿最新任务仅复验。';
  if (records.some(next => next.ownerSession === task.ownerSession && (next.replaces ?? next.resumedFrom) === task.id)) return '源任务已有后续执行，请选择最新已验证任务。';
  if ((task.dependsOn ?? []).some(id => !records.find(row => row.id === id && dependencyPassed(row)))) return '源任务的前置任务尚未全部通过。';
  if (task.brief) {
    const brief = source.brief(task);
    if (!brief || brief.id !== task.brief.id || brief.revision !== task.brief.revision) return '任务说明单版本已变化，请沿当前目标完成验收。';
    if (!briefTasks(brief, records).every(dependencyPassed)) return '目标中仍有任务未通过独立检查。';
    for (const item of brief.acceptance) {
      const state = criterionEvidence(brief, records, item.id);
      if (!state.checked || !state.settled) return `验收项 ${item.id} 的实际检查证据未齐。`;
      const review = brief.reviews?.find(row => row.criterion === item.id && row.evidence === state.evidence);
      if (review && !review.accepted) return `验收项 ${item.id} 仍有未满足反馈。`;
      if (brief.requireUserReview && !review?.accepted) return `验收项 ${item.id} 仍需用户明确要求的人工验收。`;
    }
  }
  return undefined;
}

export class DeploymentService {
  private readonly shutdown = new AbortController();
  private readonly requests = new Map<string, { digest: string; promise: Promise<DeploymentActionResult> }>();
  private readonly projects = new Set<string>();
  private readonly admitting = new Set<string>();
  private readonly editing = new Set<string>();
  private readonly completions = new Set<Promise<JobOutcome>>();
  constructor(private readonly ctx: Context, readonly store: DeploymentStore, private readonly options: DeploymentOptions) {}
  active() { return this.store.releases().filter(release => ACTIVE.includes(release.phase)); }
  async close() {
    this.shutdown.abort();
    await Promise.allSettled([...this.requests.values()].map(row => row.promise));
    await Promise.allSettled([...this.completions]);
    await this.store.close();
  }
  private source(id: string, owner: string): TaskRecord {
    const task = this.options.source.get(id);
    if (!task || task.ownerSession !== owner) throw new ChannelError('deployment_source_not_found');
    return task;
  }
  private workspace(task: TaskRecord) { return task.workspace ?? this.options.channelWork?.get(task.id)?.workspace ?? task.permissions?.reviewRoots?.[0] ?? task.cwd; }
  async view(id: string, owner: string): Promise<DeploymentView> {
    const task = this.source(id, owner);
    const problem = sourceProblem(task, this.options.source);
    const native = await readNativeGoal(this.ctx, owner, this.shutdown.signal);
    const reason = problem ?? (task.nativeGoal && goalRelationship(task.nativeGoal, native) !== 'same' ? '所属原生目标已变化，请核对当前目标。' : undefined)
      ?? (this.projects.has(task.cwd) || this.admitting.has(task.cwd) ? '项目正在执行另一个部署操作。' : undefined);
    return { task: { id, ownerSession: owner, cwd: task.cwd, workspace: this.workspace(task), sourceSha256: task.result?.revision?.sha256,
      canPrepare: !reason, ...(reason ? { reason } : {}) }, targets: this.store.targets(task.cwd), releases: this.store.releases(task.cwd).slice(0, 100),
      online: this.store.online(task.cwd), operations: this.store.operations(new Set(this.options.source.list().filter(row => row.cwd === task.cwd).map(row => row.id))) };
  }
  private async agentFor(task: TaskRecord): Promise<Agent> {
    this.shutdown.signal.throwIfAborted();
    const result = await this.ctx.sessionController.resolveAgent(SessionId(task.ownerSession));
    if ('error' in result || !result.agent || result.agent.id !== task.ownerSession) throw new Error('所属会话不可用，请打开原项目会话。');
    return result.agent;
  }
  private async scope(task: TaskRecord, agent: Agent, workspace: string) {
    const scope = await this.options.source.scope(agent.session);
    if (workspace !== this.workspace(task) || scope.workspace !== workspace || await canonical(task.cwd) !== task.cwd
      || !scope.roots.some(root => isInside(root, task.cwd))) throw new Error('原任务的会话、工作区或真实执行目录已变化，请先核对项目。');
  }
  private async ready(task: TaskRecord, signal: AbortSignal) {
    const all = this.options.source.list();
    const initialProblem = sourceProblem(task, this.options.source, all); if (initialProblem) throw new Error(initialProblem);
    const brief = this.options.source.brief(task);
    const ids = new Set([task.id, ...(task.dependsOn ?? []), ...(brief ? briefTasks(brief, all).map(row => row.id) : [])]);
    const inspected = new Map((await currentArtifactEvidence(all.filter(row => ids.has(row.id)), signal)).map(row => [row.id, row]));
    const records = all.map(row => inspected.get(row.id) ?? row);
    const current = records.find(row => row.id === task.id)!;
    const problem = sourceProblem(current, this.options.source, records);
    if (problem) throw new Error(problem);
    const native = await readNativeGoal(this.ctx, task.ownerSession, signal);
    if (task.nativeGoal && goalRelationship(task.nativeGoal, native) !== 'same') throw new Error('源任务所属原生目标已变化，请先核对目标版本。');
    const revision = revisionEvidence(await snapshotWorkTree(task.cwd, signal), task.cwd);
    if (!sameRevision(task.result?.revision, revision)) throw new Error('源任务验证后提交、暂存区或文件已变化，请先沿最新任务复验。');
  }
  private blockedTarget(target: DeploymentTarget) {
    return this.store.releases().some(row => row.target.id === target.id && (ACTIVE.includes(row.phase) || row.phase === 'unconfirmed'
      || row.remoteStarted && row.phase === 'failed' && row.reconciliation?.lock !== null));
  }
  async handle(method: string, payload: unknown): Promise<unknown> {
    if (method === 'action') return this.action(payload);
    if (method === 'action-receipt') return this.receipt(payload);
    if (method === 'get') { const request = viewRequest.parse(payload); return this.view(request.sourceTaskId, request.ownerSession); }
    if (method === 'logs') {
      const request = viewRequest.extend({ releaseId: z.string() }).strict().parse(payload);
      this.source(request.sourceTaskId, request.ownerSession);
      const release = this.store.release(request.releaseId);
      if (!release || release.sourceTaskId !== request.sourceTaskId || release.ownerSession !== request.ownerSession) throw new ChannelError('deployment_not_found');
      if (release.jobId) try { const read = this.ctx.jobs.readAt(release.jobId as JobId, 0, SessionId(release.ownerSession));
        return { output: read.chunks.map(row => row.text).join('').slice(-32_000), lossy: read.lossy }; } catch {}
      return { output: release.steps.map(row => `${labels[row.name]}：${row.state}\n${row.output}`).join('\n').slice(-32_000), lossy: false };
    }
    if (method === 'save-target') {
      const request = targetRequest.parse(payload), task = this.source(request.sourceTaskId, request.ownerSession);
      if (request.cwd !== task.cwd || request.workspace !== this.workspace(task)) throw new ChannelError('deployment_scope_changed');
      await this.scope(task, await this.agentFor(task), request.workspace);
      if (this.editing.has(request.targetId)) throw new ChannelError('deployment_target_busy');
      this.editing.add(request.targetId);
      try {
        const old = this.store.target(request.targetId);
        if (old && (old.project !== task.cwd || old.revision !== request.targetRevision)) {
          // A lost response from an initial save does not create a second target.
          if (request.targetRevision === 0 && old.revision === 1 && old.project === task.cwd && old.createdBy === task.ownerSession && digest(old.config) === digest(request.config)) return this.view(task.id, task.ownerSession);
          throw new ChannelError('deployment_target_changed');
        }
        if (!old && request.targetRevision !== 0) throw new ChannelError('deployment_target_changed');
        if (old && this.blockedTarget(old)) throw new ChannelError('deployment_target_busy');
        await this.store.putTarget({ id: request.targetId, revision: (old?.revision ?? 0) + 1, project: task.cwd, createdBy: old?.createdBy ?? task.ownerSession,
          createdAt: old?.createdAt ?? Date.now(), updatedAt: Date.now(), config: request.config });
      } finally { this.editing.delete(request.targetId); }
      return this.view(task.id, task.ownerSession);
    }
    if (method === 'delete-target') {
      const request = targetRequest.omit({ config: true }).parse(payload), task = this.source(request.sourceTaskId, request.ownerSession);
      if (request.cwd !== task.cwd || request.workspace !== this.workspace(task)) throw new ChannelError('deployment_scope_changed');
      await this.scope(task, await this.agentFor(task), request.workspace);
      if (this.editing.has(request.targetId)) throw new ChannelError('deployment_target_busy');
      this.editing.add(request.targetId);
      try {
        const target = this.store.target(request.targetId);
        if (!target || target.project !== task.cwd || target.revision !== request.targetRevision) throw new ChannelError('deployment_target_changed');
        if (this.blockedTarget(target)) throw new ChannelError('deployment_target_busy');
        await this.store.removeTarget(target.id);
      } finally { this.editing.delete(request.targetId); }
      return this.view(task.id, task.ownerSession);
    }
    throw new ChannelError('invalid_request');
  }
  receipt(payload: unknown): DeploymentActionResult {
    const request = viewRequest.extend({ requestId: z.string().uuid() }).strict().parse(payload);
    const row = this.store.operation(request.requestId);
    if (!row || row.sourceTaskId !== request.sourceTaskId || row.ownerSession !== request.ownerSession) throw new ChannelError('deployment_action_not_found');
    if (row.result && !row.result.unconfirmed) return row.result;
    const release = this.store.releases().find(value => value.jobRequestId === row.requestId && value.jobId
      && value.sourceTaskId === row.sourceTaskId && value.ownerSession === row.ownerSession);
    if (release) return { requestId: row.requestId, sourceTaskId: row.sourceTaskId, ownerSession: row.ownerSession, action: row.action,
      ok: true, releaseId: release.id, jobId: release.jobId, message: `原部署任务已定位：${release.id}。请查看这个记录的最终状态；不会重复执行原请求。` };
    return row.result ?? { requestId: row.requestId, sourceTaskId: row.sourceTaskId, ownerSession: row.ownerSession, action: row.action, ok: false, unconfirmed: true,
      message: this.requests.has(row.requestId) ? '操作仍在受理，请稍后读取原回执。' : '上次请求未确认，不自动重放；请核对发布记录与线上状态。' };
  }
  action(payload: unknown, context: ActionContext = {}): Promise<DeploymentActionResult> {
    const parsed = deployActionSchema.safeParse(payload);
    if (!parsed.success) return Promise.reject(new ChannelError('invalid_request'));
    const input = parsed.data, requestDigest = digest(input), running = this.requests.get(input.requestId), old = this.store.operation(input.requestId);
    if (running) return running.digest === requestDigest ? running.promise : Promise.reject(new ChannelError('deployment_action_id_reused'));
    if (old) {
      if (old.digest !== requestDigest) return Promise.reject(new ChannelError('deployment_action_id_reused'));
      return Promise.resolve(old.result ?? this.receipt({ sourceTaskId: input.sourceTaskId, ownerSession: input.ownerSession, requestId: input.requestId }));
    }
    const promise = this.admit(input, requestDigest, context).finally(() => this.requests.delete(input.requestId));
    this.requests.set(input.requestId, { digest: requestDigest, promise });
    return promise;
  }
  private async admit(input: DeploymentActionInput, requestDigest: string, context: ActionContext): Promise<DeploymentActionResult> {
    const operation: DeploymentOperation = { requestId: input.requestId, digest: requestDigest, ownerSession: input.ownerSession,
      sourceTaskId: input.sourceTaskId, action: input.action, at: Date.now() };
    await this.store.putOperation(operation);
    let result: Omit<DeploymentActionResult, 'sourceTaskId' | 'ownerSession' | 'action'>;
    let begun = false, accepted: DeploymentRelease | undefined;
    let admittedProject: string | undefined;
    try {
      const task = this.source(input.sourceTaskId, input.ownerSession);
      if (task.cwd !== input.cwd || this.workspace(task) !== input.workspace || task.result?.revision?.sha256 !== input.sourceSha256) throw new Error('源任务身份或成果版本已变化，请重新读取。');
      const oldRelease = input.releaseId ? this.store.release(input.releaseId) : undefined;
      if (input.action !== 'prepare' && (!oldRelease || oldRelease.ownerSession !== input.ownerSession || oldRelease.sourceTaskId !== input.sourceTaskId
        || oldRelease.cwd !== input.cwd || oldRelease.workspace !== input.workspace || oldRelease.sourceRevision.sha256 !== input.sourceSha256
        || oldRelease.target.id !== input.targetId || oldRelease.target.revision !== input.targetRevision
        || (input.action === 'cancel' && oldRelease.jobId ? oldRelease.jobId !== input.jobId || oldRelease.jobRequestId !== input.jobRequestId
          : oldRelease.revision !== input.releaseRevision))) throw new Error('发布记录或操作版本已变化，请刷新后再操作。');
      if (input.migrationRecovered && (!oldRelease?.target.config.migration || !['resume', 'rollback'].includes(input.action))) {
        throw new Error('数据库恢复登记只用于已声明迁移的发布记录，须在继续或回退时确认。');
      }
      if (input.action === 'cancel') {
        const release = oldRelease!;
        let live = false;
        if (release.jobId) try { live = ['running', 'stopping'].includes(this.ctx.jobs.get(release.jobId as JobId, SessionId(release.ownerSession)).status); } catch {}
        if (live) {
          begun = true; this.ctx.jobs.kill(release.jobId as JobId, SessionId(release.ownerSession), '用户取消部署任务');
          result = { requestId: input.requestId, ok: true, releaseId: release.id, message: '已请求取消部署；等待本机子命令收尾。已开始远端操作时仍需核对线上状态。' };
        } else if (!release.remoteStarted) {
          await this.store.update(release.id, () => ({ phase: 'cancelled', message: '发布准备已取消，未执行远端发布。' }));
          result = { requestId: input.requestId, ok: true, releaseId: release.id, message: '发布准备已取消。' };
        } else result = { requestId: input.requestId, ok: true, releaseId: release.id, message: '本机部署任务已结束；请先核对线上状态，再选择恢复或回退。' };
      } else {
        const target = ['reconcile', 'abandon'].includes(input.action) && oldRelease ? oldRelease.target : this.store.target(input.targetId);
        if (!target || target.project !== task.cwd || target.revision !== input.targetRevision) throw new Error('目标配置已变化，请重新准备发布预览。');
        if (this.editing.has(target.id) || this.projects.has(task.cwd) || this.admitting.has(task.cwd)) throw new Error('项目或部署目标的另一个操作仍在处理，请稍后读取状态。');
        this.admitting.add(task.cwd); admittedProject = task.cwd;
        if (oldRelease && ACTIVE.includes(oldRelease.phase)) throw new Error('这条部署记录仍在执行，请等待或取消。');
        if (input.action === 'publish' && (oldRelease!.phase !== 'ready' || oldRelease!.kind !== 'release')) throw new Error('只有完整准备的发布预览可以执行发布。');
        if (['publish', 'rollback', 'resume', 'abandon'].includes(input.action) && oldRelease?.previewHash !== input.previewHash) throw new Error('发布预览已变化，请核对目标、版本和脚本。');
        if (['resume', 'abandon'].includes(input.action) && (!oldRelease!.reconciliation || oldRelease!.reconciliation.hash !== input.reconciliationHash)) throw new Error('先核对线上状态，再基于最新核对结果操作。');
        const agent = await this.agentFor(task); await this.scope(task, agent, input.workspace);
        if (context.exec && context.exec.agent?.id !== agent.id) throw new Error('部署操作必须来自源任务所属会话。');
        if (context.exec && ['publish', 'rollback', 'resume', 'abandon'].includes(input.action)) await this.confirm(input, oldRelease!, agent, context.exec);
        if (oldRelease && this.store.release(oldRelease.id)?.revision !== input.releaseRevision) throw new Error('确认期间发布记录已变化，请刷新后再操作。');
        if (!['reconcile', 'abandon'].includes(input.action) && this.store.target(target.id)?.revision !== target.revision) throw new Error('确认期间目标配置已变化，请重新准备预览。');
        if (input.action === 'prepare') {
          const problem = sourceProblem(task, this.options.source); if (problem) throw new Error(problem);
          accepted = { id: `rel-${randomUUID()}`, revision: 1, kind: 'release', ownerSession: task.ownerSession, cwd: task.cwd, workspace: input.workspace,
            sourceTaskId: task.id, sourceRevision: task.result!.revision!, target: structuredClone(target), ...(task.brief ? { brief: { id: task.brief.id, revision: task.brief.revision, objective: task.brief.objective } } : {}),
            ...(task.nativeGoal ? { nativeGoal: task.nativeGoal } : {}), phase: 'preparing', createdAt: Date.now(), updatedAt: Date.now(),
            artifacts: [], steps: [], remoteStarted: false, message: '正在构建、检查并核对目标；准备完成后仍需手动发起发布。', origin: 'desktop' };
          await this.store.putRelease(accepted);
          await this.recordOrigin(accepted, agent, context);
        } else if (input.action === 'rollback') {
          const desired = oldRelease!.expectedCurrent;
          if (!desired) throw new Error('这次发布没有上一应用版本，不能回退。');
          const artifactRecord = this.store.release(desired.releaseId);
          if (!artifactRecord || artifactRecord.kind !== 'release' || !sameMetadata(releaseMetadata(artifactRecord), desired)) throw new Error('上一版完整产物记录不可用，请在原项目核对恢复方法。');
          accepted = { ...oldRelease!, id: `rel-${randomUUID()}`, revision: 1, kind: 'rollback', phase: 'rolling-back', createdAt: Date.now(), updatedAt: Date.now(),
            artifacts: structuredClone(artifactRecord.artifacts), artifactsSha256: artifactRecord.artifactsSha256, rollbackFrom: oldRelease!.id,
            expectedCurrent: oldRelease!.rollbackTarget ?? releaseMetadata(oldRelease!), rollbackTarget: desired, previousReleaseId: oldRelease!.rollbackTarget?.releaseId ?? oldRelease!.id,
            steps: [], jobId: undefined, jobRequestId: undefined, reconciliation: undefined, remoteStarted: false, message: `正在回退应用到 ${desired.releaseId}；数据库恢复按已声明方法单独处理。` };
          accepted.previewHash = previewHash(accepted);
          await this.store.putRelease(accepted);
          await this.recordOrigin(accepted, agent, {}, oldRelease!);
        } else accepted = oldRelease!;
        const jobId = await this.start(accepted, task, agent, input, oldRelease);
        begun = true;
        result = { requestId: input.requestId, ok: true, releaseId: accepted.id, jobId, message: `已受理部署操作 ${accepted.id}；最终结果与逐阶段日志请查看发布记录。` };
      }
    } catch (error) {
      const started = begun || error instanceof DeploymentStartedError;
      result = { requestId: input.requestId, ok: false, ...(accepted ? { releaseId: accepted.id } : {}), ...(started ? { unconfirmed: true } : {}),
        ...(error instanceof DeploymentStartedError ? { jobId: error.jobId } : {}),
        message: `${(error as Error).message.slice(0, 1500)}${started ? ' 请核对发布记录，操作不会自动重放。' : ''}` };
    } finally { if (admittedProject) this.admitting.delete(admittedProject); }
    const final = { ...result, sourceTaskId: input.sourceTaskId, ownerSession: input.ownerSession, action: input.action };
    try { await this.store.putOperation({ ...operation, result: final }); }
    catch { return { ...final, unconfirmed: true, message: `${final.message} 原操作回执保存未确认，请查询同一编号并核对发布记录。` }; }
    return final;
  }
  private async confirm(input: DeploymentActionInput, release: DeploymentRelease, agent: Agent, exec: ToolRunContext) {
    const label = { publish: '发布此预览', rollback: '回退上一应用版本', resume: '继续未完成步骤', abandon: '停止恢复并释放本次锁' }[input.action as 'publish'];
    const migration = release.target.config.migration;
    const recovery = migration ? `\n数据库迁移：${migration.command}\n恢复方法：${migration.recovery}${input.migrationRecovered
      ? '\n本次确认同时登记：你已核对数据库，并处理需要的迁移恢复。此登记不会执行数据库恢复命令。' : '\n应用回退不执行逆向迁移；需要恢复时，先按上述方法处理。'}` : '';
    const question = { id: 'nexus-deploy-confirm', question: `${label}？目标 ${release.target.config.name}（${release.target.config.sshHost}:${release.target.config.sshPort}${release.target.config.remoteRoot}）。\n源任务 ${release.sourceTaskId}，源码摘要 ${release.sourceRevision.sha256}；产物 ${release.artifacts.length} 个，预览 ${release.previewHash}。\n${input.action === 'rollback' ? `回退应用版本：${release.expectedCurrent?.releaseId}。数据库不会自动逆向迁移。` : `部署：${release.target.config.deployCommand}\n启动：${release.target.config.startCommand || '项目部署脚本负责'}\n健康检查：${release.target.config.healthCommand}`}${recovery}`,
      options: [{ label, description: input.migrationRecovered ? '确认后同时登记数据库恢复已处理，仍沿用原生命令审批。' : '只处理这个目标和已核对版本，仍沿用原生命令审批。' }, { label: '返回预览', description: '保留记录，暂不执行这次操作。' }] };
    const questions = [question];
    const ask = () => this.ctx.userQuestions.ask({ agent, wait: { callId: exec.callId }, signal: AbortSignal.any([exec.signal, this.shutdown.signal]), questions });
    const answer = this.options.channelWork ? await this.options.channelWork.withQuestions(release.id, questions, ask) : await ask();
    if (answer.answers.length !== 1 || answer.answers[0]?.id !== question.id || answer.answers[0].selected?.length !== 1 || answer.answers[0].selected[0] !== label) throw new Error('用户返回了发布预览，本次操作未执行。');
  }
  private async recordOrigin(release: DeploymentRelease, agent: Agent, context: ActionContext, prior?: DeploymentRelease) {
    const work = this.options.channelWork; if (!work) return;
    const callId = context.exec?.rootCallId ?? ToolCallId(`nexus-deploy-intent-${randomUUID()}`);
    const record = () => work.record(release.id, agent.session, callId, release.workspace);
    if (prior) await work.withTaskOrigin(prior.id, prior.ownerSession, prior.workspace, record); else await record();
    await this.store.update(release.id, () => ({ origin: work.isRemote(release.id, release.ownerSession) ? 'channel' : 'desktop' }));
  }
  private async start(release: DeploymentRelease, task: TaskRecord, agent: Agent, input: DeploymentActionInput, oldRelease?: DeploymentRelease): Promise<string> {
    if (this.projects.has(release.cwd)) throw new Error('项目的另一个部署操作仍在执行。');
    this.projects.add(release.cwd);
    const phase = input.action === 'prepare' ? 'preparing' : input.action === 'reconcile' ? 'reconciling' : input.action === 'rollback' || release.kind === 'rollback' ? 'rolling-back' : 'publishing';
    const before = this.store.release(release.id)!;
    let jobId: JobId | undefined;
    let completion: Promise<JobOutcome> | undefined, turn: DeploymentTurn | undefined;
    const actionCallId = ToolCallId(`nexus-deploy-action-${randomUUID()}`);
    const startJob = async () => jobId = this.ctx.jobs.start({ kind: 'deployment', owner: agent.id, label: `Nexus 部署 [${release.id}]: ${input.action} ${release.target.config.name}`,
      toolCall: { callId: actionCallId, rootCallId: actionCallId }, outputLimitBytes: 8000,
      run: job => {
        const controller = new AbortController(); let signal = AbortSignal.any([controller.signal, this.shutdown.signal]);
        const done = Promise.resolve().then(async (): Promise<JobOutcome> => {
          try {
            if (turn) {
              job.updateProgress('等待所属会话执行');
              const inside = await turn.enter(AbortSignal.any([signal, AbortSignal.timeout(release.target.config.stageMinutes * 60_000)]));
              signal = AbortSignal.any([signal, inside]);
            }
            await this.options.source.withProject(agent, release.cwd, signal, async () => {
              await this.scope(task, agent, release.workspace); signal.throwIfAborted();
              if (input.action === 'prepare') await this.prepare(release, task, agent, signal, job);
              else if (input.action === 'reconcile') await this.reconcile(release, agent, signal, job);
              else if (input.action === 'abandon') await this.abandon(release, input, agent, signal, job);
              else if (input.action === 'rollback') await this.rollback(release, oldRelease!, input, agent, signal, job);
              else await this.publish(release, task, input, agent, signal, job, input.action === 'resume');
            });
            const current = this.store.release(release.id)!;
            return { status: 'completed', result: this.report(current) };
          } catch (error) {
            const current = this.store.release(release.id)!;
            const uncertain = current.remoteStarted && (signal.aborted || !(error instanceof NativeShellError) || error.uncertain || input.action === 'reconcile');
            const message = `${(error as Error).message.slice(0, 1500)}${current.remoteStarted ? ' 先核对线上状态；不自动重复脚本，不删除已上传文件。' : ' 未执行远端发布，可处理原因后重新准备。'}`;
            await this.store.update(release.id, () => ({ phase: uncertain ? 'unconfirmed' : signal.aborted ? 'cancelled' : 'failed', message }));
            return { status: signal.aborted ? 'killed' : 'failed', detail: message, result: this.report(this.store.release(release.id)!) };
          } finally { turn?.cancel(); this.projects.delete(release.cwd); }
        });
        completion = done;
        this.completions.add(done); void done.finally(() => this.completions.delete(done)).catch(() => {});
        return { cancel: reason => controller.abort(new Error(reason || '用户取消部署任务')), done };
      } });
    try {
      await this.store.update(release.id, () => ({ phase, lastOperation: input.requestId, jobId: undefined, jobRequestId: input.requestId,
        ...(input.migrationRecovered ? { migrationRecoveryAcknowledgedAt: Date.now() } : {}) }));
      turn = this.options.turns?.reserve(input.requestId, release.id, agent, () => this.report(this.store.release(release.id)!));
      const work = this.options.channelWork;
      if (work) await work.withTaskOrigin(release.id, release.ownerSession, release.workspace, () => work.withCall({ agent, callId: actionCallId, rootCallId: actionCallId }, startJob));
      else await startJob();
      await this.store.update(release.id, () => ({ jobId, jobRequestId: input.requestId }));
      await work?.bindJob(release.id, jobId!);
      turn?.enqueue(completion!);
      return jobId!;
    } catch (error) {
      if (jobId) {
        // Work is already admitted: keep the project held until its worker drains.
        try { await this.store.update(release.id, () => ({ jobId, jobRequestId: input.requestId })); } catch {}
        try { turn?.enqueue(completion!); } catch { turn?.cancel(); }
        throw new DeploymentStartedError(jobId, error);
      }
      this.projects.delete(release.cwd);
      turn?.cancel();
      try { await this.store.update(release.id, () => ({ phase: ['prepare', 'rollback'].includes(input.action) ? 'failed' : before.phase,
        jobId: before.jobId, jobRequestId: before.jobRequestId, message: `本次操作未启动：${(error as Error).message}` })); } catch {}
      throw error;
    }
  }
  private async step(release: DeploymentRelease, name: DeploymentStepName, command: string, agent: Agent, signal: AbortSignal, job: JobHandle): Promise<NativeShellResult> {
    const index = this.store.release(release.id)!.steps.length;
    await this.store.update(release.id, row => ({ steps: [...row.steps, { name, command, startedAt: Date.now(), state: 'running', executed: false, output: '', source: 'native' }],
      message: `${labels[name]}正在执行；审批在所属会话处理。` }));
    job.updateProgress(labels[name]); job.append(`${labels[name]}\n`, { channel: 'log' });
    const update = (change: Partial<DeploymentRelease['steps'][number]>) => this.store.update(release.id, row => ({ steps: row.steps.map((step, i) => i === index ? { ...step, ...change } : step) }));
    const run = () => runNativeShell(this.ctx, agent, command, release.cwd, `${labels[name]} · ${release.id} · ${release.target.config.name}`, signal, release.target.config.stageMinutes * 60_000,
      { job: async id => { await update({ jobId: id }); }, output: text => { job.append(text + '\n', { channel: 'log' }); },
        ...(this.options.channelWork ? { call: (callId: ToolCallId, execute: () => Promise<ToolExecutionResult>) =>
          this.options.channelWork!.withCall({ agent, callId, rootCallId: callId }, execute) } : {}) });
    try {
      const result = this.options.channelWork ? await this.options.channelWork.withTaskOrigin(release.id, release.ownerSession, release.workspace, run) : await run();
      await update({ state: result.state, executed: result.executed, output: result.output, finishedAt: Date.now(), ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}), ...(result.jobId ? { jobId: result.jobId } : {}) });
      return result;
    } catch (error) {
      const result = error instanceof NativeShellError ? error.result : undefined;
      await update({ state: result?.state ?? 'not-run', executed: result?.executed ?? false, output: result?.output ?? '', finishedAt: Date.now(), detail: (error as Error).message,
        ...(result?.exitCode !== undefined ? { exitCode: result.exitCode } : {}) });
      if (error instanceof NativeShellError && !['build', 'verify'].includes(name) && error.result.exitCode === 255) throw new NativeShellError({ ...error.result,
        detail: 'SSH 连接退出 255，远端结果未确认。' }, true);
      throw error;
    }
  }
  private async probe(release: DeploymentRelease, agent: Agent, signal: AbortSignal, job: JobHandle, own = true) {
    const result = await this.step(release, 'probe', probeCommand(release.target, own ? release : undefined), agent, signal, job);
    try { return parseProbe(result.stdout, release.target, own ? release : undefined); }
    catch (error) { throw new NativeShellError({ ...result, state: 'unknown', detail: (error as Error).message }, true); }
  }
  private online(release: DeploymentRelease, active: RemoteReleaseMetadata | null, health: 'passed' | 'failed' | 'unknown', at = Date.now(), healthCheckedAt = at) {
    return this.store.putOnline({ key: `${release.target.id}-r${release.target.revision}`, targetId: release.target.id, targetRevision: release.target.revision, at, current: active,
      health, ...(active && health !== 'unknown' ? { healthReleaseId: active.releaseId, healthCheckedAt } : {}) });
  }
  private async prepare(release: DeploymentRelease, task: TaskRecord, agent: Agent, signal: AbortSignal, job: JobHandle) {
    await this.ready(task, signal);
    if (release.target.config.buildCommand) await this.step(release, 'build', release.target.config.buildCommand, agent, signal, job);
    for (const command of release.target.config.verifyCommands) await this.step(release, 'verify', command, agent, signal, job);
    await this.ready(task, signal);
    const artifacts = await releaseArtifacts(release.cwd, release.target.config.artifacts, signal);
    const remote = await this.probe(release, agent, signal, job, false);
    if (remote.lock !== null) throw new Error('目标存在未结束的发布锁，请先核对对应发布记录。');
    const prepared: DeploymentRelease = { ...release, artifacts, artifactsSha256: manifestHash(artifacts), expectedCurrent: remote.active,
      ...(remote.active ? { previousReleaseId: remote.active.releaseId } : {}) };
    prepared.previewHash = previewHash(prepared);
    for (const command of [connectCommand(prepared), ...uploadCommands(prepared), checksumCommand(prepared), activateCommand(prepared), unlockCommand(prepared)]) checkCommandSize(command);
    await this.ready(task, signal);
    if (manifestHash(await releaseArtifacts(release.cwd, release.target.config.artifacts, signal)) !== prepared.artifactsSha256) throw new Error('准备期间产物发生变化，请停止写入后重新准备。');
    await this.online(prepared, remote.active, 'unknown', remote.at);
    await this.store.update(release.id, () => ({ phase: 'ready', artifacts, artifactsSha256: prepared.artifactsSha256, expectedCurrent: remote.active,
      previewHash: prepared.previewHash, previousReleaseId: prepared.previousReleaseId, message: '本地构建、声明检查、产物摘要与线上版本已核对。预览已准备，尚未发布；请查看目标和命令后手动发布。' }));
  }
  private required(release: DeploymentRelease): DeploymentStepName[] {
    return ['connect', 'checksum', ...(release.kind === 'release' && release.target.config.migration ? ['migration' as const] : []),
      ...(release.kind === 'release' ? ['deploy' as const] : release.target.config.rollbackCommand ? ['rollback' as const] : []), 'activate',
      ...(release.target.config.startCommand ? ['start' as const] : []), 'health', 'unlock'];
  }
  private async remote(release: DeploymentRelease, agent: Agent, signal: AbortSignal, job: JobHandle, done: Set<DeploymentStepName>, input: DeploymentActionInput) {
    const config = release.target.config;
    if (!done.has('checksum')) await this.step(release, 'checksum', checksumCommand(release), agent, signal, job);
    if (release.kind === 'release' && config.migration && !done.has('migration')) {
      const prior = release.reconciliation;
      if ((prior?.failed.some(row => row.name === 'migration') || prior?.running.some(row => row.name === 'migration')) && !input.migrationRecovered) throw new Error(`数据库迁移曾执行且未成功确认；先按声明恢复方法处理并明确登记已处理：${config.migration.recovery}`);
      await this.step(release, 'migration', remoteStepCommand(release, 'migration', config.migration.command), agent, signal, job);
    }
    const scriptName = release.kind === 'release' ? 'deploy' : 'rollback';
    const command = release.kind === 'release' ? config.deployCommand : config.rollbackCommand;
    if (command && !done.has(scriptName)) await this.step(release, scriptName, remoteStepCommand(release, scriptName, command), agent, signal, job);
    if (!done.has('activate')) await this.step(release, 'activate', activateCommand(release), agent, signal, job);
    if (config.startCommand && !done.has('start')) await this.step(release, 'start', remoteStepCommand(release, 'start', config.startCommand), agent, signal, job);
    let healthCheckedAt = release.reconciliation?.healthCheckedAt;
    if (!done.has('health')) {
      await this.step(release, 'health', remoteStepCommand(release, 'health', config.healthCommand), agent, signal, job);
      healthCheckedAt = Date.now();
    }
    const beforeUnlock = await this.probe(release, agent, signal, job);
    if (!sameMetadata(beforeUnlock.active, release.rollbackTarget ?? releaseMetadata(release)) || !beforeUnlock.done.includes('health')) throw new Error('健康检查与当前应用版本不匹配，发布结果未确认。');
    if (!done.has('unlock')) await this.step(release, 'unlock', unlockCommand(release), agent, signal, job);
    const final = await this.probe(release, agent, signal, job);
    if (final.lock !== null || !sameMetadata(final.active, release.rollbackTarget ?? releaseMetadata(release)) || !this.required(release).every(name => final.done.includes(name))) throw new Error('最终远端记录、发布锁或线上版本未完整确认。');
    await this.online(release, final.active, 'passed', final.at, healthCheckedAt);
    await this.store.update(release.id, () => ({ phase: 'completed', reconciliation: final, message: `${release.kind === 'rollback' ? '应用回退' : '发布'}成功，目标版本的启动与健康检查通过。当前线上版本：${final.active!.releaseId}。` }));
  }
  private async publish(record: DeploymentRelease, task: TaskRecord, input: DeploymentActionInput, agent: Agent, signal: AbortSignal, job: JobHandle, resume: boolean) {
    const release = this.store.release(record.id)!;
    if (release.kind === 'release') {
      await this.ready(task, signal);
      if (manifestHash(await releaseArtifacts(release.cwd, release.target.config.artifacts, signal)) !== release.artifactsSha256) throw new Error('发布产物和预览不一致，请重新准备。');
    }
    const remote = await this.probe(release, agent, signal, job, resume);
    const done = new Set<DeploymentStepName>(resume ? remote.done : []);
    if (resume) {
      if (remote.hash !== input.reconciliationHash) throw new Error('线上状态在核对后已变化，请重新核对后再继续。');
      if (remote.running.length) throw new Error('远端存在运行或未确认结束的步骤，不能重复执行；请处理原进程或选择恢复方案。');
      if (remote.release && !sameMetadata(remote.release, releaseMetadata(release))) throw new Error('远端记录与发布预览不一致。');
      if (remote.lock !== null && remote.lock !== `${release.id}:${release.previewHash}`) throw new Error('远端锁属于另一条发布，不能续接。');
      if (remote.release && remote.lock === null && !this.required(release).every(name => done.has(name))) throw new Error('未完成发布的锁已变化，不能自动重建执行归属。');
      if (!sameMetadata(remote.active, release.expectedCurrent) && !(done.has('activate') && sameMetadata(remote.active, release.rollbackTarget ?? releaseMetadata(release)))) throw new Error('当前线上版本已变化，不能沿旧发布继续。');
      if (done.has('health') && (release.reconciliation?.health !== 'passed' || !release.reconciliation.healthCheckedAt
        || !sameMetadata(remote.active, release.rollbackTarget ?? releaseMetadata(release)))) throw new Error('当前应用尚未通过最近一次健康核对，请先处理线上问题并重新核对；不重复已完成的部署脚本。');
      remote.health = release.reconciliation?.health; remote.healthCheckedAt = release.reconciliation?.healthCheckedAt;
      await this.store.update(release.id, () => ({ reconciliation: remote }));
    } else if (remote.lock !== null || !sameMetadata(remote.active, release.expectedCurrent)) throw new Error('线上版本或发布锁在预览后已变化，请重新准备。');
    await this.store.update(release.id, () => ({ remoteStarted: true }));
    if (!done.has('connect')) await this.step(release, 'connect', connectCommand(release), agent, signal, job);
    if (release.kind === 'release' && !done.has('checksum')) {
      for (const command of uploadCommands(release)) await this.step(release, 'upload', command, agent, signal, job);
      await this.ready(task, signal);
      if (manifestHash(await releaseArtifacts(release.cwd, release.target.config.artifacts, signal)) !== release.artifactsSha256) throw new Error('上传期间本地产物已变化，未执行部署脚本；请重新核对并准备。');
    }
    await this.remote({ ...release, reconciliation: resume ? remote : release.reconciliation }, agent, signal, job, done, input);
  }
  private async reconcile(record: DeploymentRelease, agent: Agent, signal: AbortSignal, job: JobHandle) {
    const first = await this.probe(record, agent, signal, job);
    let health: 'passed' | 'failed' | 'unknown' = 'unknown';
    if (first.active) try { await this.step(record, 'health', healthCommand(record.target, first.active), agent, signal, job); health = 'passed'; }
    catch (error) { if (error instanceof NativeShellError && error.result.executed && error.result.exitCode !== undefined && !error.uncertain) health = 'failed'; else throw error; }
    const final = await this.probe(record, agent, signal, job);
    if (!sameMetadata(first.active, final.active)) health = 'unknown';
    final.health = health; if (health !== 'unknown') final.healthCheckedAt = Date.now();
    await this.online(record, final.active, health, final.at, final.healthCheckedAt);
    const completed = record.previewHash && sameMetadata(final.active, record.rollbackTarget ?? releaseMetadata(record)) && final.lock === null
      && health === 'passed' && final.running.length === 0 && this.required(record).every(name => final.done.includes(name));
    await this.store.update(record.id, () => ({ reconciliation: final, phase: completed ? 'completed' : record.phase,
      message: `线上状态已核对：当前版本 ${final.active?.releaseId ?? '无已管理应用版本'}；健康检查${health === 'passed' ? '通过' : health === 'failed' ? '失败' : '尚未确认'}。${final.running.length ? ' 仍有运行或结束未确认的步骤，不能重跑。' : ' 可基于本次核对选择恢复、回退或停止恢复。'}` }));
  }
  private async rollback(release: DeploymentRelease, from: DeploymentRelease, input: DeploymentActionInput, agent: Agent, signal: AbortSignal, job: JobHandle) {
    const remote = await this.probe(from, agent, signal, job);
    if (!sameMetadata(remote.active, release.expectedCurrent)) throw new Error('当前线上版本已变化，未执行回退。');
    if (remote.running.some(row => row.liveness !== 'stale')) throw new Error('原发布仍有远端步骤运行或运行状态未知，先处理原进程再回退。');
    if (from.target.config.migration && (remote.running.some(row => row.name === 'migration') || remote.failed.some(row => row.name === 'migration')) && !input.migrationRecovered) throw new Error(`先核对数据库并处理声明恢复方法，再明确登记已处理：${from.target.config.migration.recovery}`);
    if (remote.lock !== null && remote.lock !== `${from.id}:${from.previewHash}`) throw new Error('另一条发布持有远端锁，未执行回退。');
    await this.store.update(release.id, () => ({ remoteStarted: true }));
    await this.step(release, 'connect', connectCommand(release, remote.lock ? from : undefined), agent, signal, job);
    await this.remote(release, agent, signal, job, new Set(), input);
    if (from.phase !== 'completed') {
      const current = await this.probe(from, agent, signal, job);
      await this.store.update(from.id, () => ({ phase: 'failed', reconciliation: current,
        message: `原发布未成功；已由 ${release.id} 回退应用并核对健康。原步骤与数据库处理记录继续保留。` }));
    }
  }
  private async abandon(release: DeploymentRelease, input: DeploymentActionInput, agent: Agent, signal: AbortSignal, job: JobHandle) {
    const remote = await this.probe(release, agent, signal, job);
    if (remote.hash !== input.reconciliationHash) throw new Error('线上状态已变化，请重新核对。');
    if (remote.running.some(row => row.liveness !== 'stale')) throw new Error('仍有运行或状态未知的步骤，不能释放发布归属。');
    if (sameMetadata(remote.active, release.rollbackTarget ?? releaseMetadata(release))) throw new Error('这个应用版本仍在线上，先回退或明确处理线上应用。');
    if (remote.lock) {
      if (remote.lock !== `${release.id}:${release.previewHash}`) throw new Error('不能释放其他发布的锁。');
      await this.step(release, 'unlock', abandonCommand(release), agent, signal, job);
    }
    await this.store.update(release.id, () => ({ phase: 'cancelled', message: '已停止恢复并释放本次发布锁；保留全部应用版本、上传文件和未知步骤记录。' }));
  }
  private report(release: DeploymentRelease) {
    return [`部署任务 ${release.id}：${release.message}`, `目标：${release.target.config.name}；源任务：${release.sourceTaskId}；成果摘要：${release.sourceRevision.sha256}`,
      `源码检查、发布状态（${release.phase}）及当前健康分别记录；应用目录：${applicationDirectory(release)}。`,
      ...release.steps.map(step => `${labels[step.name]}：${step.state}${step.exitCode !== undefined ? `（退出 ${step.exitCode}）` : ''}`)].join('\n');
  }
}

export async function installDeployments(ctx: Context, options: DeploymentOptions): Promise<DeploymentService> {
  const store = await DeploymentStore.open(ctx.storageDomain);
  await store.markInterrupted();
  const service = new DeploymentService(ctx, store, { ...options, turns: new DeploymentTurns(ctx) });
  ctx.effect(() => () => service.close());
  ctx.provide?.('nexusDeployments', service);
  options.registerRpc?.('nexus-deployments', ['get', 'save-target', 'delete-target', 'action', 'action-receipt', 'logs'], (method, payload) => service.handle(method, payload));
  ctx.tools.register(defineTool({ name: 'nexus_deploy', description: '查看本项目部署预览、日志与线上版本；从已验证的编码任务准备 SSH 发布。准备不会发布。发布/回退须核对预览并得到用户明确确认；连接异常先 reconcile，不自动重跑脚本。目标配置在源任务页“项目部署”中保存。',
    parameters: { action: { type: 'string', enum: ['status', 'prepare', 'publish', 'rollback', 'reconcile', 'cancel', 'resume', 'abandon'], required: true },
      source_task_id: { type: 'string', required: true }, target_id: { type: 'string' }, release_id: { type: 'string' }, request_id: { type: 'string' },
      preview_hash: { type: 'string' }, reconciliation_hash: { type: 'string' }, migration_recovered: { type: 'boolean' } },
    output: { schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
      render: (_args, value) => [{ type: 'text', text: value.text }] },
    async execute(args, exec) {
      if (!exec.agent) throw new Error('部署操作需要源任务所属会话。');
      const view = await service.view(args.source_task_id, exec.agent.id);
      if (args.action === 'status') return { text: JSON.stringify(view) };
      const release = args.release_id ? store.release(args.release_id) : undefined;
      const target = release?.target ?? view.targets.find(row => row.id === args.target_id);
      if (!target || !view.task.sourceSha256) throw new Error('请选择已保存的目标和有版本证据的源任务。');
      const result = await service.action({ action: args.action, sourceTaskId: view.task.id, ownerSession: view.task.ownerSession, cwd: view.task.cwd,
        workspace: view.task.workspace, sourceSha256: view.task.sourceSha256, targetId: target.id, targetRevision: target.revision,
        requestId: args.request_id ?? randomUUID(), ...(release ? { releaseId: release.id, releaseRevision: release.revision, jobId: release.jobId, jobRequestId: release.jobRequestId } : {}),
        ...(args.preview_hash ? { previewHash: args.preview_hash } : {}), ...(args.reconciliation_hash ? { reconciliationHash: args.reconciliation_hash } : {}),
        ...(args.migration_recovered ? { migrationRecovered: true } : {}) }, { exec });
      return { text: JSON.stringify(result) };
    } }));
  return service;
}
