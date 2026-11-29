import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { act, createElement, type ComponentType } from 'react';
import { JSDOM } from 'jsdom';
import { coderTaskPanel, coderTaskRow, dispatchedTaskId, taskAddress, taskIdOf, type TaskApi } from '../src/client/CoderTasks.js';
import type { TaskDetailView } from '../src/coders/index.js';
import type { TaskActionInput, TaskActionResult, TaskControlsView } from '../src/coders/controls.js';

const detail = (overrides: Partial<TaskDetailView> = {}): TaskDetailView => ({
  id: 'ct-0000abcd', coder: 'codex', coderName: 'Codex', status: 'running', statusLabel: '运行中', active: true,
  description: '画一只骑自行车的鹈鹕', cwd: '/home/dev/workspace', createdAt: 1, updatedAt: 2, runningFor: '已运行 12 秒；最近一步在 3 秒前',
  activity: '执行：npm test', escalations: 0, autoAllowed: 2, decisions: [], trace: [{ at: 1, text: '执行：npm test' }],
  transcript: { entries: [], source: '/home/dev/.codex/sessions/x.jsonl' }, ...overrides,
});

function controls(overrides: Partial<TaskControlsView['actions']> = {}): TaskControlsView {
  const enabled = { enabled: true };
  return { binding: { id: 'ct-0000abcd', ownerSession: 'original-session', cwd: '/home/dev/workspace', workspace: '/home/dev/workspace', version: 'a'.repeat(64) },
    actions: { cancel: enabled, steer: enabled, resume: enabled, retry: { enabled: false }, verify: enabled, worktree: enabled,
      'request-commit': enabled, 'request-revert': enabled, ...overrides } };
}

async function render(t: TestContext, component: ComponentType<never>, props: Record<string, unknown>) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' });
  const globals = { window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(dom.window.document.getElementById('root')!);
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  await act(async () => root.render(createElement(component, props as never)));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  return Object.assign(dom.window.document, { rerender: async (next: Record<string, unknown>) => {
    await act(async () => root.render(createElement(component, next as never)));
  } });
}

test('task addresses and the dispatched id round-trip', () => {
  assert.equal(taskIdOf(taskAddress('ct-0000abcd')), 'ct-0000abcd');
  assert.equal(taskIdOf('dsh-resource://file/x'), '');
  assert.equal(dispatchedTaskId([{ type: 'text', text: '已派发编码任务 ct-0000abcd，后台 job coder-1，状态：运行中。' }]), 'ct-0000abcd');
  assert.equal(dispatchedTaskId([{ type: 'text', text: '工作目录不存在' }]), undefined);
});

test('task details show runtime failures and old behavior evidence without turning them into a successful delivery', async t => {
  const document = await render(t, coderTaskPanel(async () => detail({ active: false, status: 'completed',
    diagnostics: { taskId: 'ct-0000abcd', mode: 'standard', stages: [{ name: '模型运行', state: 'failed', detail: '模型凭据已失效' }], next: '检查账号后续接' },
    quality: { state: 'stale', message: '已有复核属于旧版本', evidence: [{ at: 1, revision: 'a'.repeat(64), kind: 'screenshot',
      path: '/home/dev/workspace/result.png', note: '旧结果截图', current: false }] } })) as ComponentType<never>,
    { useTabInfo: () => ({ tab: { contentId: taskAddress('ct-0000abcd'), visible: true } }) });
  assert.match(document.body.textContent!, /模型运行：失败或受阻；模型凭据已失效/);
  assert.match(document.body.textContent!, /已有复核属于旧版本/);
  assert.match(document.body.textContent!, /截图：旧版本或文件已变化/);
  assert.doesNotMatch(document.querySelector('[aria-label="交付质量"]')!.textContent!, /可以交付/);
});

test('the desktop task row exposes a channel delivery warning while native approval stays pending', async t => {
  const document = await render(t, coderTaskRow(() => {}, async () => detail({ status: 'waiting-user', statusLabel: '等待用户回答',
    pending: { at: 1, summary: '运行检查' }, channelWarning: '本会话有审批未完整送达微信，请在电脑端处理。' })) as ComponentType<never>,
    { phase: 'result', block: { content: [{ type: 'text', text: '已派发编码任务 ct-0000abcd' }] } });
  assert.match(document.querySelector('[role="alert"]')!.textContent!, /未完整送达微信/);
  assert.match(document.body.textContent!, /等待用户回答/);
});

