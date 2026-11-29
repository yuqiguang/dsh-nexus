import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile, symlink, link, open, readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import type { Context } from '@deepseek-ai/cordis';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import type { ToolRunContext } from '@deepseek-ai/dsh-tools';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Session } from '@deepseek-ai/dsh-session';
import type { JobHooks, JobSpec, JobView } from '@deepseek-ai/dsh-jobs';
import type { TaskRecord } from '../src/coders/types.js';
import type { CoderTasksService } from '../src/coders/service.js';
import { revisionEvidence } from '../src/coders/revision.js';
import { snapshotWorkTree } from '../src/coders/verify.js';
import { DeploymentStore, type DeploymentDomain } from '../src/deploy/store.js';
import { deployActionSchema, targetConfigSchema, targetSchema, releaseSchema, operationSchema, onlineSchema, type DeploymentActionInput, type DeploymentTarget } from '../src/deploy/types.js';
import { DeploymentService, sourceProblem } from '../src/deploy/index.js';
import { manifestHash, releaseArtifacts } from '../src/deploy/artifacts.js';
import { NativeShellError, runNativeShell } from '../src/deploy/native.js';
import { parseProbe, localArgv, connectCommand, uploadCommands, checksumCommand, previewHash } from '../src/deploy/ssh.js';
import { sshFixture } from './ssh-fixture.js';
import { until } from './helpers.js';

function memoryDomain() {
  const schemas = { targets: targetSchema, releases: releaseSchema, operations: operationSchema, online: onlineSchema };
  const maps = Object.fromEntries(Object.keys(schemas).map(name => [name, new Map<string, unknown>()])) as Record<keyof typeof schemas, Map<string, unknown>>;
  const domain = { table: (name: keyof typeof schemas) => ({ get: (id: string) => maps[name].get(id), entries: () => maps[name].entries(),
    async put(id: string, value: unknown) { assert.match(id, /^[a-zA-Z0-9_-]+$/, 'per-record storage keys must be path-safe'); maps[name].set(id, schemas[name].parse(JSON.parse(JSON.stringify(value)))); },
    async update(id: string, change: (value: unknown) => unknown) { const next = schemas[name].parse(JSON.parse(JSON.stringify(change(maps[name].get(id))))); maps[name].set(id, next); return next; },
    async delete(id: string) { return maps[name].delete(id); } }), async close() {} } as unknown as DeploymentDomain;
  return { domain, maps };
}
const targetConfig = () => targetConfigSchema.parse({ name: 'Fixture target', sshHost: 'fixture', remoteRoot: '/srv/nexus-unit', artifacts: ['dist'],
  deployCommand: 'sh deploy.sh', healthCommand: 'sh health.sh' });
