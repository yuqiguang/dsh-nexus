import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Session } from '@deepseek-ai/dsh-session';
import { TaskControls, type TaskActionInput } from '../src/coders/controls.js';
import { CoderStore, taskSchema, type CoderDomain } from '../src/coders/store.js';
import { readNativeGoal, type NativeGoalState } from '../src/coders/native-goal.js';
import { humanTaskActionRequestId, humanTaskContinuation, withHumanTaskAction } from '../src/coders/task-action-scope.js';
import { revisionEvidence, sameRevision } from '../src/coders/revision.js';
import { changedFiles, snapshotWorkTree } from '../src/coders/verify.js';
import { taskChanges } from '../src/coders/task-changes.js';
import type { TaskRecord } from '../src/coders/types.js';
import { channelWorkFixture } from './channel-work-fixture.js';
import { until } from './helpers.js';
import { readSessionDirectory } from '../src/dsh/working-directory.js';

const exec = promisify(execFile);
const owner = `nexus-wechat-${'e'.repeat(32)}`;
const noGoal: NativeGoalState = { available: false };
async function fixture(t: TestContext, overrides: Partial<TaskRecord> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'nexus-controls-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const records = { tasks: new Map<string, unknown>(), rules: new Map<string, unknown>(), actions: new Map<string, unknown>() };
  const domain = { table: (name: keyof typeof records) => ({
    get: (id: string) => records[name].get(id), entries: () => records[name].entries(),
    async put(id: string, value: unknown) { records[name].set(id, structuredClone(value)); },
    async update(id: string, change: (value: unknown) => unknown) { const next = structuredClone(change(records[name].get(id))); records[name].set(id, next); return next; },
  }), async close() {} } as unknown as CoderDomain;
  const store = await CoderStore.open({ async open() { return domain; } });
  const task: TaskRecord = { id: 'ct-00000001', ownerSession: owner, coder: 'codex', description: 'finish the original work', cwd: root, workspace: root,
    status: 'completed', coderSessionId: 'original-coder-session', createdAt: 1, updatedAt: 2, escalations: 0, decisions: [],
    verify: 'node verify.cjs', result: { summary: 'finished', changedFiles: [], outsideRoots: [], execution: 'completed', verification: 'passed', verifyOk: true }, ...overrides };
  await store.put(task);
  const events: unknown[] = [];
  const session = { id: owner, header: { cwd: root }, snapshotEvents: () => events } as unknown as Session;
  let maintenanceBusy = false;
  const agent = { id: owner, session, runMaintenance: async (run: (signal: AbortSignal) => Promise<unknown>) => {
    if (maintenanceBusy) throw new Error('agent_busy');
    maintenanceBusy = true;
    try { return await run(new AbortController().signal); } finally { maintenanceBusy = false; }
  } } as unknown as Agent;
  const workFixture = channelWorkFixture(), work = workFixture.work;
  const calls: { name: string; args: Record<string, unknown>; id: string; input: Record<string, unknown> }[] = [];
  const kills: unknown[][] = [];
  let resolveCount = 0;
  let beforeNative: (() => Promise<void>) | undefined;
  let failAfterDispatch = false;
  let goal: unknown;
  const services: Record<string, unknown> = {};
  const ctx = {
    get: (name: string) => services[name], agents: { get: (id: string) => id === owner ? agent : undefined },
    sessionController: { async resolveAgent(id: string) { resolveCount++; return id === owner ? { agent } : { error: new Error('not found') }; },
      async prompt() { throw new Error('unexpected prompt'); } },
    jobs: { kill(...args: unknown[]) { kills.push(args); return 'requested'; } },
    tools: { setExecutor() {}, async execute(input: { calls: { id: string; name: string; arguments: string }[]; agent: Agent; signal: AbortSignal }) {
      const call = input.calls[0]!, args = JSON.parse(call.arguments);
      calls.push({ name: call.name, args, id: call.id, input: input as unknown as Record<string, unknown> });
      await beforeNative?.();
      const native = { name: call.name, arguments: args, agent: input.agent, signal: input.signal, callId: call.id, rootCallId: call.id };
      const value = await work.withCall(native as never, async () => {
        if (call.name === 'coder_steer') return { text: '补充已转交' };
        const id = `ct-${(calls.length + 10).toString(16).padStart(8, '0')}`;
        const parent = args.resume_task_id ?? args.retry_task_id;
        const prior = store.get(parent)!;
        const actionRequestId = humanTaskActionRequestId(input.agent.id, prior.id);
        assert.ok(actionRequestId);
        await store.put({ ...prior, id, status: 'queued', result: undefined, resumedFrom: prior.id, actionRequestId, createdAt: Date.now(), updatedAt: Date.now() });
        await work.record(id, input.agent.session, call.id, root);
        if (failAfterDispatch) throw new Error('receipt projection failed after dispatch');
        return { task_id: id, job_id: `coder-${id}`, status: 'queued', cwd: root };
      });
      return { results: [{ callId: call.id, result: { isError: false, value, content: [{ type: 'text', text: '原生操作已受理' }] } }] };
    } },
  } as unknown as Context;
  const control = new TaskControls(ctx, store, { signal: new AbortController().signal, channelWork: work,
    brief: () => undefined, scope: async input => ({ workspace: input.header.cwd!, roots: [root] }), steer: () => true });
  const input = (action: TaskActionInput['action'], state = noGoal): TaskActionInput => ({ ...control.view(store.get(task.id)!, state).binding,
    action, requestId: randomUUID(), ...(action === 'resume' || action === 'steer' || action === 'retry' ? { message: 'continue the remaining work' } : {}) });
  return { root, task, store, records, ctx, control, input, agent, session, events, work, calls, kills, services,
    setNativeGate: (run: () => Promise<void>) => { beforeNative = run; }, failReceipt: () => { failAfterDispatch = true; },
    busy: () => { maintenanceBusy = true; }, resolveCount: () => resolveCount,
    nativeGoal: (value: unknown) => { goal = value; services.goals = { get: () => goal }; } };
}

