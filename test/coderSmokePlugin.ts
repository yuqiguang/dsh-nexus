import { ChannelWork } from '../src/channels/work.js';
import type { TaskSummary } from '../src/coders/presentation.js';
import { localCheck } from '../src/coders/local-check.js';
import { nativeSafetyReviewer, reviewEnvelope } from '../src/coders/review.js';
import { normalizeClaudeRequest } from '../src/coders/normalize.js';
import { CoderStore } from '../src/coders/store.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
/** A coder task dispatched from a channel: the fake Claude asks, the user answers from WeChat, the job wakes the agent, the report reaches the channel. */
import assert from 'node:assert/strict';
import type { Context } from '@deepseek-ai/cordis';
import { LlmAdapter, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import { access, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import WorktreeService from '@deepseek-ai/dsh-experimental-worktree';
import { installCoders, type TaskDetailView } from '../src/coders/index.js';
import type { TaskActionResult } from '../src/coders/controls.js';
import type { ClaudeQuery, ClaudeStreamMessage } from '../src/coders/claude.js';
import { installBridge } from '../src/dsh/bridge.js';
import { sessionIdFor, type ChannelTransport, type InboundMessage } from '../src/channels/protocol.js';
import { until, smokeTool } from './helpers.js';
import { inspectSession } from '../src/dsh/history.js';
import { sessionDirectory } from '../src/dsh/working-directory.js';

export const name = 'nexus-coder-smoke';
export const inject = ['llm', 'sessionController', 'sessions', 'sessionPersistence', 'tools', 'sandboxPolicy', 'sandbox', 'web', 'agents', 'userQuestions',
  'jobs', 'storageDomain', 'systemPrompt'];
const owner = { channel: 'wechat' as const, accountId: 'wx-coder-bot', ownerId: 'wx-coder-owner' };
const sessionId = SessionId(sessionIdFor(owner.accountId, owner.ownerId, owner.ownerId, 'wechat'));
const inbound = (messageId: string, text: string): InboundMessage => ({ messageId, text,
  chatId: owner.ownerId, senderId: owner.ownerId, chatType: 'p2p' });

function toolResultText(options: GenerateOptions, callId: string): string {
  const result = options.messages.find(message => message.role === 'tool' && message.toolCallId === callId);
  assert.ok(result, `tool result ${callId} missing`);
  return result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('');
}

class FixtureModel extends LlmAdapter {
  calls = 0;
  jobId = '';
  briefId = '';
  coderCwd = '';
  async resolveModel(provider: string, id: string): Promise<LlmResolvedModelInfo> {
    return { provider, id, name: 'Local coder fixture', context: { contextWindow: 128000 }, defaultMaxTokens: 2048 };
  }
  private *toolCall(id: string, name: string, args: Record<string, unknown>): Iterable<StreamChunk> {
    const block = { type: 'tool-call' as const, id: ToolCallId(id), name, arguments: JSON.stringify(args) };
    yield { type: 'block-start', index: 0, blockType: 'tool-call' };
    yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments };
    yield { type: 'block-end', index: 0, block };
    yield { type: 'finish', reason: { kind: 'tool-calls' } };
  }
  private *text(text: string): Iterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
  emptyReviewNext = false;
  nativeJobReplies = false;
  nativeJobCalls = 0;
  taskPageReplies = false;
  errors: string[] = [];
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    try { yield* this.script(options); }
    catch (error) { this.errors.push(String((error as Error)?.stack ?? error)); throw error; }
  }
  private async *script(options: GenerateOptions): AsyncIterable<StreamChunk> {
    options.signal?.throwIfAborted();
    if (options.system?.includes('你是 DSH 的安全授权审核器')) {
      assert.deepEqual(options.tools, []);
      if (this.emptyReviewNext) {
        this.emptyReviewNext = false;
        yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 2048, reasoningTokens: 2048 } };
        yield { type: 'finish', reason: { kind: 'max-tokens' } };
        return;
      }
      yield* this.text('{"safe":true,"reason":"本次仅读取项目文档"}');
      return;
    }
    assert.ok(options.tools?.some(tool => tool.name === 'coder_task'), `coder_task missing from ${options.tools?.map(tool => tool.name).join(',')}`);
    assert.ok(options.tools?.some(tool => tool.name === 'job_output'), 'job_output missing');
    assert.ok(options.tools?.some(tool => tool.name === 'coder_rules'), 'coder_rules missing');
    // DSH projects the assembled system prompt into the message history, so look at both places.
    const prompt = [options.system ?? '', ...options.messages.flatMap(message => message.content.flatMap(block =>
      block.type === 'text' ? [block.text] : []))].join('\n');
    assert.match(prompt, /用 coder_task[^\n]*本机编码工具/, 'system prompt must describe coder_task');
    if (this.taskPageReplies) {
      const latest = options.messages.findLast(message => message.role === 'user');
      const notice = latest?.source?.kind !== 'user' && latest?.content.some(block => block.type === 'text' && block.text.includes('background job '));
      yield* this.text(notice ? '任务页后台工作已结束。' : '电脑查看进度的回复。');
      return;
    }
    if (this.nativeJobReplies) {
      const step = this.nativeJobCalls++;
      if (step === 0) {
        assert.ok(options.messages.some(message => message.role === 'user' && message.content.some(block =>
          block.type === 'text' && block.text.includes('运行本地后台任务'))));
        yield* this.toolCall('smoke-native-background', 'bash', { command: 'node background-fixture.cjs',
          description: 'Local background lifecycle fixture', run_in_background: true });
      } else if (step === 1) {
        assert.match(toolResultText(options, 'smoke-native-background'), /started background job bash-/);
        yield* this.text('本地后台任务已启动。');
      } else {
        assert.equal(step, 2);
        assert.ok(options.messages.some(message => message.role === 'user' && message.source?.kind !== 'user' &&
          message.content.some(block => block.type === 'text' && block.text.includes('background job bash-'))));
        yield* this.text('原生后台命令已结束。');
      }
      return;
    }
    const step = this.calls++;
    if (step === 0) {
      yield* this.toolCall('brief', 'coder_brief', { action: 'save', objective: '检查目录并准备后续工作', constraints: '不修改已有文件', acceptance: ['目录检查通过', '后续业务验收'] });
    } else if (step === 1) {
      const match = /cb-[a-f0-9]+/.exec(toolResultText(options, 'brief'));
      assert.ok(match); this.briefId = match[0];
      yield* this.toolCall('plan', 'coder_brief', { action: 'plan', brief_id: this.briefId, revision: 1, steps: [
        { id: 'inspect', description: '列出目录内容并报告', acceptance_ids: ['a1'], depends_on: [], verify: 'true', outputs: ['README.md'],
          acceptance_checks: [{ criterion: 'a1', commands: ['true'], files: ['README.md'] }] },
        { id: 'business', description: '后续业务验收', acceptance_ids: ['a2'], depends_on: ['inspect'], verify: 'true' },
      ] });
    } else if (step === 2) {
      assert.match(toolResultText(options, 'plan'), /步骤计划/);
      yield* this.toolCall('dispatch', 'coder_task', { coder: 'claude', verify_network: 'ask', brief_id: this.briefId, brief_revision: 2, plan_step: 'inspect' });
    } else if (step === 3) {
      const text = toolResultText(options, 'dispatch');
      assert.ok(text.includes(`实际项目目录：${this.coderCwd}`));
      const match = /后台 job ([^，\s]+)，/.exec(text);
      assert.ok(match, text);
      this.jobId = match[1]!;
      yield* this.text('任务已交给 Claude Code 在后台执行，完成后我再汇报。');
    } else if (step === 4) {
      const notice = options.messages.find(message => message.role === 'user' && message.source?.kind !== 'user' && message.content.some(block =>
        block.type === 'text' && block.text.includes(`background job ${this.jobId}`) && block.text.includes('coder:')));
      assert.ok(notice, 'job completion notice must reach the model');
      yield* this.toolCall('read', 'job_output', { job_id: this.jobId });
    } else if (step === 5) {
      yield* this.toolCall('brief-report', 'coder_brief', { action: 'get', brief_id: this.briefId });
    } else if (step === 6) {
      const coverage = toolResultText(options, 'brief-report');
      assert.match(coverage, /a1：目录检查通过 — 本项独立检查通过，人工验收可选/);
      assert.match(coverage, /a2：后续业务验收 — 尚未安排/);
      const report = toolResultText(options, 'read');
      assert.match(report, /编码任务 ct-[0-9a-f]{8} 执行结束/);
      assert.match(report, /Claude Code 的结果（编码工具自述）：\n目录里有 1 个文件。/);
      assert.match(report, /验证命令 true：通过/);
      assert.match(report, /升级给用户 1 次，硬规则自动拒绝 1 次，习惯规则自动决定 0 次，DSH 自动审核 2 次，常规操作自动放行 2 次。/);
      assert.match(report, /\[硬规则·拒绝\] Bash: cat ~\/.ssh\/id_rsa — 命令涉及凭据或密钥文件/);
      assert.match(report, /\[用户·允许\] Claude wants to run git push — git push/);
      assert.match(report, /\[DSH 审核·允许\] Claude wants to run ls -la/, 'standard command review must be recorded');
      assert.match(report, /\[status: completed\]/);
      yield* this.toolCall('optional-review', 'coder_brief', { action: 'review', brief_id: this.briefId, revision: 2, criterion: 'a1' });
    } else {
      assert.equal(step, 7);
      const delivery = toolResultText(options, 'optional-review');
      assert.match(delivery, /人工验收可选，未要求/);
      assert.match(delivery, /尚未完成全部检查/);
      assert.doesNotMatch(delivery, /等待用户要求的人工验收/);
      yield* this.text('Claude Code 已完成：目录里有 1 个文件，验证通过。它想读取 SSH 私钥被监工拒绝，ls 自动放行，git push 由你批准。');
    }
  }
}