const probeText = (active = 'null', current = '') => `NEXUS_PROBE=1\nNEXUS_ACTIVE=${active}\nNEXUS_CURRENT=${current}\nNEXUS_LOCK=\nNEXUS_RELEASE=null\n`;
async function serviceFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'nexus-deploy-unit-')); t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'dist')); await writeFile(join(root, '.gitignore'), 'dist/\n'); await writeFile(join(root, 'source.txt'), 'source-v1'); await writeFile(join(root, 'dist', 'page.txt'), 'artifact-v1');
  execFileSync('git', ['init', '-q', root]); execFileSync('git', ['-C', root, 'add', '.']);
  execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture']);
  const task: TaskRecord = { id: 'ct-00000001', coder: 'claude', ownerSession: 'owner', cwd: root, workspace: root, description: 'Validated example', status: 'completed',
    createdAt: 1, updatedAt: 2, escalations: 0, decisions: [], result: { execution: 'completed', verification: 'passed', verifyOk: true,
      summary: 'fixture', changedFiles: [], outsideRoots: [], revision: revisionEvidence(await snapshotWorkTree(root), root) } };
  const tasks = new Map([[task.id, task]]);
  const session = { id: 'owner', header: { cwd: root }, snapshotEvents: () => [] } as unknown as Session;
  const agent = { id: 'owner', session } as unknown as Agent;
  const source: CoderTasksService = { list: () => [...tasks.values()], get: id => tasks.get(id), brief: () => undefined, scope: async () => ({ workspace: root, roots: [root] }),
    controls: () => { throw new Error('unused'); }, action: () => { throw new Error('unused'); }, withProject: async (_agent, _cwd, signal, run) => { signal.throwIfAborted(); return run(); } };
  const { domain, maps } = memoryDomain(); const store = new DeploymentStore(domain);
  const target: DeploymentTarget = { id: `dt-${randomUUID()}`, revision: 1, project: root, createdBy: 'owner', createdAt: 1, updatedAt: 1, config: targetConfig() };
  await store.putTarget(target);
  const jobs: JobHooks[] = [], views = new Map<string, JobView>(), calls: { name: string; input: Record<string, unknown>; args: Record<string, unknown> }[] = [];
  let nativeGate: (() => Promise<void>) | undefined;
  const ctx = { get: () => undefined, agents: { get: () => agent }, sessionController: { async resolveAgent() { return { agent }; } },
    jobs: { events: { subscribe() { return () => {}; } }, start(spec: JobSpec) {
      const id = `deployment-${jobs.length + 1}`; const hooks = spec.run({ id: id as never, append() {}, updateProgress() {} }); jobs.push(hooks);
      views.set(id, { id, owner: 'owner', status: 'running' } as JobView);
      void hooks.done.then(outcome => views.set(id, { ...views.get(id)!, status: outcome.status, detail: outcome.detail })); return id;
    }, get: (id: string, owner: string) => { assert.equal(owner, 'owner'); return views.get(id)!; },
    kill: (id: string, owner: string) => { assert.equal(owner, 'owner'); jobs[Number(id.split('-').at(-1)) - 1]!.cancel(); return 'requested'; } },
    tools: { setExecutor() {}, async execute(input: { calls: { id: string; name: string; arguments: string }[]; agent: Agent; signal: AbortSignal }) {
      const call = input.calls[0]!; calls.push({ name: call.name, input: input as unknown as Record<string, unknown>, args: JSON.parse(call.arguments) }); await nativeGate?.();
      return { results: [{ callId: call.id, result: { content: [], isError: false, value: { kind: 'foreground', exitCode: 0, signal: null, timedOut: false, aborted: false,
        stdout: { text: probeText() }, stderr: { text: '' } } } }] };
    } } } as unknown as Context;
  const service = new DeploymentService(ctx, store, { source }); t.after(() => service.close());
  const input = (action: DeploymentActionInput['action'], releaseId?: string): DeploymentActionInput => {
    const release = releaseId ? store.release(releaseId)! : undefined;
    return { action, requestId: randomUUID(), sourceTaskId: task.id, ownerSession: 'owner', cwd: root, workspace: root, sourceSha256: task.result!.revision!.sha256,
      targetId: target.id, targetRevision: target.revision, ...(release ? { releaseId, releaseRevision: release.revision, jobId: release.jobId, jobRequestId: release.jobRequestId, previewHash: release.previewHash,
        ...(release.reconciliation ? { reconciliationHash: release.reconciliation.hash } : {}) } : {}) };
  };
  return { root, ctx, service, store, domain, maps, target, source, task, tasks, agent, calls, jobs, input, gate: (run: () => Promise<void>) => { nativeGate = run; } };
}

test('explicit deployment artifacts keep unrelated secrets out and reject links, dependencies, oversized files and traversal', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-deploy-files-')); t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'dist')); await writeFile(join(root, 'dist', 'page.txt'), 'version'); await writeFile(join(root, '.env'), 'unrelated fixture');
  const files = await releaseArtifacts(root, ['dist', 'dist/page.txt'], new AbortController().signal);
  assert.deepEqual(files.map(file => file.path), ['dist/page.txt']); assert.equal(files[0]!.sha256, createHash('sha256').update('version').digest('hex'));
  assert.equal(manifestHash(files), manifestHash(await releaseArtifacts(root, ['dist'], new AbortController().signal)));
  await symlink(join(root, 'dist'), join(root, 'linked')); await link(join(root, 'dist', 'page.txt'), join(root, 'hard.txt'));
  await mkdir(join(root, 'node_modules')); await writeFile(join(root, 'node_modules', 'module.txt'), 'fixture');
  for (const path of ['.env', 'linked/page.txt', 'hard.txt', 'node_modules', '../outside', '/', 'dist/../page.txt']) await assert.rejects(releaseArtifacts(root, [path], new AbortController().signal));
  const big = await open(join(root, 'too-big.txt'), 'w'); await big.truncate(101 * 1024 * 1024); await big.close();
  await assert.rejects(releaseArtifacts(root, ['too-big.txt'], new AbortController().signal), /100 MiB/);
});

