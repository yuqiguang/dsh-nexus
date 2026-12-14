import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { runAntigravityTask } from '../src/coders/antigravity.js';
import { antigravityAcpArgs, antigravityWorkspace, prepareAntigravityLaunch, ANTIGRAVITY_STRICT_PROBLEM, type AntigravityLaunch } from '../src/coders/antigravity-config.js';
import { antigravityBinary, antigravityManifest, antigravityPlatform, extractAntigravity, installAntigravity } from '../src/coders/antigravity-install.js';
import { CoderInstaller, detectAntigravity, managedLayout, readMarker } from '../src/coders/install.js';
import { CoderSettingsStore, defaultSettings, redact } from '../src/coders/settings.js';
import { CodersManager } from '../src/coders/manager.js';
import { MANAGED_PACKAGES } from '../src/coders/install-shared.js';
import { recordAntigravityUpdate } from '../src/coders/antigravity-transcript.js';
import { taskTranscript } from '../src/coders/transcript.js';
import { MemoryRecords } from './helpers.js';
import { fakeGemini, geminiTask, geminiToolsClient } from './gemini-fixture.js';

const host = { platform: 'linux' as const, arch: 'x64', musl: false };
const launch = (root: string): AntigravityLaunch => ({ command: 'scripted-agy', home: join(root, 'agy-home'), env: { PATH: process.env.PATH, GEMINI_API_KEY: 'opaque-fixture-provider-key' } });
const initialized = { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [{ id: 'gemini-api-key' }] };
const allow = async () => ({ behavior: 'allow' as const });

test('Antigravity runs actual MCP file operations and commands through review, then restores its exact conversation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-agy-flow-')); t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'project'); await mkdir(cwd);
  const requests: string[] = [], ids: string[] = [];
  for (const resume of [false, true]) {
    let connection: any;
    const fake = fakeGemini(async (message, io) => {
      if (message.method === 'initialize') io.reply(message, initialized);
      if (message.method === 'authenticate') { assert.equal(message.params.methodId, 'gemini-api-key'); io.reply(message, {}); }
      if (message.method === 'session/new' || message.method === 'session/load') {
        assert.equal(message.method, resume ? 'session/load' : 'session/new');
        assert.equal(message.params.cwd, antigravityWorkspace(launch(root).home, cwd));
        if (resume) assert.equal(message.params.sessionId, 'original-agy-session');
        connection = message.params; io.reply(message, resume ? {} : { sessionId: 'original-agy-session' });
      }
      if (message.method === 'session/prompt') {
        const client = await geminiToolsClient(connection);
        try {
          if (!resume) {
            await client.callTool({ name: 'write_file', arguments: { path: 'notes.txt', content: 'reviewed' } });
            const answer = await client.callTool({ name: 'ask_question', arguments: { question: 'Which database?' } });
            assert.match(JSON.stringify(answer), /SQLite/);
            const result = await client.callTool({ name: 'command', arguments: { command: 'node -e "console.log(require(\'fs\').readFileSync(\'notes.txt\', \'utf8\'))"' } });
            assert.match(JSON.stringify(result), /reviewed/);
          } else await client.callTool({ name: 'read_file', arguments: { path: 'notes.txt' } });
          await client.callTool({ name: 'report_result', arguments: { status: 'completed', text: resume ? 'resumed work' : 'verified work' } });
          io.push({ method: 'session/update', params: { sessionId: 'original-agy-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All requested work finished.' } } } });
          io.reply(message, { stopReason: 'end_turn' });
        } finally { await client.close(); }
      }
    });
    const outcome = await runAntigravityTask(geminiTask(cwd, { coder: 'antigravity', ...(resume ? { coderSessionId: 'original-agy-session' } : {}) }), {
      launch: launch(root), spawn: () => fake.transport, onSession: id => ids.push(id),
      decide: async request => { requests.push(request.kind); return request.kind === 'question' ? { behavior: 'allow', updatedInput: { answers: { 'Which database?': 'SQLite' } } } : { behavior: 'allow' }; },
    }).done;
    assert.equal(outcome.status, 'completed', outcome.detail); assert.equal(fake.closed, true);
  }
  assert.equal(await readFile(join(cwd, 'notes.txt'), 'utf8'), 'reviewed');
  assert.deepEqual(ids, ['original-agy-session', 'original-agy-session']);
  assert.ok(requests.includes('file-write')); assert.ok(requests.includes('command')); assert.ok(requests.includes('question'));
  const transcript = await taskTranscript(geminiTask(cwd, { coder: 'antigravity', coderSessionId: ids[0], createdAt: 0 }), { codex: [], claude: [], antigravity: [launch(root).home] });
  assert.ok(transcript.entries.some(entry => entry.body?.includes('All requested work finished.')));
});