export async function apply(ctx: Context, config: { phase: number; workspace: string; triggerFile: string; reportFile: string }): Promise<void> {
  const channelWork = await ChannelWork.open(ctx.storageDomain);
  ctx.effect(() => ctx.jobs.events.subscribe({ owners: 'scope' }, event => channelWork.jobEvent(event)));
  ctx.on('agent/inbox/inserted', ({ agent, message }) => channelWork.noticeMessage(agent.id, message));
  ctx.effect(() => () => channelWork.close());
  let nativeTaskQuestions = 0;
  const model = new FixtureModel();
  ctx.effect(() => ctx.llm.registerAdapter(['nexus-fixture'], model));
  const texts: string[] = [];
  const failures: string[] = [];
  const claude = { started: 0, decisions: [] as string[], releaseGate: () => {}, gate: Promise.resolve(), pageGate: undefined as Promise<void> | undefined, pageWaiting: false };
  claude.gate = new Promise<void>(resolve => { claude.releaseGate = resolve; });
  const transport: ChannelTransport = { async start() {}, stop() {}, async sendFile() {},
    async sendText(_chatId, text) { texts.push(text); } };
  const bridge = installBridge(ctx, transport, owner, config.workspace, code => failures.push(code), undefined, { channelWork });
  ctx.on('user-questions/request', (request, next) => {
    if (request.agent && channelWork.questionOrigin(request.questions, request.agent.id)) nativeTaskQuestions++;
    return next();
  }, { prepend: true });
  ctx.on('tools/pre-execute', (exec, next) => channelWork.withCall(exec, next), { prepend: true });
  ctx.on('tools/execute', (exec, next) => channelWork.withCall(exec, next), { prepend: true });
  // The fake Claude only asks after the dispatching turn has ended, so escalation must find the idle agent on its own.
  const query: ClaudeQuery = ({ prompt, options }) => (async function* (): AsyncIterable<ClaudeStreamMessage> {
    claude.started++;
    if (options.cwd?.includes('nexus-diagnostic-')) {
      if (options.resume) assert.equal(options.resume, 'claude-diagnostic-session');
      yield { type: 'system', subtype: 'init', session_id: 'claude-diagnostic-session' };
      const input = JSON.parse(await readFile(join(options.cwd, 'input.json'), 'utf8'));
      const content = JSON.stringify({ nonce: input.nonce, sum: input.values.reduce((a: number, b: number) => a + b, 0) });
      assert.equal((await options.canUseTool('Write', { file_path: join(options.cwd, 'result.json'), content }, { signal: options.abortController.signal })).behavior, 'allow');
      await writeFile(join(options.cwd, 'result.json'), content);
      assert.equal((await options.canUseTool('Bash', { command: 'node exercise.cjs' }, { signal: options.abortController.signal })).behavior, 'allow');
      await promisify(execFile)(process.execPath, ['exercise.cjs'], { cwd: options.cwd });
      yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'diagnostic-write', name: 'Write', input: { file_path: join(options.cwd, 'result.json'), content } },
        { type: 'tool_use', id: 'diagnostic-command', name: 'Bash', input: { command: 'node exercise.cjs' } }] } };
      yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'diagnostic-write', content: 'written' }, { type: 'tool_result', tool_use_id: 'diagnostic-command', content: 'done' }] } };
      yield { type: 'result', subtype: 'success', result: 'diagnostic complete' };
      return;
    }
    if (prompt.startsWith('工作树目录验收')) {
      assert.notEqual(options.cwd, model.coderCwd);
      await writeFile(join(options.cwd!, 'isolated-result.txt'), 'worktree only');
      yield { type: 'system', subtype: 'init', session_id: 'claude-worktree-session' };
      yield { type: 'result', subtype: 'success', result: '隔离目录已核对。' };
      return;
    }
    assert.ok(options.resume ? prompt.includes('不要重复已成功') || prompt.includes('[本次续接说明]') : prompt.startsWith('列出目录内容并报告'));
    assert.match(prompt, /nexus_web/);
    assert.equal(options.cwd, model.coderCwd);
    yield { type: 'system', subtype: 'init', session_id: 'claude-smoke-session' };
    if (options.resume) {
      assert.equal(options.resume, 'claude-smoke-session');
      if (claude.pageGate) { assert.match(prompt, /继续核对原目录/); claude.pageWaiting = true; await claude.pageGate; }
      yield { type: 'result', subtype: 'success', result: '目录里有 1 个文件。' };
      return;
    }
    await claude.gate;
    // A credential read is denied by the hard rules without asking anyone.
    const secret = await options.canUseTool('Bash', { command: 'cat ~/.ssh/id_rsa' }, { signal: options.abortController.signal });
    claude.decisions.push(secret.behavior);
    assert.equal(secret.behavior, 'deny');
    // A routine command is allowed without asking anyone.
    yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls -la' } }] } };
    const ls = await options.canUseTool('Bash', { command: 'ls -la' }, { signal: options.abortController.signal, title: 'Claude wants to run ls -la' });
    claude.decisions.push(ls.behavior);
    assert.equal(ls.behavior, 'allow');
    // A push is escalated by the hard rules and waits for the user.
    yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'git push origin main' } }] } };
    const push = await options.canUseTool('Bash', { command: 'git push origin main' }, { signal: options.abortController.signal, title: 'Claude wants to run git push' });
    claude.decisions.push(push.behavior);
    assert.equal(push.behavior, 'allow');
    yield { type: 'assistant', message: { content: [{ type: 'text', text: '看了一下目录。' }] } };
    const mcp = options.mcpServers?.nexus_web;
    assert.ok(mcp, 'the task must receive its own DSH research connection');
    const client = new Client({ name: 'coder-fixture', version: '1' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(mcp.url), { requestInit: { headers: mcp.headers } }));
      assert.match(JSON.stringify(await client.callTool({ name: 'search', arguments: { query: 'fixture docs' } })), /fixture source/);
      assert.match(JSON.stringify(await client.callTool({ name: 'fetch', arguments: { url: 'https://example.com' } })), /fixture page/);
    } finally { await client.close(); }
    yield { type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 1, retry_delay_ms: 0, error_status: 503, error: 'server_error' };
    yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['provider unavailable'] };
  })();
  let running = false;
  const timer = setInterval(() => {
    void access(config.triggerFile).then(() => {
      if (running) return;
      running = true;
      clearInterval(timer);
      void run().catch(async error => {
        const agent = ctx.agents.get(sessionId);
        const ends = agent?.session.snapshotEvents().filter(event => event.type === 'turn/end').map(event => event.data.reason) ?? [];
        await writeFile(config.reportFile, JSON.stringify({ passed: false, error: String(error?.stack ?? error), failures, texts,
          modelErrors: model.errors, turnEnds: ends }));
      });
    }).catch(() => {});
  }, 100);
  ctx.effect(() => () => clearInterval(timer));

  async function run() {
    model.coderCwd = config.workspace;
    await writeFile(join(model.coderCwd, 'README.md'), 'smoke\n');
    ctx.web.registerSearchProvider({ id: 'nexus-research-fixture', available: () => true, async search() { return { sources: [{ url: 'https://example.com', title: 'fixture source' }], truncated: false }; } });
    ctx.web.registerFetchProvider({ id: 'nexus-research-fixture', available: () => true, async fetch({ url }) { return { url, statusCode: 200, body: { kind: 'text', content: 'fixture page' }, truncated: false }; } });
    let readTask: ((method: string, payload: unknown) => Promise<unknown>) | undefined;
    const store = await installCoders(ctx, { roots: [join(config.workspace, 'channel-default')], query, web: () => ctx.web, channelWork,
      registerRpc: (family, _methods, handle) => { if (family === 'nexus-coder-tasks') readTask = handle; } });
    await bridge.receive(inbound('dispatch', '帮我看看这个目录里有什么。'));
    const agent = ctx.agents.get(sessionId)!;
    await agent.whenIdle();
    await bridge.drain();
    assert.equal(model.calls, 4);
    assert.ok(texts.includes('任务已交给 Claude Code 在后台执行，完成后我再汇报。'));
    await until(() => store.list().some(task => task.coderSessionId === 'claude-smoke-session'), 'queued coder did not start its native session', 10_000);
    assert.equal(claude.started, 1);
    const [task] = store.list();
    assert.ok(task);
    const blocked = await smokeTool(ctx, { name: 'write', arguments: { file_path: join(task.cwd, 'blocked-direct.txt'), content: 'must not be written' },
      agent, callId: ToolCallId('smoke-conflicting-write'), signal: new AbortController().signal });
    assert.equal(blocked.isError, true);
    assert.match(JSON.stringify(blocked.content), /工作区正在执行/);
    const readable = await smokeTool(ctx, { name: 'read', arguments: { file_path: join(task.cwd, 'README.md') },
      agent, callId: ToolCallId('smoke-read-during-coder'), signal: new AbortController().signal });
    assert.equal(readable.isError, false, 'native reads remain usable during coder work');
    assert.equal(task.status, 'running');
    assert.equal(channelWork.isRemote(task.id, sessionId), true, 'native dispatch records channel provenance');
    assert.equal(channelWork.get(task.id)?.jobId, task.jobId);
    assert.equal(task.coderSessionId, 'claude-smoke-session');
    await bridge.receive(inbound('status-running', '状态'));
    assert.match(texts.at(-1)!, /已完成/);
    claude.releaseGate();
    // The routine command performs native model review before the push can ask the user.
    // Give that review its own bounded wait instead of spending the question delivery budget on it.
    await until(() => claude.decisions.length === 2, 'routine command review did not finish', 30_000);
    const prompts = () => texts.filter(text => text.startsWith('需要你补充信息'));
    await until(() => prompts().length === 1, 'coder escalation not presented', 10_000);
    const prompt = prompts()[0]!;
    assert.match(prompt, /编码任务 ct-[0-9a-f]{8}/);
    assert.match(prompt, /Claude Code 请求：Claude wants to run git push/);
    assert.match(prompt, /1\. 允许/);
    assert.match(prompt, /2\. 拒绝/);
    assert.doesNotMatch(prompt, /允许并记住/);
    assert.equal(store.get(task.id)!.status, 'waiting-user');
    assert.equal(store.get(task.id)!.pending?.summary, 'Claude wants to run git push');
    assert.ok(readTask);
    const waitingDetail = await readTask('get', { id: task.id }) as TaskDetailView;
    assert.match(waitingDetail.recovery!.nextStep, /旧消息中的审批回复不能用于新的请求/);
    assert.deepEqual(claude.decisions, ['deny', 'allow']);
    // The second step fell inside the throttle window; it is written when the window closes.
    await until(() => store.get(task.id)!.trace?.some(step => step.text === '等待用户：Claude wants to run git push') === true,
      'steps not recorded while waiting', 5_000);
    assert.deepEqual(store.get(task.id)!.trace!.map(step => step.text).filter(text => !text.startsWith('DSH ')), ['监工拒绝：Bash: cat ~/.ssh/id_rsa（命令涉及凭据或密钥文件：~/.ssh/id_rsa）',
      '执行：ls -la', '执行：git push origin main', '等待用户：Claude wants to run git push']);
    await bridge.receive(inbound('status-waiting', '状态'));
    assert.match(texts.at(-1)!, /等待你的回答/);
    await bridge.receive({ ...inbound('foreign', '回答 1'), senderId: 'stranger' });
    assert.deepEqual(claude.decisions, ['deny', 'allow']);
    await bridge.receive(inbound('answer', '回答 1'));
    await until(() => claude.decisions.length === 3, 'allow did not reach the fake Claude', 10_000);
    assert.deepEqual(store.rules(), []);
    await until(() => model.calls === 8, 'job completion did not wake the idle agent', 60_000);
    await agent.whenIdle();
    await bridge.drain();
    const done = store.get(task.id)!;
    // The job's own panel reads the ring without the model cursor: every step is there on the observer-only channel.
    const panel = ctx.jobs.readAt(done.jobId! as Parameters<typeof ctx.jobs.readAt>[0], 0, sessionId);
    const panelText = panel.chunks.map(chunk => chunk.text).join('');
    assert.ok(panel.chunks.length > 0 && panel.chunks.every(chunk => chunk.channel === 'log'), JSON.stringify(panel.chunks.map(chunk => chunk.channel)));
    for (const line of [`Claude Code 编码任务 ${task.id}`, '监工拒绝：Bash: cat ~/.ssh/id_rsa', '执行：ls -la', '等待用户：Claude wants to run git push',
      '用户允许：Claude wants to run git push', '说明：看了一下目录。', '结束：执行结束，改动文件 0 个，验证通过']) assert.ok(panelText.includes(line), `${line} missing from the job panel:\n${panelText}`);
    assert.equal(done.status, 'completed');
    assert.equal(claude.started, 2);
    assert.equal(done.retry?.phase, 'recovered');
    assert.match(panelText, /自动续接（第 1\/2 次）/);
    assert.equal(done.escalations, 1);
    assert.equal(prompts().length, 1, 'safe commands and verification must not ask the owner');
    assert.equal(done.permissions?.securityMode, 'standard');
    assert.equal(done.autoAllowed, 2);
    assert.equal(done.activity, undefined);
    assert.deepEqual(done.decisions.map(decision => [decision.layer, decision.outcome]), [['hard', 'deny'], ['supervisor', 'allow'], ['user', 'allow'], ['supervisor', 'allow']]);
    const approval = done.decisions.find(decision => decision.layer === 'user')!.authorization!;
    assert.deepEqual([approval.source, approval.scope, approval.taskId, approval.ownerSession, approval.cwd, approval.briefRevision],
      ['native-user-question', 'once', done.id, sessionId, done.cwd, done.brief!.revision]);
    assert.match(approval.operationId, /^[a-f0-9]{64}$/);
    assert.equal(done.result!.verifyOk, true);
    assert.deepEqual(done.result!.artifactChecks?.map(check => [check.path, check.ok]), [[join(done.cwd, 'README.md'), true]]);
    assert.match(done.result!.artifactChecks![0]!.sha256!, /^[a-f0-9]{64}$/);
    assert.ok(readTask);
    const detail = await readTask('get', { id: done.id }) as TaskDetailView;
    assert.equal(detail.ownerSession, sessionId);
    assert.equal(detail.goal?.revision, done.brief?.revision);
    assert.match(detail.goal!.report, /人工验收可选，未要求/);
    assert.match(detail.goal!.report, /尚未完成全部检查/);
    assert.doesNotMatch(detail.goal!.report, /等待用户要求的人工验收/);
    assert.equal(detail.recovery?.title, '指定检查已通过');
    assert.match(detail.goal!.recovery!, /保留已通过的结果/);
    assert.ok(detail.result!.verifyChecks?.every(check => check.ok && check.executed));
    assert.equal((await readTask('get', { id: done.id, brief: true }) as TaskDetailView).goal, undefined);
    const taskList = await readTask('list', { ownerSession: sessionId }) as TaskSummary[];
    const placed = taskList.find(item => item.id === done.id)!;
    assert.ok(placed.completionNotice, 'native completion event links the task card');
    const nativeHistory = await inspectSession(ctx, sessionId, new AbortController().signal);
    const nativeNotice = nativeHistory.events.find(event => event.seq === placed.completionNotice!.seq)!;
    assert.equal(nativeNotice.type, 'user/message');
    assert.equal((await readTask('notice', { ownerSession: sessionId, seq: nativeNotice.seq }) as TaskSummary).id, done.id);
    assert.equal(await readTask('notice', { ownerSession: 'foreign-session', seq: nativeNotice.seq }), null);
    assert.equal(store.get(done.id)!.updatedAt, done.updatedAt, 'UI placement does not change execution timestamps');
    assert.equal(claude.started, 2, 'presentation reads do not restart the coder');
    assert.equal(prompts().length, 1, 'presentation reads do not replay approval prompts');
    assert.equal(done.pending, undefined);
    assert.ok(texts.includes('Claude Code 已完成：目录里有 1 个文件，验证通过。它想读取 SSH 私钥被监工拒绝，ls 自动放行，git push 由你批准。'));
    const events = agent.session.snapshotEvents();
    assert.equal(events.filter(event => event.type === 'turn/start').length, 2);
    assert.equal(events.filter(event => event.type === 'turn/end' && event.data.reason.kind === 'completed').length, 2);
    const input = await reviewEnvelope(done, normalizeClaudeRequest('Read', { file_path: join(model.coderCwd, 'README.md') }, {}, model.coderCwd));
    assert.ok(input);
    model.emptyReviewNext = true;
    assert.equal((await nativeSafetyReviewer(ctx, record => store.auditReview(record))(done, input, new AbortController().signal)).safe, true);
    const audits = store.get(done.id)!.safetyReviews!;
    assert.equal(audits.length, 8);
    assert.equal(audits[5]!.failure, 'truncated');
    assert.equal(audits[5]!.usage?.reasoningTokens, 2048);
    assert.equal(audits[6]!.attempt, 2);
    assert.equal(audits[6]!.input, audits[4]!.input, 'retry uses identical evidence without dispatching work');
    assert.deepEqual(JSON.parse(audits[4]!.input!), input);
    assert.match(audits[1]!.output!, /"safe":true/);
    assert.equal(agent.session.snapshotEvents().length, events.length, 'auxiliary review does not change the conversation log');
    assert.equal(model.calls, 8, 'the tool-less reviewer does not create another agent turn');
    assert.equal(await ctx.sessions.flush(agent.session), true);
    const persisted = await ctx.sessionPersistence.open(sessionId, 'read');
    try { assert.equal((await persisted.read()).events.length, events.length); }
    finally { await persisted.close(); }
    assert.deepEqual(failures, []);
    assert.ok(nativeTaskQuestions > 0, 'native userQuestions.ask preserves the scoped delivery association');
    assert.ok(nativeNotice.type === 'user/message' && channelWork.remoteMessage(sessionId, nativeNotice.data), 'native completion label resolves the original task');
    model.nativeJobReplies = true;
    await writeFile(join(task.cwd, 'background-fixture.cjs'), 'const fs=require("node:fs"); const timer=setInterval(()=>{if(fs.existsSync("background-release")){clearInterval(timer);process.exit(0);}},20);setTimeout(()=>process.exit(1),10000);');
    await bridge.receive(inbound('native-background', '运行本地后台任务'));
    await agent.whenIdle();
    await bridge.drain();
    assert.ok(texts.includes('本地后台任务已启动。'), 'the phone request starts the job through the native model tool pipeline');
    // The session's own background job does not lock the session out; coders and other sessions stay excluded (coder-workspace-access tests).
    const beside = await smokeTool(ctx, { name: 'write', arguments: { file_path: join(task.cwd, 'beside-background.txt'), content: 'own session' },
      agent, callId: ToolCallId('smoke-background-write'), signal: new AbortController().signal });
    assert.equal(beside.isError, false, JSON.stringify(beside.content));
    await writeFile(join(task.cwd, 'background-release'), 'release');
    await until(() => agent.session.snapshotEvents().some(event => event.type === 'user/message' && (event.data.source as { kind: string }).kind === 'tool-jobs' && JSON.stringify(event.data.content).includes('background job bash-')), 'native bash completion notice', 10_000);
    await agent.whenIdle(); await bridge.drain();
    const bashNotice = agent.session.snapshotEvents().findLast(event => event.type === 'user/message' && (event.data.source as { kind: string }).kind === 'tool-jobs' && JSON.stringify(event.data.content).includes('background job bash-'))!;
    assert.ok(bashNotice.type === 'user/message' && channelWork.remoteMessage(sessionId, bashNotice.data), 'generic native jobs inherit their exact remote execution origin');
    assert.ok(texts.includes('原生后台命令已结束。'), 'the phone receives the native job completion reply');
    assert.equal(model.nativeJobCalls, 3);
    // Real task-page commands use the public tool executor on the original
    // Agent. A later desktop turn cannot replace the phone task's provenance.
    model.nativeJobReplies = false; model.taskPageReplies = true;
    const beforeDesktop = texts.length;
    await ctx.sessionController.prompt({ sessionId, requestId: randomUUID() as Parameters<typeof ctx.sessionController.prompt>[0]['requestId'],
      mode: 'queue', content: [{ type: 'text', text: '电脑查看进度' }] }, new AbortController().signal);
    await agent.whenIdle(); await bridge.drain();
    assert.equal(texts.length, beforeDesktop, 'ordinary desktop replies stay on desktop');
    const git = promisify(execFile);
    await git('git', ['-c', 'init.templateDir=', 'init', '--quiet'], { cwd: task.cwd });
    await git('git', ['add', '--', 'README.md'], { cwd: task.cwd });
    await git('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Nexus Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'native worktree fixture'], { cwd: task.cwd });
    const page = await readTask('get', { id: done.id }) as TaskDetailView;
    assert.ok(page.controls?.actions.verify.enabled);
    assert.equal(page.nativeGoal?.current, undefined, 'task reads do not create a native goal');
    const verifyRequest = { ...page.controls.binding, requestId: randomUUID(), action: 'verify' };
    const verified = await readTask('action', verifyRequest) as TaskActionResult;
    assert.equal(verified.ok, true, verified.message); assert.ok(verified.newTaskId);
    await until(() => store.get(verified.newTaskId!)?.status === 'completed', 'task-page native verification', 10_000);
    await agent.whenIdle(); await bridge.drain();
    const verificationTask = store.get(verified.newTaskId)!;
    assert.equal(claude.started, 2, 'verification-only does not launch the coder');
    assert.equal(verificationTask.ownerSession, sessionId); assert.equal(verificationTask.cwd, done.cwd);
    assert.equal(verificationTask.actionRequestId, verifyRequest.requestId);
    assert.deepEqual(verificationTask.permissions, done.permissions);
    assert.equal(verificationTask.startRevision?.kind, 'git'); assert.equal(verificationTask.result?.revision?.kind, 'git');
    assert.equal(channelWork.isRemote(verificationTask.id, sessionId), true);
    assert.ok(texts.includes('任务页后台工作已结束。'), 'phone receives the task-page completion despite the desktop turn');
    const tasksBeforeDuplicate = store.list().length;
    assert.deepEqual(await readTask('action', verifyRequest), verified);
    assert.equal(store.list().length, tasksBeforeDuplicate, 'the same native request is not replayed');
    if (!ctx.get('worktrees')) ctx.plugin(WorktreeService, { retainOnArchive: true } as never);
    await until(() => !!ctx.get('worktrees'), 'native worktree service', 10_000);
    const worktreePage = await readTask('get', { id: verificationTask.id }) as TaskDetailView;
    assert.ok(worktreePage.controls?.actions.worktree.enabled);
    const treeResult = await readTask('action', { ...worktreePage.controls.binding, requestId: randomUUID(), action: 'worktree' }) as TaskActionResult;
    assert.equal(treeResult.ok, true, treeResult.message); assert.ok(treeResult.newSessionId);
    const treeAgent = ctx.agents.get(SessionId(treeResult.newSessionId))!;
    const treeCwd = sessionDirectory(ctx, treeAgent.session)!;
    assert.notEqual(treeCwd, sessionDirectory(ctx, agent.session));
    assert.equal(sessionDirectory(ctx, agent.session), task.cwd, 'worktree creation never moves the original task');
    assert.equal(treeAgent.session.header.cwd, task.cwd, 'the native creation header remains immutable');
    assert.equal(store.get(verificationTask.id)!.cwd, task.cwd);
    await access(join(treeCwd, 'README.md'));
    await assert.rejects(access(join(treeCwd, 'beside-background.txt')), 'uncommitted original files are not copied');
    const treeHead = await git('git', ['rev-parse', 'HEAD'], { cwd: treeCwd });
    assert.equal(treeHead.stdout.trim(), verificationTask.result!.revision!.head);
    const isolated = await treeAgent.runMaintenance(signal => smokeTool(ctx, { agent: treeAgent, signal, callId: ToolCallId('worktree-coder'),
      name: 'coder_task', arguments: { coder: 'claude', description: '工作树目录验收', outputs: ['isolated-result.txt'] } }));
    assert.equal(isolated.isError, false, JSON.stringify(isolated.content));
    const isolatedId = (isolated.value as { task_id: string }).task_id;
    await until(() => store.get(isolatedId)?.status === 'completed', 'coding inside native worktree', 10_000);
    assert.equal(store.get(isolatedId)!.cwd, treeCwd);
    assert.equal(store.get(isolatedId)!.workspace, treeCwd);
    assert.equal(await readFile(join(treeCwd, 'isolated-result.txt'), 'utf8'), 'worktree only');
    await assert.rejects(access(join(task.cwd, 'isolated-result.txt')));
    let releasePage!: () => void;
    claude.pageGate = new Promise<void>(resolve => { releasePage = resolve; });
    const resumePage = await readTask('get', { id: verificationTask.id }) as TaskDetailView;
    const resumedByPage = await readTask('action', { ...resumePage.controls!.binding, requestId: randomUUID(), action: 'resume', message: '继续核对原目录' }) as TaskActionResult;
    assert.equal(resumedByPage.ok, true, resumedByPage.message); assert.ok(resumedByPage.newTaskId);
    await until(() => store.get(resumedByPage.newTaskId!)?.status === 'running' && claude.started === 4 && claude.pageWaiting, 'task-page coder resume', 10_000);
    const cancelPage = await readTask('get', { id: resumedByPage.newTaskId }) as TaskDetailView;
    const cancelledByPage = await readTask('action', { ...cancelPage.controls!.binding, requestId: randomUUID(), action: 'cancel' }) as TaskActionResult;
    assert.equal(cancelledByPage.ok, true, cancelledByPage.message); releasePage();
    await until(() => store.get(resumedByPage.newTaskId!)?.status === 'cancelled', 'task-page native cancellation', 10_000);
    await agent.whenIdle(); await bridge.drain();
    assert.equal(claude.started, 4, 'one explicit worktree task and one explicit continuation each launch one coder session');
    assert.equal(store.get(resumedByPage.newTaskId)!.coderSessionId, done.coderSessionId);
    assert.equal(store.get(resumedByPage.newTaskId)!.decisions.filter(decision => decision.layer === 'user').length, 0, 'old approvals are not copied');
    const diagnostic = await agent.runMaintenance(signal => smokeTool(ctx, { agent, signal, callId: ToolCallId('native-diagnostic-start'),
      name: 'coder_diagnose', arguments: { action: 'start', coder: 'claude' } }));
    assert.equal(diagnostic.isError, false, JSON.stringify(diagnostic.content));
    const diagnosticId = (diagnostic.value as { task_id: string }).task_id;
    await until(() => store.get(diagnosticId)?.status === 'completed', 'native diagnostic sample', 30_000);
    await agent.whenIdle(); await bridge.drain();
    const diagnosticDone = store.get(diagnosticId)!;
    assert.equal(diagnosticDone.result?.verification, 'passed', diagnosticDone.result?.detail);
    assert.equal(diagnosticDone.runEvidence?.operations.command, 1);
    assert.equal(diagnosticDone.runEvidence?.operations['file-write'], 1);
    assert.ok(diagnosticDone.diagnostic);
    const diagnosticPage = await readTask('get', { id: diagnosticId }) as TaskDetailView;
    assert.equal(diagnosticPage.diagnostics?.stages.find(stage => stage.name === '模型运行')?.state, 'passed');
    const qualityBinding = { task_id: diagnosticId, revision: diagnosticDone.result!.revision!.sha256 };
    const qualityResult = await agent.runMaintenance(signal => smokeTool(ctx, { agent, signal, callId: ToolCallId('native-final-review'), name: 'coder_quality',
      arguments: { action: 'review', ...qualityBinding, summary: '已核对样例最终改动与固定断言', files: diagnosticDone.result!.changedFiles, findings: [] } }));
    assert.equal(qualityResult.isError, false, JSON.stringify(qualityResult.content));
    const behaviorResult = await agent.runMaintenance(signal => smokeTool(ctx, { agent, signal, callId: ToolCallId('native-behavior-evidence'), name: 'coder_quality',
      arguments: { action: 'evidence', ...qualityBinding, kind: 'report', path: 'result.json', command: 'node verify.cjs', note: '真实本地样例命令检查 JSON 输出；模型与渠道为本地夹具。' } }));
    assert.equal(behaviorResult.isError, false, JSON.stringify(behaviorResult.content));
    assert.equal((await readTask('get', { id: diagnosticId }) as TaskDetailView).quality?.evidence[0]?.current, true);
    const diagnosticResume = await agent.runMaintenance(signal => smokeTool(ctx, { agent, signal, callId: ToolCallId('native-diagnostic-resume'),
      name: 'coder_diagnose', arguments: { action: 'resume', task_id: diagnosticId } }));
    assert.equal(diagnosticResume.isError, false, JSON.stringify(diagnosticResume.content));
    const diagnosticResumeId = (diagnosticResume.value as { task_id: string }).task_id;
    await until(() => store.get(diagnosticResumeId)?.status === 'completed', 'native diagnostic resume', 30_000);
    await agent.whenIdle(); await bridge.drain();
    assert.equal(store.get(diagnosticResumeId)!.coderSessionId, diagnosticDone.coderSessionId);
    assert.equal(store.get(diagnosticResumeId)!.runEvidence?.resumedSessionObserved, true);
    assert.equal(store.get(diagnosticResumeId)!.result?.verification, 'passed');
    await bridge.close();
    await channelWork.close();
    const restoredWork = await ChannelWork.open(ctx.storageDomain);
    try {
      assert.equal(restoredWork.isRemote(task.id, sessionId), true);
      assert.ok(bashNotice.type === 'user/message' && restoredWork.remoteMessage(sessionId, bashNotice.data), 'generic native notice identity persists through reopen');
    } finally { await restoredWork.close(); }
    await writeFile(join(model.coderCwd, 'local-check.cjs'), `const http=require('http'); const s=http.createServer((q,r)=>r.end('native-local')); s.listen(0,'127.0.0.1',async()=>{ const value=await fetch('http://127.0.0.1:'+s.address().port).then(r=>r.text()); if(value!=='native-local')process.exit(1);console.log(value);s.closeAllConnections();s.close(); });`);
    assert.match(await localCheck(ctx, model.coderCwd, sessionId, 'node local-check.cjs', undefined, new AbortController().signal), /native-local/);
    const qualitySnapshot = store.get(diagnosticId)!.quality, resumeEvidence = store.get(diagnosticResumeId)!.runEvidence;
    await store.close();
    const reopened = await CoderStore.open(ctx.storageDomain);
    try { assert.deepEqual(reopened.get(diagnosticId)!.quality, qualitySnapshot, 'quality evidence survives native storage reopening');
      assert.deepEqual(reopened.get(diagnosticResumeId)!.runEvidence, resumeEvidence, 'run evidence survives native storage reopening');
      assert.equal(reopened.get(done.id)!.brief?.cwd, done.cwd, 'bound project snapshot survives native storage reopening');
      assert.deepEqual(reopened.get(done.id)!.safetyReviews, audits, 'native task audit survives closing and reopening storage');
      assert.deepEqual(reopened.get(done.id)!.retry, done.retry, 'retry state survives native storage reopening');
      assert.deepEqual(reopened.get(done.id)!.decisions.find(decision => decision.layer === 'user')!.authorization, approval, 'once-only approval provenance survives native storage reopening');
      assert.deepEqual(reopened.get(done.id)!.result!.artifactChecks, done.result!.artifactChecks, 'declared file evidence survives native storage reopening');
      assert.deepEqual(reopened.get(done.id)!.completionNotice, placed.completionNotice, 'notification placement survives reopening');
      assert.deepEqual(reopened.get(verificationTask.id)!.result!.revision, verificationTask.result!.revision, 'the checked Git identity survives reopening');
      assert.deepEqual(reopened.action(verifyRequest.requestId)!.result, verified, 'task-page receipts survive reopening'); }
    finally { await reopened.close(); }
    await writeFile(config.reportFile, JSON.stringify({ passed: true, phase: config.phase, modelCalls: model.calls, sessionId,
      checks: ['native_diagnostic_sample_uses_public_task_execution_and_real_local_commands', 'native_diagnostic_resume_checks_original_coder_session', 'native_task_details_distinguish_observed_runtime_phases', 'native_final_review_binds_checked_revision', 'native_behavior_report_binds_verified_file_and_command', 'native_quality_and_run_evidence_survive_storage_reopen', 'native_effective_worktree_coder_output_isolated_from_original', 'native_task_page_verification_uses_public_executor_without_coder', 'native_task_page_resume_and_cancel_keep_exact_owner_and_coder_session', 'native_task_page_duplicate_receipt_does_not_replay_dispatch', 'native_task_page_origin_survives_later_desktop_turn', 'native_task_revision_captures_git_before_and_after_checks', 'native_worktree_action_starts_new_session_at_recorded_commit_without_moving_task', 'native_worktree_keeps_original_uncommitted_files', 'native_owner_approval_receipt_scoped_and_persisted', 'native_per_criterion_file_evidence_persisted', 'native_direct_write_conflict_rejected_before_approval', 'native_read_available_during_coder', 'native_bash_job_keeps_workspace_lease', 'native_bash_notice_origin_persists_by_message_id', 'native_channel_task_origin_persisted', 'native_task_question_delivery_correlation', 'native_job_notice_origin_verified', 'planned_dispatch_uses_saved_description', 'bound_project_snapshot_survives_native_storage_reopen', 'empty_review_retries_once_through_native_llm_without_new_turn_or_prompt', 'review_failure_and_usage_audit_survives_native_storage_reopen', 'task_cards_link_native_notice_by_owner_and_stable_task_id', 'task_card_placement_survives_storage_reopen_without_replay', 'transient_failure_resumes_same_native_job_and_session', 'automatic_resume_audit_survives_native_storage_reopen', 'task_recovery_keeps_native_approval_scope', 'task_recovery_preserves_verified_steps_and_exposes_checks', 'task_detail_reads_owner_and_goal_acceptance_without_new_execution', 'native_safety_review_uses_owner_model_and_task_audit_without_changing_history', 'local_check_uses_native_sandbox_and_private_loopback', 'coder_task_dispatches_native_job', 'brief_links_task_without_claiming_entire_goal_complete', 'validated_plan_supplies_native_job_verification', 'hard_rule_denies_credential_read_without_user', 'escalation_reaches_channel_after_turn_end',
        'native_brief_review_requires_explicit_user_request', 'standard_command_reviewed_without_user', 'steps_recorded_while_waiting', 'job_panel_shows_steps_outside_the_model_read', 'channel_answer_resumes_claude', 'online_verification_gets_scoped_dsh_review', 'coder_research_uses_native_web_providers', 'job_completion_wakes_idle_agent', 'report_delivered_to_channel'],
    }, null, 2));
  }
}