test('target configuration rejects implicit credentials, relative SSH configuration, malformed remote roots and option-like hosts', () => {
  const config = targetConfig();
  for (const change of [{ sshHost: '-oProxyCommand=fixture' }, { remoteRoot: '/' }, { remoteRoot: '/srv/../app' }, { sshConfigFile: 'ssh/config' },
    { privateKey: 'fixture' }, { sshPort: 0 }, { deployCommand: 'bad\0command' }]) assert.equal(targetConfigSchema.safeParse({ ...config, ...change }).success, false);
  assert.match(localArgv(['ssh', "host'$(fixture)"], 'linux'), /'"'"'/);
  assert.equal(localArgv(['ssh', "host'$(fixture)"], 'win32'), "& 'ssh' 'host''$(fixture)'\nexit $LASTEXITCODE");
});

test('native command completion uses structured exit status and exact Agent scope; success text cannot hide a nonzero exit', async () => {
  const agent = { id: 'owner' } as Agent; const calls: Record<string, unknown>[] = [];
  let exit: number | null = 7;
  const ctx = { jobs: { events: { subscribe() { return () => {}; } } }, tools: { setExecutor() {}, async execute(input: Record<string, unknown>) { calls.push(input);
    const call = (input.calls as { id: string }[])[0]!;
    return { results: [{ callId: call.id, result: { content: [], value: { kind: 'foreground', exitCode: exit, signal: null, aborted: false, timedOut: false,
      stdout: { text: 'success' }, stderr: { text: '' } } } }] }; } } } as unknown as Context;
  await assert.rejects(runNativeShell(ctx, agent, 'fixture command', '/project', 'fixture', new AbortController().signal, 1000), error => error instanceof NativeShellError && error.result.exitCode === 7 && error.result.state === 'failed');
  exit = 0; assert.equal((await runNativeShell(ctx, agent, 'fixture command', '/project', 'fixture', new AbortController().signal, 1000)).state, 'passed');
  exit = null; await assert.rejects(runNativeShell(ctx, agent, 'fixture command', '/project', 'fixture', new AbortController().signal, 1000), error => error instanceof NativeShellError && error.uncertain);
  assert.equal(calls[0]!.agent, agent); for (const key of ['parent', 'token', 'rootCallId', 'log']) assert.equal(Object.hasOwn(calls[0]!, key), false);
  assert.notEqual((calls[0]!.calls as { id: string }[])[0]!.id, (calls[1]!.calls as { id: string }[])[0]!.id);
});

test('background completed is not an exit success and deployment observers preserve the model output cursor', async () => {
  const agent = { id: 'owner' } as Agent; let consumingReads = 0;
  const ctx = { jobs: { events: { subscribe() { return () => {}; } }, async wait(_id: string, _timeout: number, owner: string) { assert.equal(owner, agent.id); return { status: 'completed', detail: 'exit code: 9' }; },
    read() { consumingReads++; throw new Error('cursor consumed'); }, readAt(_id: string, _offset: number, owner: string) { assert.equal(owner, agent.id); return { next: 7, chunks: [{ channel: 'stdout', text: 'success' }] }; } },
    tools: { setExecutor() {}, async execute(input: { calls: { id: string }[] }) { return { results: [{ callId: input.calls[0]!.id, result: { content: [], value: { kind: 'background', jobId: 'bash-own' } } }] }; } } } as unknown as Context;
  await assert.rejects(runNativeShell(ctx, agent, 'fixture', '/project', 'fixture', new AbortController().signal, 1000), error => error instanceof NativeShellError && error.result.exitCode === 9);
  assert.equal(consumingReads, 0);
});

test('native cancellation captures only its synchronous job registrations and drains the exact owner without killing unrelated jobs', async () => {
  const agent = { id: 'owner' } as Agent, controller = new AbortController(), killed: string[] = [];
  let listener: (event: unknown) => void = () => {};
  const external = setTimeout(() => listener({ type: 'registered', job: { id: 'bash-unrelated', owner: agent.id } }), 2);
  const abort = setTimeout(() => controller.abort(new Error('cancel fixture')), 10);
  const ctx = { jobs: { events: { subscribe(_filter: unknown, handle: typeof listener) { listener = handle; return () => {}; } },
    kill(id: string, owner: string) { assert.equal(owner, agent.id); killed.push(id); return 'requested'; },
    async wait(id: string, _timeout: number, owner: string) { assert.equal(id, 'bash-own'); assert.equal(owner, agent.id); return { status: 'killed' }; } },
    tools: { setExecutor() {}, async execute(input: { signal: AbortSignal }) {
      listener({ type: 'registered', job: { id: 'bash-own', owner: agent.id } });
      await new Promise<void>((_resolve, reject) => input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true }));
    } } } as unknown as Context;
  try { await assert.rejects(runNativeShell(ctx, agent, 'fixture', '/project', 'fixture', controller.signal, 1000), error => error instanceof NativeShellError && error.result.state === 'cancelled'); }
  finally { clearTimeout(external); clearTimeout(abort); }
  assert.deepEqual([...new Set(killed)], ['bash-own']);
});