test('Antigravity fails closed for native tools, replacement sessions, unavailable resume and strict mode', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-agy-boundaries-')); t.after(() => rm(root, { recursive: true, force: true }));
  for (const kind of ['native', 'replacement', 'missing-resume', 'strict']) {
    let starts = 0;
    const fake = fakeGemini((message, io) => {
      if (message.method === 'initialize') io.reply(message, { ...initialized, agentCapabilities: { loadSession: kind !== 'missing-resume' } });
      if (message.method === 'authenticate') io.reply(message, {});
      if (message.method === 'session/new' || message.method === 'session/load') io.reply(message, { sessionId: kind === 'replacement' ? 'replacement' : 'original' });
      if (message.method === 'session/prompt') io.push({ id: 'native-request', method: 'session/request_permission', params: {
        sessionId: 'original', toolCall: { title: 'nexus_coder command', rawInput: { command: 'touch unreviewed-file' } }, options: [{ kind: 'allow_once', optionId: 'allow' }],
      } });
    });
    const task = geminiTask(root, { coder: 'antigravity', ...(kind === 'replacement' || kind === 'missing-resume' ? { coderSessionId: 'original' } : {}) });
    if (kind === 'strict') task.permissions!.securityMode = 'strict';
    const outcome = await runAntigravityTask(task, { launch: launch(root), spawn: () => { starts++; return fake.transport; }, decide: async () => { throw new Error('unmonitored native requests must not reach review'); } }).done;
    assert.equal(outcome.status, 'failed');
    if (kind === 'strict') { assert.equal(starts, 0); assert.equal(outcome.detail, ANTIGRAVITY_STRICT_PROBLEM); }
    if (kind === 'native') assert.equal(fake.sent.find(message => message.id === 'native-request')?.result.outcome.outcome, 'cancelled');
    if (kind === 'replacement' || kind === 'missing-resume') assert.equal(fake.sent.some(message => message.method === 'session/prompt'), false);
  }
  await assert.rejects(readFile(join(root, 'unreviewed-file')));
});

test('Antigravity cancellation releases an unanswered question and preserves the session for continuation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-agy-cancel-')); t.after(() => rm(root, { recursive: true, force: true }));
  let asked!: () => void; const waiting = new Promise<void>(resolve => { asked = resolve; }); let hooks: ReturnType<typeof runAntigravityTask>;
  const fake = fakeGemini(async (message, io) => {
    if (message.method === 'initialize') io.reply(message, initialized);
    if (message.method === 'authenticate') io.reply(message, {});
    if (message.method === 'session/new') io.reply(message, { sessionId: 'cancel-session' });
    if (message.method === 'session/prompt') {
      io.push({ method: 'session/update', params: { sessionId: 'cancel-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"status":"needs_input","text":"Which database?"}' } } } });
      io.reply(message, { stopReason: 'end_turn' });
    }
  });
  hooks = runAntigravityTask(geminiTask(root, { coder: 'antigravity' }), { launch: launch(root), spawn: () => fake.transport,
    decide: async (_request, signal) => { asked(); return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })); } });
  await waiting; hooks.cancel('cancelled by owner');
  assert.equal((await hooks.done).status, 'killed'); assert.equal(fake.closed, true);
  assert.equal(fake.sent.find(message => message.method === 'session/cancel')?.params.sessionId, 'cancel-session');
});