test('finished task details open the owning session and refresh versioned goal acceptance without dispatching work', async t => {
  const opened: string[] = [];
  let reads = 0;
  const api: TaskApi = async () => detail({ ownerSession: 'original-session', active: false, status: 'completed',
    brief: { id: 'goal', revision: 1, objective: '旧目标', constraints: '', acceptance: [{ id: 'a1', text: '旧验收项' }] },
    goal: { id: 'goal', revision: 2, report: ++reads === 1 ? '当前目标：检查通过；业务验收待确认' : '当前目标：用户已确认' } });
  const document = await render(t, coderTaskPanel(api, id => opened.push(id)) as ComponentType<never>,
    { useTabInfo: () => ({ tab: { contentId: taskAddress('ct-0000abcd'), visible: true } }) });
  assert.match(document.body.textContent!, /此任务属于旧目标版本 v1/);
  assert.match(document.body.textContent!, /业务验收待确认/);
  const click = (label: string) => act(async () => { [...document.querySelectorAll('button')].find(button => button.textContent === label)!.click(); });
  await click('回到所属会话');
  assert.deepEqual(opened, ['original-session']); assert.equal(reads, 1);
  await click('刷新结果');
  assert.equal(reads, 2); assert.match(document.body.textContent!, /用户已确认/);
});

test('the coder_task row shows the task and opens its panel; a refused dispatch says why', async t => {
  const opened: string[] = [];
  const asked: [string, boolean][] = [];
  const api: TaskApi = async (id, brief) => { asked.push([id, brief]); return detail({ status: 'waiting-user', statusLabel: '等待用户回答', activity: undefined, pending: { at: 1, summary: '命令：git push' } }); };
  const document = await render(t, coderTaskRow(address => { opened.push(address); }, api) as ComponentType<never>,
    { phase: 'result', block: { content: [{ type: 'text', text: '已派发编码任务 ct-0000abcd，后台 job coder-1，状态：运行中。' }], isError: false } });
  assert.match(document.body.textContent!, /Codex 任务 ct-0000abcd/);
  assert.match(document.body.textContent!, /等待用户回答/);
  assert.match(document.body.textContent!, /等你回答：命令：git push/);
  assert.deepEqual(asked, [['ct-0000abcd', true]], 'the row asks for status only');
  await act(async () => { (document.querySelector('.nexus-coder-row-open') as HTMLButtonElement).click(); });
  assert.deepEqual(opened, ['dsh-resource://nexus-coder-task/ct-0000abcd']);
});

test('a refused or still-dispatching coder_task row reads no task', async t => {
  const api: TaskApi = async () => { throw new Error('should not be called'); };
  const refused = await render(t, coderTaskRow(() => {}, api) as ComponentType<never>, { phase: 'result', block: { content: [{ type: 'text', text: '工作目录不存在：/x' }], isError: true } });
  assert.match(refused.body.textContent!, /编码任务没有派发工作目录不存在：\/x/);
});

test('the task panel shows the standing and the coder\'s own process, folding outputs, thinking and diffs', async t => {
  const asked: [string, boolean][] = [];
  const api: TaskApi = async (id, brief) => {
    asked.push([id, brief]);
    return detail({ status: 'completed', statusLabel: '已完成', active: false, runningFor: undefined, activity: undefined,
      decisions: ['[硬规则·拒绝] Bash: cat ~/.ssh/id_rsa — 命令涉及凭据或密钥文件'],
      result: { summary: '做好了动画版。', changedFiles: ['/home/dev/workspace/pelican.html'], outsideRoots: [], verifyOk: true, execution: 'completed', verification: 'passed' },
      transcript: { source: '/x.jsonl', entries: [
        { at: 1, kind: 'user', title: '发给 Codex', body: '画一只骑自行车的鹈鹕' },
        { at: 2, kind: 'message', title: 'Codex 说', body: '先看看工作区里有什么。' },
        { at: 3, kind: 'reasoning', title: 'Codex 思考', body: '也许先列目录' },
        { at: 4, kind: 'command', title: 'ls -la', body: 'pelican-bicycle.svg', exitCode: 0, durationMs: 1200 },
        { at: 5, kind: 'interrupted', title: '这一回合被打断' },
        { at: 6, kind: 'edit', title: '改文件：pelican.html', body: '--- pelican.html\n+<svg/>' },
      ] } });
  };
  const document = await render(t, coderTaskPanel(api) as ComponentType<never>,
    { useTabInfo: () => ({ tab: { contentId: 'dsh-resource://nexus-coder-task/ct-0000abcd', visible: true } }) });
  const text = document.body.textContent!;
  assert.deepEqual(asked, [['ct-0000abcd', false]], 'a finished task is read once, with its process');
  for (const expected of ['Codex 任务 ct-0000abcd', '已完成', '做好了动画版。', '改动文件 1 个，验证通过', '/home/dev/workspace/pelican.html', '监工的决定',
    '先看看工作区里有什么。', 'ls -la', '退出码 0，1.2 秒', '这一回合被打断', '改文件：pelican.html']) assert.ok(text.includes(expected), expected);
  const folded = [...document.querySelectorAll('.nexus-coder-entry details')];
  assert.equal(folded.length, 3, 'thinking, output and diff are folded');
  assert.ok(folded.every(element => !(element as HTMLDetailsElement).open));
  assert.equal(document.querySelector('.nexus-coder-entry[data-kind="message"] .nexus-coder-entry-body')!.textContent, '先看看工作区里有什么。', 'messages are shown in full');
});

