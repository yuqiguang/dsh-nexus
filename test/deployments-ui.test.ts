import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { act, createElement } from 'react';
import { JSDOM } from 'jsdom';
import { ProjectDeployments, type DeploymentApi } from '../src/client/Deployments.js';
import { targetSchema, releaseSchema, type DeploymentActionInput, type DeploymentActionResult, type DeploymentView } from '../src/deploy/types.js';
import { randomUUID } from 'node:crypto';

function fixture(): DeploymentView {
  const target = targetSchema.parse({ id: `dt-${randomUUID()}`, revision: 1, project: '/project', createdBy: 'owner', createdAt: 1, updatedAt: 1,
    config: { name: 'Example target', sshHost: 'example', remoteRoot: '/srv/example', artifacts: ['dist'], deployCommand: 'sh deploy.sh', healthCommand: 'sh health.sh' } });
  const release = releaseSchema.parse({ id: `rel-${randomUUID()}`, revision: 7, kind: 'release', ownerSession: 'owner', cwd: '/project', workspace: '/project',
    sourceTaskId: 'ct-00000001', sourceRevision: { kind: 'git', cwd: '/project', head: 'commit-1', sha256: 'a'.repeat(64), workingSha256: 'b'.repeat(64), capturedAt: 1, files: 1 },
    target, phase: 'ready', createdAt: 1, updatedAt: 1, artifacts: [{ path: 'dist/page.html', size: 20, sha256: 'c'.repeat(64), mode: '0644' }],
    previewHash: 'd'.repeat(64), artifactsSha256: 'e'.repeat(64), expectedCurrent: null, steps: [], remoteStarted: false, origin: 'channel', message: 'Preview ready' });
  return { task: { id: release.sourceTaskId, ownerSession: 'owner', cwd: '/project', workspace: '/project', sourceSha256: 'a'.repeat(64), canPrepare: true },
    targets: [target], releases: [release], operations: [], online: [] };
}
async function render(t: TestContext, api: DeploymentApi) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' });
  const globals = { window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  const { createRoot } = await import('react-dom/client'); const root = createRoot(dom.window.document.getElementById('root')!);
  t.after(async () => { await act(async () => root.unmount()); dom.window.close(); for (const [key, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
  } });
  await act(async () => root.render(createElement(ProjectDeployments, { sourceTaskId: 'ct-00000001', ownerSession: 'owner', api })));
  const button = (label: string) => [...dom.window.document.querySelectorAll('button')].find(button => button.textContent === label)!;
  return { document: dom.window.document, button, click: (label: string) => act(async () => button(label).click()),
    submit: () => act(async () => { const form = dom.window.document.querySelector('form')!; form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); }) };
}
const result = (input: DeploymentActionInput, change: Partial<DeploymentActionResult> = {}): DeploymentActionResult => ({ requestId: input.requestId,
  sourceTaskId: input.sourceTaskId, ownerSession: input.ownerSession, action: input.action, ok: true, message: 'Accepted', ...change });

test('deployment publication needs an explicit preview confirmation and double clicks dispatch one bound request', async t => {
  const view = fixture(), requests: DeploymentActionInput[] = []; let finish!: (value: DeploymentActionResult) => void;
  const api: DeploymentApi = async <T,>(method: string, payload: unknown) => {
    if (method === 'get') return structuredClone(view) as T;
    assert.equal(method, 'action'); requests.push(payload as DeploymentActionInput); return new Promise<DeploymentActionResult>(resolve => { finish = resolve; }) as Promise<T>;
  };
  const f = await render(t, api); await f.click('发布这个预览'); assert.equal(requests.length, 0);
  assert.match(f.document.body.textContent!, /明确产物上传到独立版本目录/);
  await act(async () => { f.button('确认操作').click(); f.button('确认操作').click(); }); assert.equal(requests.length, 1);
  const request = requests[0]!, release = view.releases[0]!;
  for (const key of ['ownerSession', 'cwd', 'workspace'] as const) assert.equal(request[key], release[key]);
  assert.equal(request.previewHash, release.previewHash); assert.equal(request.releaseRevision, release.revision); assert.equal(request.sourceSha256, release.sourceRevision.sha256);
  await act(async () => finish(result(request, { releaseId: release.id, jobId: 'deployment-own' }))); assert.equal(f.document.querySelector('form'), null);
});

test('an explicitly unconfirmed deployment response disables publication and queries the same receipt without replay', async t => {
  const view = fixture(), requests: DeploymentActionInput[] = [], queries: { requestId: string }[] = [];
  const api: DeploymentApi = async <T,>(method: string, payload: unknown) => {
    if (method === 'get') return structuredClone(view) as T;
    if (method === 'action') { const input = payload as DeploymentActionInput; requests.push(input); return result(input, { ok: false, unconfirmed: true, releaseId: view.releases[0]!.id, message: 'Accepted status not confirmed' }) as T; }
    assert.equal(method, 'action-receipt'); queries.push(payload as { requestId: string }); return result(requests[0]!, { releaseId: view.releases[0]!.id, jobId: 'deployment-original' }) as T;
  };
  const f = await render(t, api); await f.click('发布这个预览'); await f.submit();
  assert.equal(f.button('发布这个预览').disabled, true); assert.equal(f.button('读取执行日志').disabled, false);
  await f.click('查询原部署操作回执'); assert.deepEqual(queries.map(row => row.requestId), [requests[0]!.requestId]); assert.equal(requests.length, 1);
  assert.equal(f.button('发布这个预览').disabled, false);
});

test('a lost publication response permits only receipt reads and a new reconciliation after the original record is located', async t => {
  const view = fixture(), requests: DeploymentActionInput[] = [];
  const api: DeploymentApi = async <T,>(method: string, payload: unknown) => {
    if (method === 'get') return structuredClone(view) as T;
    const input = payload as DeploymentActionInput; assert.equal(method, 'action'); requests.push(input);
    if (input.action === 'publish') {
      view.releases[0] = { ...view.releases[0]!, phase: 'unconfirmed', remoteStarted: true, jobRequestId: input.requestId };
      throw new Error('connection_failed');
    }
    assert.equal(input.action, 'reconcile'); return result(input, { releaseId: view.releases[0]!.id }) as T;
  };
  const f = await render(t, api); await f.click('发布这个预览'); await f.submit();
  assert.match(f.document.body.textContent!, /受理结果尚未确认/); assert.equal(f.button('准备发布预览').disabled, true);
  assert.equal(f.button('核对原发布的线上状态').disabled, false);
  await f.click('核对原发布的线上状态'); assert.deepEqual(requests.map(row => row.action), ['publish', 'reconcile']);
  assert.notEqual(requests[0]!.requestId, requests[1]!.requestId); assert.equal(requests[1]!.releaseId, requests[0]!.releaseId);
});
