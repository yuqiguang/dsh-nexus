/** Latest-host integration with local model/channel fixtures and actual OpenSSH file transfer and HTTP. */
import assert from 'node:assert/strict';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { LlmAdapter, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller';
import type { JobId } from '@deepseek-ai/dsh-jobs';
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy';
import { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval';
import { access, cp, readFile, readlink, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { installCoders } from '../src/coders/index.js';
import type { ClaudeQuery, ClaudeStreamMessage } from '../src/coders/claude.js';
import type { TaskRecord } from '../src/coders/types.js';
import { installDeployments, type DeploymentService } from '../src/deploy/index.js';
import { DeploymentStore } from '../src/deploy/store.js';
import { targetConfigSchema, type DeploymentActionInput, type DeploymentActionResult, type DeploymentRelease, type DeploymentTarget, type DeploymentTargetConfig } from '../src/deploy/types.js';
import { ChannelWork } from '../src/channels/work.js';
import { installBridge } from '../src/dsh/bridge.js';
import { isNativeMirror } from '../src/dsh/interaction.js';
import { sessionIdFor, type ChannelTransport, type InboundMessage } from '../src/channels/protocol.js';
import { sshFixture } from './ssh-fixture.js';
import { until, smokeTool } from './helpers.js';

export const name = 'nexus-deployment-smoke';
export const inject = ['llm', 'sessionController', 'sessions', 'sessionPersistence', 'tools', 'sandboxPolicy', 'sandbox', 'web', 'agents',
  'userQuestions', 'approval', 'jobs', 'storageDomain', 'systemPrompt'];
const owner = { channel: 'wechat' as const, accountId: 'wx-deployment-bot', ownerId: 'wx-deployment-owner' };
const sessionId = SessionId(sessionIdFor(owner.accountId, owner.ownerId, owner.ownerId, 'wechat'));
const inbound = (messageId: string, text: string): InboundMessage => ({ messageId, text, chatId: owner.ownerId, senderId: owner.ownerId, chatType: 'p2p' });
const toolText = (options: GenerateOptions, id: string) => options.messages.findLast(message => message.role === 'tool' && message.toolCallId === id)
  ?.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('') ?? '';
const exec = promisify(execFile);

class FixtureModel extends LlmAdapter {
  script?: { args: Record<string, unknown>; id: string; step: number };
  result?: DeploymentActionResult;
  calls = 0; waits = 0; errors: string[] = [];
  async resolveModel(provider: string, id: string): Promise<LlmResolvedModelInfo> {
    return { provider, id, name: 'Local SSH deployment fixture', context: { contextWindow: 128000 }, defaultMaxTokens: 2048 };
  }
  private *text(text: string): Iterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }; yield { type: 'finish', reason: { kind: 'stop' } };
  }
  private *call(id: string, name: string, args: Record<string, unknown>): Iterable<StreamChunk> {
    const block = { type: 'tool-call' as const, id: ToolCallId(id), name, arguments: JSON.stringify(args) };
    yield { type: 'block-start', index: 0, blockType: 'tool-call' };
    yield { type: 'tool-call-delta', index: 0, id: block.id, name, argumentsDelta: block.arguments };
    yield { type: 'block-end', index: 0, block }; yield { type: 'finish', reason: { kind: 'tool-calls' } };
  }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    try {
      options.signal?.throwIfAborted(); this.calls++;
      if (options.system?.includes('你是 DSH 的安全授权审核器')) { yield* this.text('{"safe":true,"reason":"本地示例夹具"}'); return; }
      if (!this.script) {
        const user = options.messages.findLast(message => message.role === 'user');
        const desktop = user?.source?.kind === 'user' && user.content.some(block => block.type === 'text' && block.text === '电脑普通聊天');
        yield* this.text(desktop ? '电脑聊天回复留在电脑。' : '部署任务进度已更新。'); return;
      }
      assert.ok(options.tools?.some(tool => tool.name === 'nexus_deploy'));
      const current = this.script, step = current.step;
      // Approval and job notices can open extra model steps while the requested tool is still pending.
      // Only advance when this request or its exact tool result is present; malformed results still fail below.
      const ready = step === 0
        ? options.messages.findLast(message => message.role === 'user')?.content.some(block => block.type === 'text' && block.text.includes(current.id))
        : options.messages.some(message => message.role === 'tool' && message.toolCallId === (step === 1 ? current.id : current.id + '-wait'));
      if (!ready) { yield* this.text('部署任务进度已更新。'); return; }
      current.step++;
      if (step === 0) yield* this.call(current.id, 'nexus_deploy', current.args);
      else if (step === 1) {
        this.result = JSON.parse(toolText(options, current.id));
        assert.equal(this.result!.ok, true, JSON.stringify(this.result)); assert.ok(this.result!.jobId);
        this.waits++;
        yield* this.call(current.id + '-wait', 'job_output', { job_id: this.result!.jobId, wait: true, timeout_ms: 30_000 });
      } else {
        assert.equal(step, 2); assert.match(toolText(options, current.id + '-wait'), /部署任务 rel-/);
        this.script = undefined; yield* this.text('已读取部署操作的实际结果。');
      }
    } catch (error) { this.errors.push(String((error as Error).stack ?? error)); throw error; }
  }
}