test('without the coder\'s log the panel falls back to the supervisor\'s steps', async t => {
  const api: TaskApi = async () => detail({ transcript: { entries: [], problem: '没有找到 Codex 的会话记录（t）。' } });
  const document = await render(t, coderTaskPanel(api) as ComponentType<never>,
    { useTabInfo: () => ({ tab: { contentId: 'dsh-resource://nexus-coder-task/ct-0000abcd', visible: true } }) });
  assert.match(document.body.textContent!, /没有找到 Codex 的会话记录（t）。下面是监工记下的步骤。/);
  assert.match(document.body.textContent!, /执行：npm test/);
  assert.match(document.body.textContent!, /已运行 12 秒；最近一步在 3 秒前/);
});

test('task-page cancellation requires an explicit action and duplicate clicks send only one bound request', async t => {
  const requests: TaskActionInput[] = [];
  let finish!: (result: TaskActionResult) => void;
  const doc = await render(t, coderTaskPanel(async () => detail({ ownerSession: 'original-session', controls: controls() }), undefined, undefined, {
    actionApi: input => { requests.push(input); return new Promise(resolve => { finish = resolve; }); },
  }) as ComponentType<never>, { useTabInfo: () => ({ tab: { contentId: taskAddress('ct-0000abcd'), visible: true } }) });
  const click = (label: string) => act(async () => { [...doc.querySelectorAll('button')].find(button => button.textContent === label)!.click(); });
  await click('取消任务'); assert.equal(requests.length, 0);
  await act(async () => { const button = [...doc.querySelectorAll('button')].find(button => button.textContent === '确认操作')!; button.click(); button.click(); });
  assert.equal(requests.length, 1); assert.equal(requests[0]!.action, 'cancel');
  for (const key of ['ownerSession', 'cwd', 'workspace', 'version'] as const) assert.equal(requests[0]![key], controls().binding[key]);
  await act(async () => finish({ requestId: requests[0]!.requestId, taskId: requests[0]!.id, action: 'cancel', ok: true, message: '已请求取消，等待停止。' }));
  assert.match(doc.body.textContent!, /已请求取消，等待停止/);
});

test('an uncertain task-page action is queried by the original request id without another mutation', async t => {
  const requests: TaskActionInput[] = [];
  const receiptRequests: string[] = [];
  const doc = await render(t, coderTaskPanel(async () => detail({ controls: controls() }), undefined, undefined, {
    actionApi: async input => { requests.push(input); throw new Error('connection_failed'); },
    receiptApi: async input => { receiptRequests.push(input.requestId); return { requestId: input.requestId, taskId: input.id, action: 'cancel', ok: true, message: '上次取消已受理。' }; },
  }) as ComponentType<never>, { useTabInfo: () => ({ tab: { contentId: taskAddress('ct-0000abcd'), visible: true } }) });
  const click = (label: string) => act(async () => { [...doc.querySelectorAll('button')].find(button => button.textContent === label)!.click(); });
  await click('取消任务'); await click('确认操作');
  assert.equal(requests.length, 1); assert.match(doc.body.textContent!, /操作结果尚未确认/);
  assert.equal(doc.querySelector('form'), null);
  assert.equal([...doc.querySelectorAll('button')].find(button => button.textContent === '取消任务')!.disabled, true);
  await click('查询操作回执'); assert.deepEqual(receiptRequests, [requests[0]!.requestId]); assert.equal(requests.length, 1);
  assert.match(doc.body.textContent!, /上次取消已受理/);
});