test('task-page resume uses one fresh native batch, the exact owner and preserved phone origin; duplicate requests do not dispatch twice', async t => {
  const f = await fixture(t);
  const phone = [ { type: 'turn/start', data: { turn: 1 } }, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'wechat-one' }, content: [] } },
    { type: 'tool/call', data: { turn: 1, callId: 'phone-root', name: 'coder_task' } } ];
  f.events.push(...phone);
  await f.work.record(f.task.id, f.session, 'phone-root', f.root);
  f.events.push({ type: 'turn/start', data: { turn: 2 } }, { type: 'user/message', data: { source: { kind: 'user' }, content: [] } });
  const before = structuredClone(f.events);
  let release!: () => void;
  f.setNativeGate(() => new Promise<void>(resolve => { release = resolve; }));
  const request = f.input('resume');
  const first = f.control.handle(request), duplicate = f.control.handle(request);
  await until(() => typeof release === 'function', 'native task-page request admission');
  await assert.rejects(f.control.handle({ ...request, requestId: randomUUID() }), /task_action_busy/);
  release();
  const [a, b] = await Promise.all([first, duplicate]);
  assert.deepEqual(a, b); assert.equal(a.ok, true); assert.ok(a.newTaskId);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0]!.args, { resume_task_id: f.task.id, continuation: request.message });
  assert.equal(f.calls[0]!.input.agent, f.agent); assert.ok(f.calls[0]!.input.signal instanceof AbortSignal);
  for (const field of ['parent', 'token', 'rootCallId']) assert.equal(Object.hasOwn(f.calls[0]!.input, field), false);
  assert.notEqual(f.calls[0]!.id, 'phone-root'); assert.deepEqual(f.events, before);
  assert.equal(f.work.isRemote(a.newTaskId, owner), true);
  assert.equal(f.store.get(a.newTaskId)!.actionRequestId, request.requestId);
  assert.deepEqual(await f.control.handle(request), a); assert.equal(f.calls.length, 1);
  await assert.rejects(f.control.handle({ ...request, message: 'different work' }), /task_action_id_reused/);
});

test('cancel addresses the native job owner without resuming a cold or busy session or requiring write access', async t => {
  const f = await fixture(t, { status: 'waiting-user', jobId: 'coder-7' });
  f.busy(); Object.assign(f.session.header, { cwd: '/removed-workspace' });
  const result = await f.control.handle(f.input('cancel'));
  assert.equal(result.ok, true); assert.deepEqual(f.kills, [['coder-7', owner, '用户从任务页取消']]);
  assert.equal(f.resolveCount(), 0); assert.equal(f.calls.length, 0);
});