test('deployment preparation is idempotent, remains a preview and retains bound source, target and native call identities', async t => {
  const f = await serviceFixture(t); const request = f.input('prepare');
  const [first, repeat] = await Promise.all([f.service.action(request), f.service.action(request)]);
  assert.deepEqual(first, repeat); assert.equal(first.ok, true); assert.equal(f.jobs.length, 1);
  await f.jobs[0]!.done;
  const release = f.store.release(first.releaseId!)!;
  assert.equal(release.phase, 'ready'); assert.equal(release.remoteStarted, false); assert.ok(release.previewHash); assert.equal(release.sourceRevision.sha256, request.sourceSha256);
  assert.deepEqual(release.artifacts.map(row => row.path), ['dist/page.txt']); assert.equal(f.calls.length, 1); assert.equal(f.calls[0]!.input.agent, f.agent);
  for (const key of ['parent', 'token', 'rootCallId']) assert.equal(Object.hasOwn(f.calls[0]!.input, key), false);
  assert.deepEqual(await f.service.action(request), first); assert.equal(f.jobs.length, 1);
  await assert.rejects(f.service.action({ ...request, targetRevision: 2 }), /deployment_action_id_reused/);
  await assert.rejects(Promise.resolve().then(() => f.service.receipt({ sourceTaskId: 'ct-00000002', ownerSession: 'owner', requestId: request.requestId })), /deployment_action_not_found/);
  assert.equal(f.service.receipt({ sourceTaskId: request.sourceTaskId, ownerSession: request.ownerSession, requestId: request.requestId }).action, 'prepare');
});

test('a stale target and changed source stop publication before any SSH mutation', async t => {
  const f = await serviceFixture(t); const prepared = await f.service.action(f.input('prepare')); await f.jobs[0]!.done;
  const publish = f.input('publish', prepared.releaseId);
  await f.store.putTarget({ ...f.target, revision: 2 });
  const stale = await f.service.action(publish); assert.equal(stale.ok, false); assert.match(stale.message, /目标配置已变化/); assert.equal(f.jobs.length, 1);
  await f.store.putTarget(f.target); await writeFile(join(f.root, 'source.txt'), 'source changed after preview');
  const changed = await f.service.action({ ...publish, requestId: randomUUID() }); assert.equal(changed.ok, true); await f.jobs[1]!.done;
  const release = f.store.release(prepared.releaseId!)!;
  assert.equal(release.phase, 'failed'); assert.equal(release.remoteStarted, false); assert.match(release.message, /验证后.*已变化/); assert.equal(f.calls.length, 1);
});

test('database recovery cannot be recorded by unrelated actions or releases without a migration declaration', async t => {
  const f = await serviceFixture(t);
  for (const declared of [false, true]) {
    if (declared) { f.target.config.migration = { command: 'sh migrate.sh', recovery: 'Restore the backup.' }; await f.store.putTarget(f.target); }
    const prepared = await f.service.action(f.input('prepare')); await f.jobs.at(-1)!.done;
    const count = f.jobs.length;
    const actions = declared ? ['prepare', 'publish', 'reconcile', 'cancel', 'abandon'] as const
      : ['prepare', 'publish', 'resume', 'rollback', 'reconcile', 'cancel', 'abandon'] as const;
    for (const action of actions) {
      const refused = await f.service.action({ ...f.input(action, prepared.releaseId), migrationRecovered: true });
      assert.equal(refused.ok, false); assert.match(refused.message, /数据库恢复登记/);
      assert.equal(f.store.release(prepared.releaseId!)!.migrationRecoveryAcknowledgedAt, undefined);
    }
    assert.equal(f.jobs.length, count, 'invalid recovery claims must not dispatch work');
  }
});