test('Antigravity config isolates project preferences and its transcripts redact keys and environment operations', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-agy-config-')); t.after(() => rm(root, { recursive: true, force: true }));
  const configured = launch(root), prepared = await prepareAntigravityLaunch(configured, root);
  assert.equal(prepared.launch.env.HOME, configured.home); assert.equal(prepared.cwd, antigravityWorkspace(configured.home, root));
  assert.deepEqual(antigravityAcpArgs(configured), ['acp', '--process-per-session', '--disable-telemetry', '--include-default-customizations=false']);
  const settings = JSON.parse(await readFile(join(configured.home, '.gemini/antigravity-cli/settings.json'), 'utf8'));
  assert.equal(settings.agentMode, ''); assert.ok(settings.permissions.deny.includes('command(*)')); assert.ok(settings.permissions.deny.includes('read_file(*)'));
  assert.deepEqual(settings.permissions.allow, ['mcp(nexus_coder/*)', 'mcp(nexus_web/*)']);
  assert.ok(!JSON.stringify(settings).includes(configured.env.GEMINI_API_KEY!));
  await recordAntigravityUpdate(configured.home, root, 'safe-session', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: configured.env.GEMINI_API_KEY } }, configured.env);
  await recordAntigravityUpdate(configured.home, root, 'safe-session', { sessionUpdate: 'tool_call', title: 'Read .env', rawInput: { path: '.env', content: 'private content' } }, configured.env);
  const record = geminiTask(root, { coder: 'antigravity', coderSessionId: 'safe-session', createdAt: 0 });
  const result = await taskTranscript(record, { codex: [], claude: [], antigravity: [configured.home] });
  assert.ok(!JSON.stringify(result).includes(configured.env.GEMINI_API_KEY!)); assert.ok(!JSON.stringify(result).includes('private content'));
  assert.ok(result.entries.some(entry => entry.body?.includes('环境配置内容已隐藏')));
  const other = await taskTranscript({ ...record, cwd: join(root, 'other-project') }, { codex: [], claude: [], antigravity: [configured.home] });
  assert.equal(other.entries.length, 0);
});

test('old settings retain Gemini preferences while Antigravity saves, redacts and clears its own key', async () => {
  const records = new MemoryRecords(), original: any = { ...defaultSettings(), revision: 3, defaultCoder: 'gemini' };
  original.gemini.apiKey = 'existing-gemini-secret'; delete original.antigravity; records.values.set('coders', original);
  const store = new CoderSettingsStore(records), migrated = await store.read();
  assert.equal(migrated.defaultCoder, 'gemini'); assert.equal(migrated.gemini.apiKey, 'existing-gemini-secret'); assert.equal(Object.hasOwn(original, 'antigravity'), false);
  const saved = await store.save(3, { defaultCoder: 'antigravity', antigravity: { source: 'system', model: 'fixture-model', baseUrl: ' https://gateway.example/google/ ', apiKey: 'new-agy-key' } });
  assert.equal(saved.antigravity.baseUrl, 'https://gateway.example/google');
  assert.equal(redact(saved).antigravity.baseUrl, saved.antigravity.baseUrl);
  assert.equal(redact(saved).antigravity.apiKeyConfigured, true); assert.ok(!JSON.stringify(redact(saved)).includes('new-agy-key'));
  const legacySave = await store.save(4, { gemini: { apiKey: '' } }); assert.equal(legacySave.antigravity.apiKey, 'new-agy-key');
  assert.equal(legacySave.antigravity.baseUrl, saved.antigravity.baseUrl);
  await assert.rejects(store.save(4, { antigravity: { apiKey: 'stale' } }), /configuration_changed/);
  const cleared = await store.clearSecret(5, 'antigravity'); assert.equal(cleared.antigravity.apiKey, ''); assert.equal(cleared.gemini.apiKey, 'existing-gemini-secret');
  assert.equal(cleared.antigravity.baseUrl, saved.antigravity.baseUrl);
  for (const baseUrl of ['ftp://gateway.example', 'https://user:password@gateway.example', 'https://gateway.example?key=secret', 'https://gateway.example#fragment']) {
    await assert.rejects(store.save(6, { antigravity: { baseUrl } }), /invalid_endpoint/);
  }
  const oldClient = await store.save(6, { antigravity: { model: 'other-model' } });
  assert.equal(oldClient.antigravity.baseUrl, saved.antigravity.baseUrl, 'old clients preserve the endpoint when they omit the field');
  assert.equal((await store.save(7, { antigravity: { baseUrl: '' } })).antigravity.baseUrl, undefined);
});