test('the panel keeps original native goal evidence separate from the current goal and opens task files in the original Forge session', async t => {
  const opened: [string, unknown][] = [];
  let versionReads = 0;
  const view = detail({ ownerSession: 'historical-owner', active: false, status: 'completed', controls: controls({ resume: { enabled: false, reason: '目标已更新' } }),
    nativeGoal: { available: true, relationship: 'replaced', atDispatch: { id: 'old-native', revision: 1, objective: '旧原生目标' },
      current: { id: 'new-native', revision: 2, objective: '当前原生目标', phase: 'blocked', maxGoalRounds: 12, roundsStarted: 3,
        blockedReason: { code: 'missing-input', message: '等待测试账号' } } },
    result: { summary: '完成', changedFiles: ['/project/src/app.ts'], outsideRoots: [], verification: 'passed', verifyOk: true },
    changes: { status: 'unchecked', message: '检查记录属于旧版本', forge: true, worktrees: true, repositoryRoot: '/project',
      files: [{ path: '/project/src/app.ts', relativePath: 'src/app.ts' }], pullRequests: [] } });
  const doc = await render(t, coderTaskPanel(async () => view, undefined, undefined, {
    openChanges: (address, params) => { opened.push([address, params]); },
    changesApi: async () => { versionReads++; return { ...view.changes!, status: 'changed', message: '检查后代码已变化，需要复验。' }; },
  }) as ComponentType<never>, { useTabInfo: () => ({ tab: { contentId: taskAddress(view.id), visible: true } }) });
  for (const text of ['旧原生目标', '当前原生目标', '所属会话已换成另一个目标', '等待测试账号']) assert.match(doc.body.textContent!, new RegExp(text));
  assert.equal(versionReads, 0);
  await act(async () => (doc.querySelector('.nexus-coder-file-link') as HTMLButtonElement).click());
  assert.deepEqual(opened, [['dsh-resource://forge-changes/historical-owner/local', { path: 'src/app.ts' }]]);
  await act(async () => [...doc.querySelectorAll('button')].find(button => button.textContent === '核对当前版本')!.click());
  assert.equal(versionReads, 1); assert.match(doc.body.textContent!, /检查后代码已变化/);
});

test('project task filters keep owner and native goal revisions and expose actual blocking reasons and source', async t => {
  const opened: string[] = [];
  const goal = { id: 'ng', revision: 2, objective: 'current', phase: 'active' as const, maxGoalRounds: 12, roundsStarted: 1 };
  const base = { ownerSession: 'original-session', coderName: 'Codex', cwd: '/project', updatedAt: 2, dependsOn: [], blockers: [] };
  const view = detail({ active: false, status: 'completed', project: { workspace: '/project', ownerSession: base.ownerSession,
    nativeGoal: { available: true, current: goal }, tasks: [
      { ...base, id: 'ct-00000001', description: 'old version done', status: 'completed', statusLabel: '已结束', active: false, origin: 'channel', nativeGoal: { ...goal, revision: 1 } },
      { ...base, id: 'ct-00000002', description: 'current queued', status: 'queued', statusLabel: '排队中', active: true, origin: 'desktop', nativeGoal: goal, blockers: ['等待前置任务验证'] },
      { ...base, id: 'ct-00000003', ownerSession: 'another-owner', description: 'another owner', status: 'running', statusLabel: '运行中', active: true, nativeGoal: goal },
      { ...base, id: 'ct-00000004', description: 'another goal', status: 'waiting-user', statusLabel: '等待用户回答', active: true,
        nativeGoal: { ...goal, id: 'different' }, pending: '运行检查', pendingReason: '当前缺少联网授权' },
    ] } });
  const doc = await render(t, coderTaskPanel(async () => view, undefined, id => opened.push(id)) as ComponentType<never>,
    { useTabInfo: () => ({ tab: { contentId: taskAddress(view.id), visible: true } }) });
  const panel = [...doc.querySelectorAll('details')].find(node => node.querySelector('summary')?.textContent?.startsWith('项目任务'))!;
  assert.match(panel.textContent!, /来源：手机消息渠道/); assert.match(panel.textContent!, /来源：电脑/);
  const choose = async (label: string, value: string) => act(async () => {
    const select = doc.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement;
    select.value = value; select.dispatchEvent(new doc.defaultView!.Event('change', { bubbles: true }));
  });
  await choose('任务目标范围', 'goal');
  assert.equal(panel.querySelectorAll('li').length, 2); assert.match(panel.textContent!, /ng v1/); assert.match(panel.textContent!, /ng v2/);
  assert.doesNotMatch(panel.textContent!, /another owner|another goal/);
  await choose('任务状态筛选', 'active');
  assert.equal(panel.querySelectorAll('li').length, 1); assert.match(panel.textContent!, /等待前置任务验证/);
  await act(async () => (panel.querySelector('li button') as HTMLButtonElement).click());
  assert.deepEqual(opened, ['ct-00000002']);
  await choose('任务目标范围', 'session'); await choose('任务状态筛选', 'attention');
  assert.equal(panel.querySelectorAll('li').length, 1); assert.match(panel.textContent!, /当前缺少联网授权/);
});