test('model recovery confirmation names the database declaration and only records it after an explicit answer', async t => {
  const f = await serviceFixture(t);
  f.target.config.migration = { command: 'sh migrate.sh', recovery: 'Restore the project backup before retrying.' };
  await f.store.putTarget(f.target);
  const prepared = await f.service.action(f.input('prepare')); await f.jobs[0]!.done;
  const exec = { agent: f.agent, callId: ToolCallId('database-recovery-confirm'), signal: new AbortController().signal } as ToolRunContext;
  let accept = false, claim = false, questions = 0;
  Object.assign(f.ctx, { userQuestions: { async ask(request: Parameters<Context['userQuestions']['ask']>[0]) {
    questions++; assert.equal(request.agent, f.agent);
    const question = request.questions[0]!;
    assert.match(question.question, /数据库迁移：sh migrate\.sh/);
    assert.ok(question.question.includes(f.target.config.migration!.recovery));
    if (claim) { assert.match(question.question, /本次确认同时登记：你已核对数据库/); assert.match(question.question, /不会执行数据库恢复命令/); }
    else assert.doesNotMatch(question.question, /本次确认同时登记/);
    return { answers: [{ id: question.id, selected: [accept ? question.options![0]!.label : '返回预览'] }] };
  } } });
  const unpublished = await f.service.action(f.input('publish', prepared.releaseId), { exec });
  assert.equal(unpublished.ok, false); assert.equal(f.jobs.length, 1);
  await f.store.update(prepared.releaseId!, () => ({ phase: 'failed', remoteStarted: true,
    reconciliation: parseProbe(probeText() + 'NEXUS_FAILED=migration:7\n', f.target) }));
  claim = true;
  const declined = await f.service.action({ ...f.input('resume', prepared.releaseId), migrationRecovered: true }, { exec });
  assert.equal(declined.ok, false); assert.equal(f.jobs.length, 1);
  assert.equal(f.store.release(prepared.releaseId!)!.migrationRecoveryAcknowledgedAt, undefined);
  accept = true;
  let releaseGate!: () => void;
  f.gate(() => new Promise<void>(resolve => { releaseGate = resolve; }));
  try {
    const accepted = await f.service.action({ ...f.input('resume', prepared.releaseId), migrationRecovered: true }, { exec });
    assert.equal(accepted.ok, true, accepted.message); assert.equal(questions, 3); assert.equal(f.jobs.length, 2);
    assert.ok(f.store.release(prepared.releaseId!)!.migrationRecoveryAcknowledgedAt);
    await until(() => !!releaseGate, 'the admitted native probe did not start');
  } finally { f.jobs[1]?.cancel(); releaseGate?.(); await f.jobs[1]?.done; }
});

test('a job preflight rejection leaves no active deployment and allows a later preparation', async t => {
  const f = await serviceFixture(t), start = f.ctx.jobs.start;
  f.ctx.jobs.start = () => { throw new Error('fixture job controller unavailable'); };
  const rejected = await f.service.action(f.input('prepare'));
  assert.equal(rejected.ok, false); assert.equal(rejected.unconfirmed, undefined); assert.equal(f.jobs.length, 0);
  assert.equal(f.store.release(rejected.releaseId!)!.phase, 'failed'); assert.equal(f.service.active().length, 0);
  f.ctx.jobs.start = start;
  const accepted = await f.service.action(f.input('prepare')); assert.equal(accepted.ok, true); await f.jobs[0]!.done;
  assert.equal(f.store.release(accepted.releaseId!)!.phase, 'ready');
});