test('manager detects the official agy command, dispatches its separate runtime and rejects strict mode', { skip: process.platform === 'win32' ? 'POSIX executable fixture' : false }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-agy-manager-')); t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'); await mkdir(bin); await writeFile(join(bin, 'agy'), '#!/bin/sh\necho "Antigravity CLI 1.5.21"\n'); await chmod(join(bin, 'agy'), 0o755);
  const layout = managedLayout(join(root, 'managed')), store = new CoderSettingsStore(new MemoryRecords());
  await store.save(0, { defaultCoder: 'antigravity', antigravity: { source: 'system', apiKey: 'manager-key', baseUrl: 'https://gateway.example/google' } });
  const manager = new CodersManager({ layout, store, installer: new CoderInstaller(layout), profileRoots: [root], env: { PATH: bin, GOOGLE_GEMINI_BASE_URL: 'https://unselected.example', AGY_LLM_GATEWAY_URL: 'https://unselected.example' }, detect: { host, pluginSdk: async () => undefined } });
  const runtime = (await manager.runtime()).antigravity!; assert.ok(!('error' in runtime));
  assert.equal(runtime.command, join(bin, 'agy')); assert.equal(runtime.home, layout.antigravityHome); assert.equal(runtime.env.GEMINI_API_KEY, 'manager-key');
  assert.equal(runtime.env.GOOGLE_GEMINI_BASE_URL, 'https://gateway.example/google');
  assert.equal(runtime.env.AGY_LLM_GATEWAY_URL, undefined);
  const prepared = await prepareAntigravityLaunch(runtime, root);
  assert.equal(prepared.launch.env.GOOGLE_GEMINI_BASE_URL, runtime.env.GOOGLE_GEMINI_BASE_URL);
  const view = await manager.view(); assert.equal(view.antigravity.ready, true); assert.equal(view.antigravity.credentialState, 'configured'); assert.match(view.antigravityLogin!.command, /acp --login/);
  assert.deepEqual(manager.sessionHomes().antigravity, [layout.antigravityHome]);
  assert.equal('error' in (await manager.runtime('strict')).antigravity!, true);
  assert.equal((await detectAntigravity(layout, { env: { PATH: bin }, host })).system.version, '1.5.21');
  await manager.handle('clear-secret', { revision: 1, coder: 'antigravity' });
  assert.match(((await manager.runtime()).antigravity as { error: string }).error, /Base URL.*API key/);
  assert.equal((await manager.view()).antigravity.credentialState, 'missing');
  await manager.handle('save', { revision: 2, config: { antigravity: { baseUrl: '' } } });
  const official = (await manager.runtime()).antigravity!; assert.ok(!('error' in official));
  assert.equal(official.env.GOOGLE_GEMINI_BASE_URL, undefined, 'clearing the endpoint restores the official service without inheriting an environment override');
});

function archive(content: string, type = '0'): Buffer {
  const header = Buffer.alloc(512); header.write('antigravity'); header.write(Buffer.byteLength(content).toString(8).padStart(11, '0') + '\0', 124); header.write(type, 156);
  return gzipSync(Buffer.concat([header, Buffer.from(content), Buffer.alloc((512 - Buffer.byteLength(content) % 512) % 512), Buffer.alloc(1024)]));
}