test('failed verification shows executed and unexecuted checks separately from the coder report', async t => {
  const api: TaskApi = async () => detail({ active: false, status: 'failed', statusLabel: '执行结束，验证失败',
    recovery: { title: '独立验证未通过', nextStep: '回到所属会话核对失败检查。', context: '可尝试在原上下文续接。', blockers: [], followingTasks: [] },
    result: { summary: '编码工具说已完成', detail: '已留下实现', execution: 'completed', verification: 'failed', verifyOk: false, changedFiles: [], outsideRoots: [],
      verifyChecks: [{ command: 'node unit.cjs', ok: true, executed: true, output: 'unit passed' },
        { command: 'node integration.cjs', ok: false, executed: true, output: 'assertion failed' },
        { command: 'node release.cjs', ok: false, executed: false, output: 'previous check failed' }], verifyOutput: '尚未完成所有检查' } });
  const doc = await render(t, coderTaskPanel(api) as ComponentType<never>, { useTabInfo: () => ({ tab: { contentId: taskAddress('ct-0000abcd'), visible: true } }) });
  for (const text of ['编码工具报告', '独立验证未通过', '执行说明：已留下实现', '通过：node unit.cjs', '失败：node integration.cjs', '未执行：node release.cjs', 'assertion failed', '尚未完成所有检查']) assert.ok(doc.body.textContent!.includes(text), text);
  assert.doesNotMatch(doc.body.textContent!, /失败：node release.cjs/);
});

test('legacy verification flags alone do not claim independently verified results', async t => {
  const api: TaskApi = async () => detail({ active: false, status: 'completed', result: { summary: 'done', verifyOk: true, changedFiles: [], outsideRoots: [] } });
  const doc = await render(t, coderTaskPanel(api) as ComponentType<never>, { useTabInfo: () => ({ tab: { contentId: taskAddress('ct-0000abcd'), visible: true } }) });
  assert.match(doc.body.textContent!, /尚未独立验证/);
  assert.doesNotMatch(doc.body.textContent!, /验证通过/);
});

test('following-task navigation reads a new record and clears the old recovery view while loading', async t => {
  const opened: string[] = [];
  let finish!: (view: TaskDetailView) => void;
  const api: TaskApi = async id => id === 'ct-0000abcd' ? detail({ active: false, status: 'interrupted', ownerSession: 'old-owner',
    recovery: { title: '旧任务已有后续', nextStep: '查看后续', blockers: [], followingTasks: ['ct-0000dcba'] } }) : new Promise(resolve => { finish = resolve; });
  const props = (id: string) => ({ useTabInfo: () => ({ tab: { contentId: taskAddress(id), visible: true } }) });
  const doc = await render(t, coderTaskPanel(api, id => opened.push(id), id => opened.push(id)) as ComponentType<never>, props('ct-0000abcd'));
  await act(async () => [...doc.querySelectorAll('button')].find(button => button.textContent === '查看后续任务 ct-0000dcba')!.click());
  assert.deepEqual(opened, ['ct-0000dcba']);
  await doc.rerender(props('ct-0000dcba'));
  assert.match(doc.body.textContent!, /正在读取任务/);
  assert.doesNotMatch(doc.body.textContent!, /旧任务已有后续|回到所属会话|ct-0000abcd/);
  await act(async () => finish(detail({ id: 'ct-0000dcba', ownerSession: 'new-owner', active: false, status: 'completed' })));
  await act(async () => [...doc.querySelectorAll('button')].find(button => button.textContent === '回到所属会话')!.click());
  assert.deepEqual(opened, ['ct-0000dcba', 'new-owner']);
});

test('an unread task card does not invent running state and ignores a late response for the previous id', async t => {
  let finish!: (view: TaskDetailView) => void;
  const api: TaskApi = async id => id === 'ct-0000abcd' ? new Promise(resolve => { finish = resolve; })
    : detail({ id, status: 'queued', statusLabel: '排队中', active: false });
  const props = (id: string) => ({ phase: 'result', block: { content: [{ type: 'text', text: `已派发编码任务 ${id}，后台 job coder-1。` }] } });
  const doc = await render(t, coderTaskRow(() => {}, api) as ComponentType<never>, props('ct-0000abcd'));
  assert.match(doc.body.textContent!, /正在读取状态/);
  assert.doesNotMatch(doc.body.textContent!, /运行中/);
  await doc.rerender(props('ct-0000dcba'));
  await act(async () => finish(detail()));
  assert.match(doc.body.textContent!, /ct-0000dcba.*排队中/);
  assert.doesNotMatch(doc.body.textContent!, /ct-0000abcd|运行中/);
});