test('cancellation tolerates progress updates but refuses a different native job or request identity', async t => {
  const f = await serviceFixture(t); let releaseGate!: () => void;
  const gate = new Promise<void>(resolve => { releaseGate = resolve; }); f.gate(() => gate);
  try {
    const prepared = await f.service.action(f.input('prepare')), cancel = f.input('cancel', prepared.releaseId);
    await f.store.update(prepared.releaseId!, () => ({ message: 'progress changed after snapshot' }));
    const wrong = await f.service.action({ ...cancel, requestId: randomUUID(), jobId: 'another-native-job' }); assert.equal(wrong.ok, false);
    const correct = await f.service.action(cancel); assert.equal(correct.ok, true, correct.message);
  } finally { releaseGate(); await f.jobs[0]?.done; }
  assert.equal(f.store.releases()[0]!.phase, 'cancelled');
});

test('failure to save job preflight releases the project without dispatching a job', async t => {
  const f = await serviceFixture(t), update = f.store.update.bind(f.store); let fail = true;
  f.store.update = async (id, change) => {
    if (fail && change(f.store.release(id)!).lastOperation) { fail = false; throw new Error('fixture preflight write failed'); }
    return update(id, change);
  };
  const rejected = await f.service.action(f.input('prepare'));
  assert.equal(rejected.ok, false); assert.equal(rejected.unconfirmed, undefined); assert.equal(f.jobs.length, 0); assert.equal(f.service.active().length, 0);
  const accepted = await f.service.action(f.input('prepare')); assert.equal(accepted.ok, true); await f.jobs[0]!.done;
});

test('an admitted job keeps its project and is located by its request id when post-start bookkeeping fails', async t => {
  const f = await serviceFixture(t), update = f.store.update.bind(f.store); let fail = true, releaseGate!: () => void;
  const gate = new Promise<void>(resolve => { releaseGate = resolve; }); f.gate(() => gate);
  f.store.update = async (id, change) => {
    if (fail && change(f.store.release(id)!).jobId) { fail = false; throw new Error('fixture job binding write failed'); }
    return update(id, change);
  };
  try {
    const request = f.input('prepare'), uncertain = await f.service.action(request);
    assert.equal(uncertain.unconfirmed, true); assert.ok(uncertain.jobId); assert.equal(f.jobs.length, 1);
    assert.equal((await f.service.view(f.task.id, 'owner')).task.canPrepare, false);
    const receipt = f.service.receipt({ requestId: request.requestId, sourceTaskId: request.sourceTaskId, ownerSession: request.ownerSession });
    assert.equal(receipt.ok, true); assert.equal(receipt.jobId, uncertain.jobId); assert.equal(receipt.unconfirmed, undefined);
    await f.service.action(request); assert.equal(f.jobs.length, 1);
  } finally { releaseGate(); await f.jobs[0]?.done; }
});

test('a lost durable operation result is recovered from the request-bound job without redispatch', async t => {
  const f = await serviceFixture(t), save = f.store.putOperation.bind(f.store); let fail = true;
  f.store.putOperation = async value => { if (fail && value.result) { fail = false; throw new Error('fixture receipt write failed'); } await save(value); };
  const request = f.input('prepare'), uncertain = await f.service.action(request);
  assert.equal(uncertain.unconfirmed, true); await f.jobs[0]!.done;
  const recovered = await f.service.action(request);
  assert.equal(recovered.ok, true); assert.equal(recovered.jobId, uncertain.jobId); assert.equal(f.jobs.length, 1);
});

test('a corrupted SSH upload fails checksum despite successful chmod and never marks the stage as passed', { skip: process.platform !== 'linux' }, async t => {
  const f = await serviceFixture(t), remote = await sshFixture(); t.after(() => remote.close());
  const prepared = await f.service.action(f.input('prepare')); await f.jobs[0]!.done;
  const record = structuredClone(f.store.release(prepared.releaseId!)!);
  record.target.config = { ...record.target.config, sshHost: 'nexus-deploy-fixture', sshUser: 'nexus-fixture', sshPort: remote.port,
    sshConfigFile: remote.configFile, remoteRoot: remote.remoteRoot };
  record.previewHash = previewHash(record);
  const run = (command: string) => promisify(execFile)('/bin/sh', ['-c', command], { cwd: f.root, timeout: 10_000 });
  await run(connectCommand(record)); for (const command of uploadCommands(record)) await run(command);
  assert.equal(remote.uploads.length, 1);
  const batchFile = join(remote.root, 'sftp.batch');
  await writeFile(batchFile, `put "${join(f.root, 'dist', 'page.txt')}" "${join(remote.remoteRoot, 'releases', record.id, 'dist', 'page.txt')}"\n`);
  await promisify(execFile)('sftp', ['-F', remote.configFile, '-P', String(remote.port), '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-b', batchFile, 'nexus-deploy-fixture'], { cwd: f.root, timeout: 10_000 });
  assert.ok(remote.protocols.has('sftp'), 'the same fixture also accepts actual OpenSSH SFTP uploads');
  await writeFile(join(remote.remoteRoot, 'releases', record.id, 'dist', 'page.txt'), 'corrupted fixture');
  await assert.rejects(run(checksumCommand(record)), error => (error as { code?: number }).code === 1);
  assert.equal((await readFile(join(remote.remoteRoot, 'releases', record.id, '.nexus-state', 'failed', 'checksum'), 'utf8')).trim(), '1');
  await assert.rejects(access(join(remote.remoteRoot, 'releases', record.id, '.nexus-state', 'done', 'checksum')));
  await assert.rejects(access(join(remote.remoteRoot, 'current'))); assert.deepEqual(remote.errors, []);
});

