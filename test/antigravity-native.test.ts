import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAntigravityTask } from '../src/coders/antigravity.js';
import { geminiTask } from './gemini-fixture.js';

const binary = process.env.NEXUS_ANTIGRAVITY_CLI;

test('official Antigravity sends its model request and API key to the configured Base URL', {
  skip: binary ? false : 'set NEXUS_ANTIGRAVITY_CLI to the official agy executable', timeout: 45_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-agy-gateway-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'project'); await mkdir(cwd);
  const requests: { url: string; method?: string; key?: string }[] = [];
  const key = 'synthetic-local-gateway-key';
  const server = createServer((request, response) => {
    request.resume();
    requests.push({ url: request.url!, method: request.method, key: request.headers['x-goog-api-key'] as string | undefined });
    // A provider rejection stops the real CLI without spending tokens or contacting an account.
    response.writeHead(401, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: { code: 401, status: 'UNAUTHENTICATED', message: 'local fixture rejects the synthetic key' } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const port = (server.address() as { port: number }).port;
  const run = runAntigravityTask(geminiTask(cwd, { coder: 'antigravity' }), {
    launch: { command: binary!, home: join(root, 'home'), env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      GEMINI_API_KEY: key, GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${port}/gateway`,
    } }, decide: async () => ({ behavior: 'deny', message: 'the gateway check does not execute tools' }),
  });
  const timer = setTimeout(() => run.cancel('native gateway check timed out'), 30_000);
  t.after(() => { clearTimeout(timer); run.cancel('gateway check cleanup'); });
  const outcome = await run.done;
  clearTimeout(timer);
  assert.ok(requests.length > 0, outcome.detail ?? 'no model request reached the custom endpoint');
  assert.ok(requests.every(request => request.url.startsWith('/gateway/')), 'the custom path prefix is preserved');
  assert.ok(requests.some(request => request.method === 'POST'), 'the CLI sends a model request');
  t.diagnostic('native model endpoint: ' + [...new Set(requests.map(request => new URL(request.url, 'http://fixture').pathname))].join(', '));
  assert.ok(requests.some(request => request.key === key || new URL(request.url, 'http://fixture').searchParams.get('key') === key));
  assert.equal(outcome.status, 'failed', 'the fixture deliberately rejects authentication');
  assert.ok(!JSON.stringify(outcome).includes(key), 'provider diagnostics redact the key');
});