test('task panel displays retry source, attempt, scheduled time and stop reason without a replay button', async t => {
  const api: TaskApi = async () => detail({ statusLabel: '等待自动续接', retry: { source: 'nexus', phase: 'waiting', attempt: 1, maxAttempts: 2,
    retryAt: Date.now() + 15000, reason: '模型服务暂时限流；等待后恢复原会话' } });
  const doc = await render(t, coderTaskPanel(api) as ComponentType<never>, { useTabInfo: () => ({ tab: { contentId: taskAddress('ct-0000abcd'), visible: true } }) });
  const panel = doc.querySelector('[aria-label="请求恢复状态"]')!;
  assert.match(panel.textContent!, /自动续接（第 1\/2 次）/);
  assert.match(panel.textContent!, /预计重试时间/);
  assert.match(panel.textContent!, /等待计入本次运行时限/);
  assert.equal(panel.querySelectorAll('button').length, 0);
});

import { taskFeeds, type TaskFeedApi } from '../src/client/CoderTaskFeed.js';
import { coderTaskDock, coderTaskTrigger, installTaskPlacement, type TaskSlots, type TriggerProps } from '../src/client/CoderTaskPlacement.js';
import type { TaskSummary } from '../src/coders/presentation.js';
import * as HostSlots from '@deepseek-ai/dsh-client-ui-slots';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

// 0.2.3 publishes the client implementation through its public ModuleLoader bundle.
// Execute that bundle in this realm so the real core's arrays retain native prototypes.
const SlotCore = typeof HostSlots.SlotCore === 'function' ? HostSlots.SlotCore : await (async () => {
  const source = await readFile(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-client-ui-slots/client'), 'utf8');
  let exported: { SlotCore?: unknown } | undefined;
  new Function('window', source)({ __ModuleLoader__: { load(definition: { id: string; factory(require: (name: string) => never): { SlotCore?: unknown } }) {
    assert.equal(definition.id, '@deepseek-ai/dsh-client-ui-slots');
    assert.equal(exported, undefined, 'one public client module must be loaded');
    exported = definition.factory(name => { throw new Error(`Unexpected slot-core dependency: ${name}`); });
  } } });
  assert.equal(typeof exported?.SlotCore, 'function', 'public client bundle must export the real SlotCore');
  return exported!.SlotCore as typeof HostSlots.SlotCore;
})();

const summary = (extra: Partial<TaskSummary> = {}): TaskSummary => ({ id: 'ct-0000abcd', ownerSession: 'owner', coderName: 'Codex',
  status: 'running', statusLabel: '运行中', active: true, description: '修复任务显示', updatedAt: 10, ...extra });
const settleUI = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 35)); }); };

test('the session dock hands a finished task to its persisted notice before rendering; other tasks remain and navigation is shared', async t => {
  let tasks = [summary(), summary({ id: 'ct-00000002', updatedAt: 9 })];
  const opened: string[] = [], calls: string[] = [];
  const api: TaskFeedApi = async <T,>(method: string) => { calls.push(method); return (method === 'list' ? tasks : null) as T; };
  const feeds = taskFeeds(api, 10), Dock = coderTaskDock(address => opened.push(address), feeds);
  const Native = () => createElement('section', { 'data-turn-trigger': true }, '后台任务状态更新');
  const Trigger = coderTaskTrigger(Native, address => opened.push(address), feeds);
  const App = ({ show }: { show: boolean }) => createElement('main', null,
    show && createElement(Trigger, { sessionId: 'owner', node: { data: { seq: 40, source: { kind: 'tool-jobs', form: 'notice' } } } }),
    createElement(Dock, { sessionId: 'owner' }));
  const doc = await render(t, App as ComponentType<never>, { show: false });
  assert.match(doc.body.textContent!, /2 个任务进行中/);
  await act(async () => [...doc.querySelectorAll('button')].find(button => button.textContent === '查看全部 2 个任务')!.click());
  tasks = [summary({ status: 'completed', statusLabel: '执行结束，尚未独立验证', active: false }), tasks[1]!]; await settleUI();
  assert.equal(doc.querySelectorAll('.nexus-coder-dock [data-task-id]').length, 2);
  tasks = [{ ...tasks[0]!, completionNotice: { seq: 40, at: 30, messageId: 'message-40' } }, tasks[1]!]; await settleUI();
  assert.deepEqual([...doc.querySelectorAll('.nexus-coder-dock [data-task-id]')].map(row => row.getAttribute('data-task-id')), ['ct-00000002'], 'the persisted notice owns the result before its renderer mounts');
  await doc.rerender({ show: true }); await settleUI();
  assert.equal(doc.querySelector('[data-turn-trigger]')!.previousElementSibling?.getAttribute('data-task-id'), 'ct-0000abcd');
  assert.match(doc.querySelector('[data-turn-trigger]')!.previousElementSibling!.textContent!, /尚未独立验证/);
  assert.deepEqual([...doc.querySelectorAll('.nexus-coder-dock [data-task-id]')].map(row => row.getAttribute('data-task-id')), ['ct-00000002']);
  await act(async () => (doc.querySelector('[data-task-id="ct-0000abcd"] button') as HTMLButtonElement).click());
  assert.deepEqual(opened, [taskAddress('ct-0000abcd')]);
  assert.equal(calls.filter(call => call === 'notice').length, 0, 'a known notice reuses the shared list');
  await doc.rerender({ show: false });
  assert.equal(doc.querySelector('.nexus-coder-dock [data-task-id="ct-0000abcd"]'), null, 'scrolling an archived card out of view does not re-pin it');
});

