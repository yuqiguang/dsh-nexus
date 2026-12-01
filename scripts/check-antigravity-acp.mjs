import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { antigravityAcpArgs, antigravityTaskSettings, prepareAntigravityLaunch } from '../dist/src/coders/antigravity-config.js';
import { spawnAcpProcess } from '../dist/src/coders/gemini-process.js';

// Official binary check: initialize only. No authentication, session, or model request.
const binary = process.env.NEXUS_ANTIGRAVITY_CLI ?? 'agy';
const env = Object.fromEntries(['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'TMPDIR', 'TEMP', 'TMP']
  .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
const root = await mkdtemp(join(tmpdir(), 'nexus-agy-native-'));
let native, deadline;
try {
  const { stdout: version } = await promisify(execFile)(binary, ['--version'], { env, timeout: 10_000 });
  const home = join(root, 'home');
  const prepared = await prepareAntigravityLaunch({ command: binary, home, env }, join(root, 'project'));
  native = spawnAcpProcess(prepared.cwd, { ...prepared.launch, args: antigravityAcpArgs(prepared.launch) });
  native.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: 1, clientInfo: { name: 'dsh-nexus-check', version: '0.2.77' }, clientCapabilities: {},
  } }));
  const reply = await Promise.race([
    (async () => {
      for await (const line of native.lines) {
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1) return message;
      }
      throw new Error(`Antigravity exited before initialize: ${native.diagnostic ?? ''}`);
    })(),
    new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('Antigravity initialize timeout')), 20_000); }),
  ]);
  assert.equal(reply.result?.protocolVersion, 1, JSON.stringify(reply));
  const initialized = reply.result;
  assert.match(initialized.agentInfo.name, /Antigravity/);
  assert.ok(version.trim().split(/\s+/).includes(initialized.agentInfo.version), 'ACP and executable versions match');
  assert.equal(initialized.agentCapabilities.loadSession, true);
  assert.equal(initialized.agentCapabilities.mcpCapabilities.http, true);
  for (const id of ['oauth-personal', 'gemini-api-key']) {
    assert.ok(initialized.authMethods.some(method => method.id === id), `advertises ${id} authentication`);
  }
  const config = join(home, '.gemini', 'antigravity-cli');
  assert.deepEqual(JSON.parse(await readFile(join(config, 'settings.json'), 'utf8')), antigravityTaskSettings(false));
  assert.ok((await readdir(join(config, 'log'))).some(name => name.endsWith('.log')), 'logs use the private home');
  console.log(JSON.stringify({ ok: true, version: initialized.agentInfo.version, protocolVersion: 1,
    httpMcp: true, loadSession: true, privateHome: true, defaultCustomizations: false,
    authMethods: initialized.authMethods.map(method => method.id), modelRequests: 0 }));
} finally {
  clearTimeout(deadline);
  native?.kill();
  try {
    if (native) {
      let cleanupDeadline;
      try {
        const exited = await Promise.race([native.exited,
          new Promise(resolve => { cleanupDeadline = setTimeout(() => resolve(null), 6_000); })]);
        assert.notEqual(exited, null, 'Antigravity process cleanup completed');
      } finally { clearTimeout(cleanupDeadline); }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
}