test('scope, current state, original workspace and busy maintenance are checked before a task-page mutation', async t => {
  const f = await fixture(t);
  const request = f.input('resume');
  await assert.rejects(f.control.handle({ ...request, ownerSession: 'foreign-session' }), /task_scope_changed/);
  await assert.rejects(f.control.handle({ ...request, cwd: '/elsewhere' }), /task_scope_changed/);
  await f.store.update(f.task.id, () => ({ status: 'failed' }));
  assert.match((await f.control.handle(request)).message, /状态或目标版本已变化/);
  Object.assign(f.session.header, { cwd: '/different-project' });
  assert.match((await f.control.handle(f.input('resume'))).message, /工作区已变化/);
  Object.assign(f.session.header, { cwd: f.root }); f.busy();
  assert.match((await f.control.handle(f.input('resume'))).message, /agent_busy/);
  assert.equal(f.calls.length, 0);
});

test('a persisted unfinished receipt is reported after restart and never replays its mutation', async t => {
  const f = await fixture(t);
  const request = f.input('resume');
  // The public parser normalizes key order before computing its digest.
  const normalized = { id: request.id, ownerSession: request.ownerSession, cwd: request.cwd, workspace: request.workspace, version: request.version,
    requestId: request.requestId, action: request.action, message: request.message };
  await f.store.putAction({ requestId: request.requestId, taskId: f.task.id, ownerSession: owner, action: 'resume',
    digest: createHash('sha256').update(JSON.stringify(normalized)).digest('hex'), at: 1, state: 'running' });
  const result = await f.control.handle(request);
  assert.equal(result.unconfirmed, true); assert.equal(f.calls.length, 0); assert.equal(f.resolveCount(), 0);
  assert.equal(f.control.receipt({ id: f.task.id, ownerSession: owner, requestId: request.requestId })!.unconfirmed, true);
});

test('task-page continuation and verification refuse an active transitive downstream task until it settles', async t => {
  const f = await fixture(t);
  await f.store.put({ ...f.task, id: 'ct-00000002', dependsOn: [f.task.id] });
  await f.store.put({ ...f.task, id: 'ct-00000003', status: 'verifying', dependsOn: ['ct-00000002'] });
  const view = f.control.view(f.task, noGoal);
  assert.equal(view.actions.resume.enabled, false); assert.equal(view.actions.verify.enabled, false);
  assert.match(view.actions.resume.reason!, /下游任务活动/);
  assert.equal((await f.control.handle(f.input('resume'))).ok, false);
  assert.equal(f.calls.length, 0);
  await f.store.update('ct-00000003', () => ({ status: 'completed' }));
  assert.equal(f.control.view(f.task, noGoal).actions.resume.enabled, true);
});

test('a dispatch whose output fails is recovered by its own receipt identity without claiming another continuation', async t => {
  const f = await fixture(t); f.failReceipt();
  const result = await f.control.handle(f.input('resume'));
  assert.equal(result.ok, true); assert.ok(result.newTaskId); assert.equal(f.calls.length, 1);
  assert.equal(f.store.get(result.newTaskId)!.resumedFrom, f.task.id);
});

test('native goals are read cold and revised goals block coding continuation while verification keeps the original association', async t => {
  const f = await fixture(t, { nativeGoal: { id: 'original-goal', revision: 1, objective: 'original objective' } });
  const current = { id: 'new-goal', revision: 1, objective: 'new objective', phase: 'active', maxGoalRounds: 10, roundsStarted: 2 };
  f.nativeGoal(current);
  const state = { available: true, current } as NativeGoalState;
  const view = f.control.view(f.store.get(f.task.id)!, state);
  assert.equal(view.actions.resume.enabled, false); assert.equal(view.actions.verify.enabled, true);
  const result = await f.control.handle(f.input('verify', state));
  assert.equal(result.ok, true); assert.deepEqual(f.calls[0]!.args, { resume_task_id: f.task.id, verification_only: true });
  assert.deepEqual(f.store.get(result.newTaskId!)!.nativeGoal, f.task.nativeGoal);
  let activated = 0;
  const cold = { agents: { get: () => undefined }, get: () => undefined, sessionController: {
    async projections() { return { values: { goal: { goal: current, roundsStarted: 2 }, workingDirectory: '/new-worktree' } }; }, async resolveAgent() { activated++; throw new Error('must not activate'); },
  } } as unknown as Context;
  assert.equal((await readNativeGoal(cold, owner, new AbortController().signal)).current?.id, 'new-goal');
  assert.equal(await readSessionDirectory(cold, owner, new AbortController().signal), '/new-worktree');
  assert.equal(activated, 0);
});