test('restart marks interrupted operations unknown and repeated request ids never replay preparation', async t => {
  const f = await serviceFixture(t); const accepted = await f.service.action(f.input('prepare')); await f.jobs[0]!.done;
  const release = f.store.release(accepted.releaseId!)!; const request = f.input('publish', release.id);
  await f.store.putOperation({ requestId: request.requestId, sourceTaskId: request.sourceTaskId, ownerSession: request.ownerSession, action: request.action,
    digest: createHash('sha256').update(JSON.stringify(deployActionSchema.parse(request))).digest('hex'), at: Date.now() });
  await f.store.update(release.id, row => ({ phase: 'publishing', remoteStarted: true, steps: [...row.steps, { name: 'deploy', command: 'fixture', state: 'running', executed: true, output: '', startedAt: Date.now(), source: 'native' }] }));
  const reopened = new DeploymentStore(f.domain); await reopened.markInterrupted();
  assert.equal(reopened.release(release.id)!.phase, 'unconfirmed'); assert.equal(reopened.release(release.id)!.steps.at(-1)!.state, 'unknown');
  const service = new DeploymentService(f.ctx, reopened, { source: f.source });
  const result = await service.action(request); assert.equal(result.unconfirmed, true); assert.equal(f.jobs.length, 1); await service.close();
});

test('online probes validate target and symlink identities and preserve a previous configuration revision', () => {
  const target = { id: `dt-${randomUUID()}`, revision: 2, config: targetConfig(), project: '/p', createdBy: 'owner', createdAt: 1, updatedAt: 1 };
  const metadata = { protocol: 1, releaseId: `rel-${randomUUID()}`, previewHash: 'a'.repeat(64), sourceSha256: 'b'.repeat(64), artifactsSha256: 'c'.repeat(64), targetId: target.id, targetRevision: 1, files: 1 };
  assert.equal(parseProbe(probeText(JSON.stringify(metadata), `${target.config.remoteRoot}/releases/${metadata.releaseId}`), target).active?.targetRevision, 1);
  assert.throws(() => parseProbe(probeText(JSON.stringify(metadata), '/other/application'), target), /链接与版本/);
  assert.throws(() => parseProbe(probeText() + 'NEXUS_ACTIVE=null\n', target), /唯一身份/);
  assert.throws(() => parseProbe(probeText() + 'NEXUS_DONE=unknown\n', target), /步骤名称/);
});

test('unchecked, failed, superseded and changed-goal source tasks cannot be treated as publishable', async t => {
  const f = await serviceFixture(t);
  for (const result of [{ ...f.task.result!, verification: 'not-run' as const }, { ...f.task.result!, verifyOk: false }, { ...f.task.result!, execution: 'stopped' as const }])
    assert.match(sourceProblem({ ...f.task, result }, f.source)!, /独立检查通过/);
  f.tasks.set('ct-00000002', { ...f.task, id: 'ct-00000002', resumedFrom: f.task.id }); assert.match(sourceProblem(f.task, f.source)!, /后续执行/);
  f.tasks.delete('ct-00000002'); f.task.nativeGoal = { id: 'old-goal', revision: 1, objective: 'old goal' };
  const view = await f.service.view(f.task.id, f.task.ownerSession); assert.equal(view.task.canPrepare, false); assert.match(view.task.reason!, /原生目标已变化/);
});