export async function apply(ctx: Context, config: { phase: number; workspace: string; triggerFile: string; reportFile: string }) {
  const model = new FixtureModel(), texts: string[] = [], failures: string[] = [], checks: string[] = [];
  const channelWork = await ChannelWork.open(ctx.storageDomain);
  ctx.effect(() => ctx.llm.registerAdapter(['nexus-fixture'], model));
  ctx.effect(() => ctx.jobs.events.subscribe({ owners: 'scope' }, event => channelWork.jobEvent(event)));
  ctx.on('agent/inbox/inserted', ({ agent, message }) => channelWork.noticeMessage(agent.id, message));
  ctx.on('tools/pre-execute', (call, next) => channelWork.withCall(call, next), { prepend: true });
  ctx.on('tools/execute', (call, next) => channelWork.withCall(call, next), { prepend: true });
  ctx.effect(() => () => channelWork.close());
  const approvals: { callId?: string; turnOpen: boolean }[] = [];
  ctx.on('approval/request', (request, next) => {
    if (!isNativeMirror(request) || !String(request.callId).startsWith('nexus-deploy-')) return next();
    const last = request.agent.session.snapshotEvents().findLast(event => event.type === 'turn/start' || event.type === 'turn/end');
    approvals.push({ callId: request.callId, turnOpen: last?.type === 'turn/start' });
    return Promise.resolve('allowed-once' as const);
  }, { prepend: true });
  const transport: ChannelTransport = { async start() {}, stop() {}, async sendFile() {}, async sendText(_chat, text) { texts.push(text); } };
  const bridge = installBridge(ctx, transport, owner, config.workspace, code => failures.push(code), undefined, { channelWork });
  let forceAsk = false;
  ctx.on('tools/pre-execute', async (call, next) => {
    const decision = await next();
    if (forceAsk && call.name === 'bash' && String(call.callId).startsWith('nexus-deploy-') && decision.kind === 'allow') {
      forceAsk = false; return { kind: 'ask' as const, reason: 'Actual native approval for the local deployment fixture.' };
    }
    return decision;
  }, { prepend: true });
  let running = false;
  const timer = setInterval(() => { void access(config.triggerFile).then(() => {
    if (running) return; running = true; clearInterval(timer);
    void run().catch(async error => {
      await writeFile(config.reportFile, JSON.stringify({ passed: false, error: String((error as Error).stack ?? error), failures, modelErrors: model.errors,
        texts, checks, turns: ctx.agents.get(sessionId)?.session.snapshotEvents().filter(event => event.type === 'turn/end').map(event => event.data.reason) }));
    });
  }).catch(() => {}); }, 100);
  ctx.effect(() => () => clearInterval(timer));

  async function run() {
    const remote = await sshFixture(); ctx.effect(() => () => remote.close());
    await cp(fileURLToPath(new URL('../../examples/static-ssh/', import.meta.url)), config.workspace, { recursive: true });
    await exec(process.execPath, ['scripts/setup.mjs'], { cwd: config.workspace });
    await exec('git', ['init', '-q', config.workspace]); await exec('git', ['-C', config.workspace, 'add', '.']);
    await exec('git', ['-C', config.workspace, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'example']);
    await ctx.sessionController.create({ sessionId, cwd: config.workspace });
    const resolved = await ctx.sessionController.resolveAgent(sessionId); if ('error' in resolved) throw resolved.error;
    const agent = resolved.agent; setSandboxMode(agent.session, 'danger-full-access'); setApprovalPolicy(agent.session, 'ask');
    const query: ClaudeQuery = ({ prompt, options }) => (async function* (): AsyncIterable<ClaudeStreamMessage> {
      assert.equal(options.cwd, config.workspace); await writeFile(join(options.cwd!, 'src/message.txt'), prompt.startsWith('version two') ? 'version two\n' : 'version one\n');
      yield { type: 'system', subtype: 'init', session_id: `claude-deploy-${randomUUID()}` };
      yield { type: 'result', subtype: 'success', result: 'Example source updated.' };
    })();
    const coders = await installCoders(ctx, { roots: [config.workspace], query, web: () => ctx.web, channelWork });
    const deployments = await installDeployments(ctx, { source: ctx.nexusCoderTasks, channelWork });
    // The real UI starts a model turn before dispatch. Its header supplies the reviewer's selected model.
    await ctx.sessionController.prompt({ sessionId, requestId: `initialize-${randomUUID()}` as SessionRequestId, mode: 'queue',
      content: [{ type: 'text', text: '初始化本地示例会话' }] }, new AbortController().signal);
    await agent.whenIdle();
    const base = targetConfigSchema.parse(JSON.parse(await readFile(join(config.workspace, 'target.example.json'), 'utf8')));
    let target: DeploymentTarget;
    const targetId = `dt-${randomUUID()}`;
    async function source(version: string) {
      await agent.whenIdle();
      const outcome = await agent.runMaintenance(signal => smokeTool(ctx, { agent, signal, callId: ToolCallId(`source-${randomUUID()}`), name: 'coder_task',
        arguments: { coder: 'claude', description: version, verify: 'node scripts/check.mjs', outputs: ['src/message.txt'] } }));
      assert.equal(outcome.isError, false, JSON.stringify(outcome.content));
      const id = (outcome.value as { task_id: string }).task_id;
      const task = coders.get(id)!; await ctx.jobs.wait(task.jobId! as JobId, 30_000, sessionId);
      await until(() => !['queued', 'running', 'verifying'].includes(coders.get(id)?.status ?? ''), 'source task did not settle', 30_000); await agent.whenIdle(); await bridge.drain();
      const done = coders.get(id)!; assert.equal(done.status, 'completed', JSON.stringify({ status: done.status, decisions: done.decisions, result: done.result }));
      assert.equal(done.result?.verifyOk, true); assert.equal(done.result?.verification, 'passed'); assert.ok(done.result?.revision);
      return done;
    }
    async function save(task: TaskRecord, changes: Partial<DeploymentTargetConfig> = {}) {
      await deployments.handle('save-target', { sourceTaskId: task.id, ownerSession: task.ownerSession, cwd: task.cwd, workspace: task.workspace,
        targetId, targetRevision: target?.revision ?? 0, config: { ...base, sshHost: 'nexus-deploy-fixture', sshUser: 'nexus-fixture', sshPort: remote.port,
          sshConfigFile: remote.configFile, remoteRoot: remote.remoteRoot, healthCommand: `NEXUS_HEALTH_URL='${remote.healthUrl}' sh scripts/remote/health.sh`, ...changes } });
      target = deployments.store.target(targetId)!; return target;
    }
    function input(task: TaskRecord, action: DeploymentActionInput['action'], id?: string): DeploymentActionInput {
      const release = id ? deployments.store.release(id)! : undefined;
      return { action, requestId: randomUUID(), sourceTaskId: release?.sourceTaskId ?? task.id, ownerSession: task.ownerSession, cwd: task.cwd, workspace: task.workspace!,
        sourceSha256: release?.sourceRevision.sha256 ?? task.result!.revision!.sha256, targetId, targetRevision: release?.target.revision ?? target.revision,
        ...(release ? { releaseId: release.id, releaseRevision: release.revision, jobId: release.jobId, jobRequestId: release.jobRequestId,
          previewHash: release.previewHash, reconciliationHash: release.reconciliation?.hash } : {}) };
    }
    async function complete(result: DeploymentActionResult) {
      assert.equal(result.ok, true, JSON.stringify(result)); assert.ok(result.jobId); assert.ok(result.releaseId);
      await until(() => !['running', 'stopping'].includes(ctx.jobs.get(result.jobId! as JobId, sessionId).status), 'deployment job did not settle', 45_000);
      await agent.whenIdle(); await bridge.drain(); return deployments.store.release(result.releaseId!)!;
    }
    async function action(task: TaskRecord, name: DeploymentActionInput['action'], id?: string) { return complete(await deployments.action(input(task, name, id))); }
    async function phone(task: TaskRecord, name: 'prepare' | 'publish', id?: string) {
      const release = id ? deployments.store.release(id)! : undefined;
      model.result = undefined; model.script = { id: `phone-${randomUUID()}`, step: 0, args: { action: name, source_task_id: task.id, target_id: targetId,
        request_id: randomUUID(), ...(release ? { release_id: id, preview_hash: release.previewHash } : {}) } };
      const before = texts.filter(text => text.startsWith('需要你补充信息')).length;
      await bridge.receive(inbound(`request-${randomUUID()}`, `手机${name}项目 ${model.script.id}`));
      if (name === 'publish') {
        await until(() => texts.filter(text => text.startsWith('需要你补充信息')).length > before, 'native publish confirmation missing', 10_000);
        const prompt = texts.filter(text => text.startsWith('需要你补充信息')).at(-1)!; assert.match(prompt, /发布此预览/);
        await bridge.receive(inbound(`answer-${randomUUID()}`, '回答 1'));
      }
      await agent.whenIdle(); await bridge.drain(); assert.equal(model.script, undefined, JSON.stringify(model.errors));
      return complete(model.result!);
    }
    const firstSource = await source('version one'); await save(firstSource);
    const first = await phone(firstSource, 'prepare'); assert.equal(first.phase, 'ready', first.message); assert.equal(first.remoteStarted, false); assert.equal(first.origin, 'channel');
    assert.equal(first.expectedCurrent, null); assert.equal(remote.uploads.length, 0); assert.ok(first.previewHash);
    checks.push('native_source_task_independent_verification_and_revision', 'prepare_builds_and_probes_without_remote_upload', 'phone_prepare_binds_release_origin', 'same_turn_job_output_wait_has_no_idle_deadlock');
    const beforeDesktop = texts.length;
    await ctx.sessionController.prompt({ sessionId, requestId: `desktop-${randomUUID()}` as SessionRequestId, mode: 'queue', content: [{ type: 'text', text: '电脑普通聊天' }] }, new AbortController().signal);
    await agent.whenIdle(); await bridge.drain(); assert.equal(texts.length, beforeDesktop); assert.equal(deployments.store.release(first.id)!.origin, 'channel');
    checks.push('later_desktop_chat_stays_local_without_changing_release_origin');
    forceAsk = true;
    const publish = input(firstSource, 'publish', first.id), [accepted, duplicate] = await Promise.all([deployments.action(publish), deployments.action(publish)]);
    assert.deepEqual(accepted, duplicate); const published = await complete(accepted); assert.equal(published.phase, 'completed', published.message);
    assert.equal(remote.uploads.length, first.artifacts.length); assert.match(await fetch(remote.healthUrl).then(response => response.text()), /version one/);
    assert.equal(await readlink(join(remote.remoteRoot, 'current')), join(remote.remoteRoot, 'releases', first.id));
    assert.ok(approvals.length > 0); assert.ok(approvals.every(row => row.turnOpen)); assert.ok(texts.length > beforeDesktop);
    checks.push('task_page_publish_uses_original_owner_and_once_only_job', 'native_approval_is_turn_enclosed_and_preserves_channel_origin', 'actual_ssh_upload_checksum_activation_and_http_health_v1');
    const secondSource = await source('version two');
    const second = await phone(secondSource, 'prepare'); assert.equal(second.expectedCurrent?.releaseId, first.id);
    const secondPublished = await phone(secondSource, 'publish', second.id); assert.equal(secondPublished.phase, 'completed', secondPublished.message);
    assert.match(await fetch(remote.healthUrl).then(response => response.text()), /version two/);
    const rollback = await action(secondSource, 'rollback', second.id); assert.equal(rollback.phase, 'completed', rollback.message); assert.equal(rollback.rollbackTarget?.releaseId, first.id);
    assert.equal(await readlink(join(remote.remoteRoot, 'current')), join(remote.remoteRoot, 'releases', first.id)); assert.match(await fetch(remote.healthUrl).then(response => response.text()), /version one/);
    checks.push('second_release_pins_actual_previous_version', 'model_publish_requires_original_native_question', 'rollback_restores_previous_application_and_rechecks_http');
    const cancelMarker = join(remote.root, 'cancel-process.json');
    await save(secondSource, { buildCommand: `node -e 'require("node:fs").writeFileSync(${JSON.stringify(cancelMarker)},JSON.stringify(process.pid));setTimeout(()=>{},120000)'` });
    const preparing = await deployments.action(input(secondSource, 'prepare')); assert.equal(preparing.ok, true);
    await until(() => access(cancelMarker).then(() => true, () => false), 'cancellable native build did not start', 10_000);
    const childPid = JSON.parse(await readFile(cancelMarker, 'utf8')) as number;
    const cancelled = await deployments.action(input(secondSource, 'cancel', preparing.releaseId)); assert.equal(cancelled.ok, true);
    const cancelledRecord = await complete(preparing); assert.equal(cancelledRecord.phase, 'cancelled', cancelledRecord.message); assert.equal(cancelledRecord.remoteStarted, false);
    assert.throws(() => process.kill(childPid, 0)); checks.push('cancel_drains_exact_native_build_process_without_remote_mutation');
    await save(secondSource, { deployCommand: 'printf success; exit 7' });
    const failureReady = await action(secondSource, 'prepare'), failed = await action(secondSource, 'publish', failureReady.id);
    assert.equal(failed.phase, 'failed', failed.message); assert.equal(failed.steps.find(step => step.name === 'deploy')?.exitCode, 7);
    assert.equal(await readlink(join(remote.remoteRoot, 'current')), join(remote.remoteRoot, 'releases', first.id));
    const inspectedFailure = await action(secondSource, 'reconcile', failed.id); assert.equal(inspectedFailure.reconciliation?.active?.releaseId, first.id);
    const abandoned = await action(secondSource, 'abandon', failed.id); assert.equal(abandoned.phase, 'cancelled', abandoned.message); await assert.rejects(access(join(remote.remoteRoot, '.nexus-lock')));
    checks.push('nonzero_deploy_cannot_be_hidden_by_success_text', 'failed_release_preserves_previous_site', 'reconcile_then_abandon_only_releases_owned_lock');
    const dropMarker = `lost-health-${randomUUID()}`;
    await save(secondSource, { healthCommand: `NEXUS_HEALTH_URL='${remote.healthUrl}' sh scripts/remote/health.sh && printf '${dropMarker}\\n'` });
    const lossReady = await action(secondSource, 'prepare'); remote.dropAfter(dropMarker);
    const lost = await action(secondSource, 'publish', lossReady.id); assert.equal(lost.phase, 'unconfirmed', lost.message);
    assert.equal(lost.steps.find(step => step.name === 'health')?.exitCode, 255);
    await writeFile(join(remote.remoteRoot, 'public/index.html'), 'unhealthy fixture content');
    const unhealthy = await action(secondSource, 'reconcile', lost.id); assert.equal(unhealthy.reconciliation?.health, 'failed');
    const refusedRecovery = await action(secondSource, 'resume', lost.id); assert.equal(refusedRecovery.phase, 'unconfirmed');
    assert.match(refusedRecovery.message, /最近一次健康核对/); assert.ok(await readFile(join(remote.remoteRoot, '.nexus-lock/owner'), 'utf8'));
    await cp(join(remote.remoteRoot, 'releases', lost.id, 'dist/index.html'), join(remote.remoteRoot, 'public/index.html'));
    checks.push('historical_health_marker_cannot_hide_current_unhealthy_application');
    const reconciled = await action(secondSource, 'reconcile', lost.id); assert.ok(reconciled.reconciliation?.done.includes('health'));
    assert.equal(reconciled.reconciliation?.lock, `${lost.id}:${lost.previewHash}`);
    const scripts = ['sh scripts/remote/deploy.sh', 'sh scripts/remote/start.sh', 'sh scripts/remote/health.sh'];
    const beforeResume = scripts.map(script => remote.commands.filter(command => command.includes(script)).length);
    const resumed = await action(secondSource, 'resume', lost.id); assert.equal(resumed.phase, 'completed', resumed.message);
    assert.deepEqual(scripts.map(script => remote.commands.filter(command => command.includes(script)).length), beforeResume);
    assert.equal(await readlink(join(remote.remoteRoot, 'current')), join(remote.remoteRoot, 'releases', lost.id)); assert.match(await fetch(remote.healthUrl).then(response => response.text()), /version two/);
    checks.push('ssh_result_loss_is_unconfirmed_even_after_remote_health_passes', 'reconciliation_verifies_release_identity_and_remote_step_markers', 'resume_only_unlocks_without_repeating_deploy_start_or_health', 'online_version_is_checked_again_after_recovery');
    assert.equal(model.waits, 3); assert.deepEqual(failures, []); assert.deepEqual(model.errors, []); assert.deepEqual(remote.errors, []);
    const receipt = deployments.receipt({ sourceTaskId: firstSource.id, ownerSession: sessionId, requestId: publish.requestId }); assert.equal(receipt.jobId, accepted.jobId);
    await bridge.close(); await deployments.close();
    const reopened = await DeploymentStore.open(ctx.storageDomain);
    try {
      assert.equal(reopened.release(first.id)!.origin, 'channel'); assert.equal(reopened.release(lost.id)!.phase, 'completed');
      assert.equal(reopened.operation(publish.requestId)!.result!.jobId, accepted.jobId);
      assert.equal(reopened.online(config.workspace).find(row => row.targetRevision === target.revision)?.current?.releaseId, lost.id);
    } finally { await reopened.close(); }
    checks.push('native_storage_persists_release_origin_receipt_and_current_version');
    await writeFile(config.reportFile, JSON.stringify({ passed: true, phase: config.phase, sessionId, modelCalls: model.calls, checks,
      deployment: { ssh: 'loopback ssh2 fixture with real OpenSSH clients', transferProtocols: [...remote.protocols], http: 'local HTTP fixture representing an existing static site', releases: 2,
        rollback: true, cancelledBuild: true, nonzeroExit: 7, lostResult: 255, resumedWithoutReplay: true, productionServer: false } }, null, 2));
  }
}