test('a human continuation scope permits only the selected paused task and closes without granting approvals', async t => {
  const f = await fixture(t, { status: 'interrupted', stopCause: 'user-wait-timeout' });
  const native = { name: 'coder_task', arguments: { resume_task_id: f.task.id }, agent: f.agent, callId: 'fresh', rootCallId: 'fresh' };
  assert.equal(humanTaskContinuation(native as never, f.task), false);
  await withHumanTaskAction(f.task, randomUUID(), async () => {
    assert.equal(humanTaskContinuation(native as never, f.task), true);
    assert.equal(humanTaskContinuation({ ...native, name: 'bash' } as never, f.task), false);
    assert.equal(humanTaskContinuation({ ...native, arguments: { resume_task_id: 'ct-00000002' } } as never, f.task), false);
    assert.equal(humanTaskContinuation(native as never, { ...f.task, id: 'ct-00000002' }), false);
  });
  assert.equal(humanTaskContinuation(native as never, f.task), false);
});

async function repository(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'nexus-revision-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => exec('git', args, { cwd: root });
  await git('init', '--quiet'); await writeFile(join(root, 'app.txt'), 'original');
  await git('add', 'app.txt'); await git('-c', 'user.name=Nexus Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'baseline');
  return { root, git };
}

test('version evidence and task changes detect index-only changes with unchanged working bytes and status', async t => {
  const f = await repository(t);
  await writeFile(join(f.root, 'app.txt'), 'staged one'); await f.git('add', 'app.txt'); await writeFile(join(f.root, 'app.txt'), 'working bytes');
  const baseline = await snapshotWorkTree(f.root), evidence = revisionEvidence(baseline, f.root);
  const beforeStatus = (await f.git('status', '--porcelain')).stdout;
  await writeFile(join(f.root, 'app.txt'), 'staged two'); await f.git('add', 'app.txt'); await writeFile(join(f.root, 'app.txt'), 'working bytes');
  const after = await snapshotWorkTree(f.root);
  assert.equal(await readFile(join(f.root, 'app.txt'), 'utf8'), 'working bytes'); assert.equal((await f.git('status', '--porcelain')).stdout, beforeStatus);
  assert.equal(sameRevision(evidence, revisionEvidence(after, f.root)), false);
  assert.deepEqual(await changedFiles(f.root, baseline, undefined, after), [join(f.root, 'app.txt')]);
});

test('task version checks distinguish a branch switch at the same commit and leave user files unchanged', async t => {
  const f = await repository(t);
  const evidence = revisionEvidence(await snapshotWorkTree(f.root), f.root);
  await f.git('switch', '--quiet', '-c', 'another-branch');
  const task: TaskRecord = { id: 'ct-00000001', coder: 'codex', description: 'old result', cwd: f.root, ownerSession: owner, status: 'completed',
    createdAt: 1, updatedAt: 2, decisions: [], escalations: 0, startRevision: evidence,
    result: { summary: 'old', changedFiles: [], outsideRoots: [], revision: evidence } };
  const ctx = { get: () => undefined, sessionController: {} } as unknown as Context;
  const view = await taskChanges(ctx, task, new AbortController().signal, true);
  assert.equal(view.status, 'changed'); assert.equal(await readFile(join(f.root, 'app.txt'), 'utf8'), 'original');
});

test('task records from before goal, version and action evidence remain readable', () => {
  const old = { id: 'ct-00000001', coder: 'claude', description: 'old', cwd: '/project', ownerSession: 'owner', status: 'completed',
    createdAt: 1, updatedAt: 2, decisions: [], escalations: 0, result: { summary: 'old', changedFiles: [], outsideRoots: [] } };
  assert.equal(taskSchema.parse(old).startRevision, undefined);
  assert.equal(taskSchema.parse(old).nativeGoal, undefined);
});