test('native install verifies the manifest, digest, executable version and marker without invoking npm', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-agy-install-')); t.after(() => rm(root, { recursive: true, force: true }));
  const payload = archive('fixture executable'), sha512 = createHash('sha512').update(payload).digest('hex');
  const version = MANAGED_PACKAGES.antigravity.version, url = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/fixture.tar.gz';
  const get: typeof fetch = async input => String(input).includes('/manifests/') ? new Response(JSON.stringify({ version, url, sha512 })) : new Response(new Uint8Array(payload));
  let npm = 0; const layout = managedLayout(root);
  const installer = new CoderInstaller(layout, async () => { npm++; throw new Error('must not invoke npm'); }, async () => {}, Date.now, host, 60_000,
    (layout, host, version, progress, signal) => installAntigravity(layout, host, version, progress, signal, { fetch: get, probe: async () => ({ ok: true, output: `Antigravity CLI ${version}` }) }));
  await installer.start('antigravity'); assert.equal(installer.progress()!.phase, 'installed', installer.progress()!.error); assert.equal(npm, 0);
  assert.equal(await readFile(antigravityBinary(layout, host), 'utf8'), 'fixture executable'); assert.equal((await readMarker(layout, 'antigravity'))!.version, version);
  assert.ok(!(await readdir(root)).some(name => name.startsWith('.antigravity-install-')));
  for (const bad of ['checksum', 'version', 'symlink']) {
    const progress = { coder: 'antigravity' as const, phase: 'installing' as const, startedAt: 0, log: '' };
    const fetchBad: typeof fetch = async input => String(input).includes('/manifests/')
      ? new Response(JSON.stringify({ version, url, sha512: bad === 'checksum' ? '0'.repeat(128) : sha512 })) : new Response(new Uint8Array(payload));
    if (bad === 'symlink') { const path = join(root, 'bad.tgz'); await writeFile(path, archive('target', '2')); await assert.rejects(extractAntigravity(path, join(root, 'bad-exe'), new AbortController().signal), /archive_invalid/); }
    else await assert.rejects(installAntigravity(layout, host, version, progress, new AbortController().signal, { fetch: fetchBad, probe: async () => ({ ok: true, output: '1.5.20' }) }), bad === 'checksum' ? /checksum_mismatch/ : /version_mismatch/);
    assert.equal(await readFile(antigravityBinary(layout, host), 'utf8'), 'fixture executable');
  }
  assert.throws(() => antigravityManifest({ version, url: 'https://untrusted.example/agy', sha512 }, version), /manifest_invalid/);
  assert.throws(() => antigravityManifest({ version, url, sha512 }, '1.5.20'), /version_unavailable/);
  assert.equal(antigravityPlatform({ ...host, arch: 'arm64', musl: true }), 'linux_arm64_musl');
});


test('Antigravity selects an advertised model and classifies authentication-required errors without exposing the key', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-agy-model-')); t.after(() => rm(root, { recursive: true, force: true }));
  for (const authenticated of [false, true]) {
    let selected = false;
    const fake = fakeGemini((message, io) => {
      if (message.method === 'initialize') io.reply(message, initialized);
      if (message.method === 'authenticate') {
        if (authenticated) io.reply(message, {});
        else io.push({ id: message.id, error: { code: -32000, message: `Authentication required ${launch(root).env.GEMINI_API_KEY}` } });
      }
      if (message.method === 'session/new') io.reply(message, { sessionId: 'model-session', configOptions: [{ id: 'model', category: 'model', options: [{ name: 'Models', options: [{ value: 'advertised-model', name: 'Advertised' }] }] }] });
      if (message.method === 'session/set_config_option') { selected = true; assert.equal(message.params.value, 'advertised-model'); io.reply(message, {}); }
      if (message.method === 'session/prompt') {
        assert.equal(selected, true);
        io.push({ method: 'session/update', params: { sessionId: 'model-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"status":"completed","text":"model selected"}' } } } });
        io.reply(message, { stopReason: 'end_turn' });
      }
    });
    const result = await runAntigravityTask(geminiTask(root, { coder: 'antigravity' }), { launch: { ...launch(root), model: 'advertised-model' }, spawn: () => fake.transport, decide: allow }).done;
    assert.equal(result.status, authenticated ? 'completed' : 'failed');
    if (!authenticated) { assert.equal(result.providerFailure?.kind, 'authentication'); assert.ok(!JSON.stringify(result).includes(launch(root).env.GEMINI_API_KEY!)); }
  }
});