test('reload restores archived placement and leaves an interrupted task available as a dismissible bottom result', async t => {
  const finished = summary({ active: false, status: 'failed', statusLabel: '执行结束，验证失败', completionNotice: { seq: 4, at: 30, messageId: 'm' } });
  const interrupted = summary({ id: 'ct-00000002', active: false, status: 'interrupted', statusLabel: '已中断' });
  const api: TaskFeedApi = async <T,>(method: string) => (method === 'list' ? [finished, interrupted] : finished) as T;
  const feeds = taskFeeds(api, 1000), Dock = coderTaskDock(() => {}, feeds), Trigger = coderTaskTrigger(() => createElement('div', { 'data-turn-trigger': true }), () => {}, feeds);
  const App = () => createElement('main', null, createElement(Trigger, { sessionId: 'owner', node: { data: { seq: 4, source: { kind: 'tool-jobs', form: 'notice' } } } }), createElement(Dock, { sessionId: 'owner' }));
  const doc = await render(t, App as ComponentType<never>, {});
  assert.match(doc.querySelector('[data-turn-trigger]')!.previousElementSibling!.textContent!, /验证失败/);
  assert.match(doc.querySelector('.nexus-coder-dock')!.textContent!, /已中断/);
  assert.equal(doc.querySelectorAll('[data-task-id="ct-0000abcd"]').length, 1);
  await act(async () => [...doc.querySelectorAll('button')].find(button => button.textContent === '收起结果')!.click());
  assert.equal(doc.querySelector('.nexus-coder-dock'), null);
});

test('changing sessions aborts the old feed and ignores its late response', async t => {
  let oldSignal!: AbortSignal, finish!: (value: TaskSummary[]) => void;
  const api: TaskFeedApi = async <T,>(_method: string, payload: Record<string, unknown>, signal: AbortSignal) => {
    if (payload.ownerSession === 'owner') { oldSignal = signal; return new Promise<TaskSummary[]>(resolve => { finish = resolve; }) as Promise<T>; }
    return [summary({ id: 'ct-00000002', ownerSession: 'new-owner', pending: '确认本次命令' })] as T;
  };
  const doc = await render(t, coderTaskDock(() => {}, taskFeeds(api)) as ComponentType<never>, { sessionId: 'owner' });
  await doc.rerender({ sessionId: 'new-owner' });
  assert.equal(oldSignal.aborted, true);
  await act(async () => finish([summary()]));
  assert.doesNotMatch(doc.body.textContent!, /ct-0000abcd/);
  assert.match(doc.body.textContent!, /等你回答：确认本次命令/);
});

test('the tool receipt does not poll or claim completion once the dock owns live status', async t => {
  const doc = await render(t, coderTaskRow(() => {}, async () => { throw new Error('must not read'); }, false) as ComponentType<never>,
    { phase: 'result', block: { content: [{ type: 'text', text: '已派发编码任务 ct-0000abcd，运行中' }] } });
  assert.match(doc.body.textContent!, /已派发/); assert.doesNotMatch(doc.body.textContent!, /读取失败|已完成/);
});

test('notification decoration preserves native props, locale, unrelated notices and plugin registration lifecycle', async t => {
  const core = new SlotCore();
  const registerFactory = core.registerFactory as unknown as (options: object, component: unknown) => () => void;
  const releaseRoot = registerFactory({ name: 'fixture', scope: 'root', children: {
    'conversation.chat.node': { kind: 'keyed', scope: 'session' }, 'conversation.input.dock': { kind: 'list', scope: 'session' },
  } }, () => null);
  const releases: (() => void)[] = [];
  const slots: TaskSlots = { inject(_name, callback) { releases.push(callback()); }, register: core.register.bind(core) as TaskSlots['register'], entries: core.entries.bind(core), subscribe: core.subscribe.bind(core) };
  t.after(() => { for (const release of releases) release(); releaseRoot(); });
  installTaskPlacement(slots, () => {}, taskFeeds(async () => { throw new Error('unrelated notice must not read tasks'); }));
  assert.equal(core.entries('conversation.input.dock').length, 1);
  const props = { sessionId: 'owner', node: { data: { seq: 1, source: { kind: 'schedule', form: 'notice' } } }, t: 'native translator', extra: 'kept' };
  let received: unknown;
  const Native = (value: TriggerProps) => { received = value; return createElement('button', { 'data-turn-trigger': true }, '原生通知'); };
  let unload = slots.register({ name: 'conversation.chat.node', key: 'turn-trigger', locale: 'chat' }, Native);
  await Promise.resolve(); await Promise.resolve();
  const winner = core.entriesOfSlot('conversation.chat.node')[0]!;
  assert.equal(winner.options.priority, -1); assert.equal(winner.locale, 'chat');
  const doc = await render(t, winner.component as ComponentType<never>, props);
  assert.deepEqual(received, props); assert.match(doc.body.textContent!, /原生通知/);
  assert.equal(doc.querySelector('[data-task-id]'), null);
  unload(); await Promise.resolve(); await Promise.resolve();
  assert.equal(core.entriesOfSlot('conversation.chat.node').length, 0);
  unload = slots.register({ name: 'conversation.chat.node', key: 'turn-trigger', locale: 'chat' }, Native);
  await Promise.resolve(); await Promise.resolve();
  assert.equal(core.entriesOfSlot('conversation.chat.node')[0]!.options.priority, -1);
  for (const release of releases) release();
  assert.equal(core.entriesOfSlot('conversation.chat.node')[0]!.component, Native, 'unloading Nexus restores the native entry');
  unload();
});

test('a folded persisted notice never leaves a bottom result, including after leaving and reopening the session', async t => {
  const task = summary({ active: false, status: 'completed', statusLabel: '执行结束，尚未独立验证', completionNotice: { seq: 4, at: 30, messageId: 'm' } });
  let reads = 0;
  const api: TaskFeedApi = async <T,>() => { reads++; return [task] as T; };
  const Dock = coderTaskDock(() => {}, taskFeeds(api));
  const App = ({ visible }: { visible: boolean }) => visible ? createElement(Dock, { sessionId: 'owner' }) : null;
  const doc = await render(t, App as ComponentType<never>, { visible: true });
  assert.ok(reads > 0);
  assert.equal(doc.querySelector('.nexus-coder-dock'), null);
  await doc.rerender({ visible: false });
  const before = reads;
  await doc.rerender({ visible: true }); await settleUI();
  assert.ok(reads > before, 'reopening creates a fresh feed instead of relying on an in-memory dismissal');
  assert.equal(doc.querySelector('.nexus-coder-dock'), null);
  assert.equal(doc.querySelectorAll('[data-task-id]').length, 0);
});

test('pending task cards and the detail panel show the actual automatic-review fallback reason', async t => {
 const reason='审核模型返回空响应；已重试一次，交给你确认';
 const api:TaskFeedApi=async <T,>()=>[summary({status:'waiting-user',pending:'运行本地测试',pendingReason:reason})] as T;
 const Dock=coderTaskDock(()=>{},taskFeeds(api));
 const Panel=coderTaskPanel(async()=>detail({status:'waiting-user',pending:{at:1,summary:'运行本地测试',reason}}));
 const App=()=>createElement('main',null,createElement(Dock,{sessionId:'owner'}),createElement(Panel,{useTabInfo:()=>({tab:{contentId:taskAddress('ct-0000abcd'),visible:true}})}));
 const doc=await render(t,App as ComponentType<never>,{});
 assert.ok(doc.querySelector('.nexus-coder-dock')!.textContent!.includes(reason));
 assert.ok(doc.querySelector('.nexus-coder-panel')!.textContent!.includes(reason));
});

test('only this session owns the main dock; verified channel history is collapsed and unmarked foreign tasks stay hidden', async t => {
  const own = { ...summary(), id: 'ct-11111111', ownerSession: 'owner', active: true };
  const history = { ...own, id: 'ct-22222222', ownerSession: 'nexus-wechat-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-3', historical: true, description: 'Remote history' };
  const local = { ...history, id: 'ct-33333333', historical: undefined, description: 'Private desktop work' };
  const tasks = [own, history, local];
  const api: TaskFeedApi = async <T,>() => tasks as T;
  const doc = await render(t, coderTaskDock(() => {}, taskFeeds(api, 10)) as ComponentType<never>, { sessionId: 'owner' });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
  assert.ok(doc.querySelector('[data-task-id="ct-11111111"]'));
  assert.equal(doc.querySelector('[data-task-id="ct-22222222"]'), null);
  assert.doesNotMatch(doc.body.textContent!, /Private desktop work/);
  const button = [...doc.querySelectorAll('button')].find(button => button.textContent === '历史任务（1）')!;
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  await act(async () => button.click());
  assert.ok(doc.querySelector('[data-task-id="ct-22222222"]'));
  assert.match(doc.body.textContent!, /来自历史会话 3/);
  assert.equal(doc.querySelector('[data-task-id="ct-33333333"]'), null);
});
