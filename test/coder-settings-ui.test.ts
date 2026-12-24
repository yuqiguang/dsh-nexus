import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { act, createElement } from 'react';
import { JSDOM } from 'jsdom';
import { CoderSettings, type CoderApi } from '../src/client/CoderSettings.js';
import type { CodersView } from '../src/coders/manager.js';

const initial = (): CodersView => ({
  platform: 'linux',
  settings: { revision: 0, defaultCoder: 'codex', codex: { source: 'managed', apiKeyConfigured: false }, claude: { source: 'managed', authHeader: 'auth-token', tokenConfigured: false }, gemini: { source: 'managed', apiKeyConfigured: false }, antigravity: { source: 'managed', apiKeyConfigured: false } },
  profileRoots: ['/home/dev/project'], effectiveRoots: ['/home/dev/project'], managedRoot: '/home/dev/.nexus/nexus-coders', claudeHome: '/home/dev/.nexus/nexus-coders/claude-home', geminiHome: '/home/dev/.nexus/nexus-coders/gemini-home',
  antigravityHome: '/home/dev/.nexus/nexus-coders/antigravity-home',
  antigravity: { managed: { installed: false }, system: { installed: false }, active: 'none', fallback: false, ready: false },
  codex: { managed: { installed: false }, system: { installed: true, version: '0.155.0', path: '/usr/bin/codex' }, active: 'system', fallback: true, ready: true, login: 'Logged in using an API key - sk-a…' },
  claude: { managed: { installed: false }, system: { installed: false }, active: 'none', fallback: false, ready: false, problem: 'Claude Code 的 Agent SDK 尚未安装。' },
  gemini: { managed: { installed: false }, system: { installed: false }, active: 'none', fallback: false, ready: false, problem: 'Gemini CLI 尚未安装。' },
  rules: [{ id: 'cr-1', source: 'user', text: 'cr-1 允许命令「npm test」（用户设定）' }],
  recentTasks: [{ id: 'ct-1', coder: 'codex', status: 'completed', description: '列目录', updatedAt: 1 }],
});

test('full access and per-operation review rules save, reload, and explain the effect on new tasks', async t => {
  let view = initial(); const saves: any[] = [];
  const ui = await page(t, async (method, payload: any) => {
    if (method === 'save') {
      saves.push(payload.config);
      view = { ...view, settings: { ...view.settings, securityMode: payload.config.securityMode, autoApproveSafe: payload.config.autoApproveSafe,
        reviewPolicy: payload.config.reviewPolicy, revision: view.settings.revision + 1 } };
    }
    return structuredClone(view);
  });
  assert.equal(ui.field('coders-security').value, 'standard');
  await ui.enter('coders-review-commands', 'ask');
  await ui.enter('coders-review-instructions', '数据库迁移先询问');
  await ui.enter('coders-security', 'full');
  assert.match(ui.text(), /可读写项目外文件.*关闭编码工具执行沙箱/);
  assert.match(ui.text(), /保存后仅新任务采用/);
  assert.equal(ui.field('coders-review-commands').matches(':disabled'), true);
  assert.equal(ui.field('coders-network').disabled, true);
  await ui.submit();
  assert.equal(saves[0].securityMode, 'full');
  assert.deepEqual(saves[0].reviewPolicy, { commands: 'ask', files: 'auto', network: 'auto', instructions: '数据库迁移先询问' });
  assert.equal(ui.field('coders-security').value, 'full');
  await ui.enter('coders-security', 'manual');
  await ui.submit();
  assert.equal(saves[1].securityMode, 'standard'); assert.equal(saves[1].autoApproveSafe, false);
  assert.equal(ui.field('coders-security').value, 'manual');
  await ui.enter('coders-security', 'standard');
  await ui.submit();
  assert.equal(saves[2].autoApproveSafe, true);
  assert.equal(ui.field('coders-review-commands').matches(':disabled'), false);
  assert.equal(ui.field('coders-review-commands').value, 'ask');
});

test('tool readiness needs no separate project choice and checks only the saved default tool', async t => {
  const view = initial();
  view.codex.credentialState = 'configured';
  const calls: string[] = [];
  const ui = await page(t, async method => { calls.push(method); return structuredClone(view); });
  const panel = () => ui.dom.window.document.querySelector('[aria-label="工具状态检查"]')!;
  assert.match(panel().textContent!, /默认工具配置已准备/);
  assert.match(panel().textContent!, /默认工具：Codex/);
  assert.match(panel().textContent!, /DSH 新建会话时选择/);
  assert.equal(ui.field('nexus-project-path'), null);
  assert.equal(ui.field('nexus-known-project'), null);
  assert.match(ui.text(), /默认跟随当前 DSH 会话工作区/);
  assert.doesNotMatch(ui.text(), /当前生效：.*home\/dev\/project/);
  assert.doesNotMatch(ui.text(), /开始编码|完成以下准备|使用此项目|打开项目会话/);
  assert.match(ui.text(), /共用托管安装目录/);
  assert.match(ui.text(), /未完成的安装需分别重试/);
  await ui.click('重新检查');
  assert.deepEqual(calls, ['list', 'refresh']);
  view.settings.defaultCoder = 'claude';
  await ui.click('重新检查');
  assert.match(panel().textContent!, /默认工具：Claude Code/);
  assert.match(panel().textContent!, /默认工具待配置/);
  assert.match(panel().textContent!, /安装：尚未安装/);
  assert.match(panel().textContent!, /凭据：尚未确认/);
});

test('settings display explicit profile restrictions without presenting them as a project selection', async t => {
  const view = initial();
  view.restrictRoots = true;
  const ui = await page(t, async () => structuredClone(view));
  assert.match(ui.text(), /附加目录限制：\/home\/dev\/project/);
  assert.match(ui.text(), /不会扩大工作区/);
  assert.equal(ui.field('coders-roots').value, '');
});

test('Antigravity Base URL loads, saves and clears independently from Gemini and preserves stored keys', async t => {
  let view = initial(); const saves: any[] = [];
  view.settings.antigravity = { source: 'system', baseUrl: 'https://existing.example/google', apiKeyConfigured: true };
  view.settings.gemini = { source: 'managed', baseUrl: 'https://gemini.example', apiKeyConfigured: true };
  const ui = await page(t, async (method, payload: any) => {
    if (method === 'save') {
      saves.push(payload.config);
      view = { ...view, settings: { ...view.settings, revision: view.settings.revision + 1,
        antigravity: { ...view.settings.antigravity, baseUrl: payload.config.antigravity.baseUrl } } };
    }
    return structuredClone(view);
  });
  assert.equal(ui.field('antigravity-endpoint').value, 'https://existing.example/google');
  assert.equal(ui.field('antigravity-key').value, '');
  await ui.enter('antigravity-endpoint', 'http://127.0.0.1:8080/google'); await ui.submit();
  assert.equal(saves[0].antigravity.baseUrl, 'http://127.0.0.1:8080/google');
  assert.equal(saves[0].antigravity.apiKey, undefined);
  assert.equal(saves[0].gemini.baseUrl, 'https://gemini.example');
  assert.equal(ui.field('antigravity-endpoint').value, saves[0].antigravity.baseUrl);
  await ui.enter('antigravity-endpoint', ''); await ui.submit();
  assert.equal(saves[1].antigravity.baseUrl, '');
});

test('readiness distinguishes missing credentials and preserves task navigation without project controls', async t => {
  const view = initial();
  view.codex.credentialState = 'missing';
  const opened: string[] = []; let closed = 0;
  const ui = await page(t, async () => structuredClone(view), {
    navigation: () => ({ openTask: id => { opened.push(id); } }), close: () => { closed++; },
  });
  const panel = () => ui.dom.window.document.querySelector('[aria-label="工具状态检查"]')!;
  assert.match(panel().textContent!, /默认工具待配置/);
  assert.match(panel().textContent!, /凭据：尚未配置/);
  await ui.click('查看任务与验收');
  assert.deepEqual(opened, ['ct-1']); assert.equal(closed, 1);
  await ui.enter('codex-model', 'unsaved-model');
  assert.equal([...panel().querySelectorAll('button')].find(b => b.textContent === '重新检查')!.disabled, true);
});

test('Windows sandbox setup is an explicit settings action and firewall failures are not offered as setup retries', async t => {
  let view = initial();
  view.codex = { ...view.codex, ready: false, windowsSandbox: 'notConfigured' };
  const calls: string[] = [];
  const ui = await page(t, async method => {
    calls.push(method);
    if (method === 'windows-sandbox/setup') view = { ...view, codex: { ...view.codex, windowsSandbox: 'firewallDisabled', problem: '请在 Windows 安全中心启用防火墙。' } };
    return structuredClone(view);
  });
  assert.equal(calls.includes('windows-sandbox/setup'), false);
  await ui.click('配置 Windows 沙箱');
  assert.equal(calls.filter(method => method === 'windows-sandbox/setup').length, 1);
  assert.match(ui.text(), /启用防火墙/);
  assert.equal([...ui.dom.window.document.querySelectorAll('button')].some(button => button.textContent === '配置 Windows 沙箱'), false);
});

test('settings use the host platform and host-generated login command, even in a browser on another OS', async t => {
  const view = initial();
  view.platform = 'win32';
  view.claudeHome = 'C:\\Users\\Jane Doe\\.dsh\\nexus-coders\\claude-home';
  view.claudeLogin = { shell: 'PowerShell', command: "$env:CLAUDE_CONFIG_DIR = 'C:\\Users\\Jane Doe\\.dsh\\nexus-coders\\claude-home'; & 'C:\\Program Files\\Claude\\claude.exe' auth login" };
  const ui = await page(t, async () => structuredClone(view));
  assert.match(ui.text(), /%USERPROFILE%\\.codex/);
  assert.doesNotMatch(ui.text(), /~\/\.codex/);
  assert.match(ui.text(), /DSH 启动环境设置了 CODEX_HOME/);
  assert.match(ui.text(), /不会自动沿用终端中 Claude Code 的登录/);
  assert.equal(ui.dom.window.document.querySelector('pre code')?.textContent, view.claudeLogin.command);
  assert.match(ui.text(), /DSH 所在电脑的 PowerShell/);
});

test('settings show a detected system Claude Code and explain a missing Agent SDK', async t => {
  const view = initial();
  view.claude = {
    managed: { installed: false },
    system: { installed: true, version: 'claude 2.1.283', path: '/usr/bin/claude', executable: '/usr/bin/claude', problem: 'claude_sdk_missing' },
    active: 'none', fallback: false, ready: false,
    problem: '本机已检测到 claude 2.1.283，但插件缺少 @anthropic-ai/claude-agent-sdk，无法启动。',
  };
  const ui = await page(t, async () => structuredClone(view));
  assert.match(ui.text(), /系统安装：claude 2\.1\.283（缺少 Agent SDK，请安装托管版本）/);
  assert.match(ui.text(), /本机已检测到 claude 2\.1\.283/);
});

async function page(t: TestContext, api: CoderApi, extra: Partial<Parameters<typeof CoderSettings>[0]> = {}) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' });
  const globals = { window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement, IS_REACT_ACT_ENVIRONMENT: true };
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
  await act(async () => root.render(createElement(CoderSettings, { api, ...extra })));
  const field = (id: string) => dom.window.document.getElementById(id) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
  const enter = async (id: string, value: string) => {
    await act(async () => {
      const element = field(id);
      const proto = element instanceof dom.window.HTMLSelectElement ? dom.window.HTMLSelectElement.prototype
        : element instanceof dom.window.HTMLTextAreaElement ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(element, value);
      element.dispatchEvent(new dom.window.Event(element instanceof dom.window.HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    });
  };
  const click = async (label: string) => {
    const button = [...dom.window.document.querySelectorAll('button')].find(item => item.textContent === label);
    assert.ok(button, `button ${label} missing`);
    await act(async () => { button.click(); });
  };
  const submit = async () => {
    const form = field('coders-default').closest('form')!;
    await act(async () => { form.dispatchEvent(new dom.window.SubmitEvent('submit', { bubbles: true, cancelable: true })); });
  };
  return { dom, field, enter, click, submit, text: () => dom.window.document.body.textContent ?? '' };
}

test('the coder settings page shows status, saves every field while clearing typed secrets, and drives install and rule removal', async t => {
  let view = initial();
  const calls: { method: string; payload: any }[] = [];
  const api: CoderApi = async (method, payload: any) => {
    calls.push({ method, payload });
    if (method === 'save') view = { ...view, settings: { ...view.settings, revision: view.settings.revision + 1, defaultCoder: payload.config.defaultCoder,
      roots: payload.config.roots.split('\n').filter(Boolean), maxConcurrent: payload.config.maxConcurrent,
      codex: { ...view.settings.codex, source: payload.config.codex.source, model: payload.config.codex.model, baseUrl: payload.config.codex.baseUrl, apiKeyConfigured: view.settings.codex.apiKeyConfigured || !!payload.config.codex.apiKey },
      claude: { ...view.settings.claude, model: payload.config.claude.model, baseUrl: payload.config.claude.baseUrl, authHeader: payload.config.claude.authHeader, tokenConfigured: view.settings.claude.tokenConfigured || !!payload.config.claude.token } } };
    if (method === 'install') view = { ...view, install: { coder: payload.coder, phase: 'installing', startedAt: 1, log: 'npm http fetch GET 200 …' } };
    if (method === 'rules/remove') view = { ...view, rules: view.rules.filter(rule => rule.id !== payload.id) };
    if (method === 'clear-secret') view = { ...view, settings: { ...view.settings, revision: view.settings.revision + 1, claude: { ...view.settings.claude, tokenConfigured: false } } };
    return structuredClone(view);
  };
  const ui = await page(t, api);
  assert.deepEqual([...ui.dom.window.document.querySelectorAll('h3')].map(item => item.textContent), ['工具状态检查', '通用', 'Codex', 'Claude Code', 'Antigravity CLI', 'Gemini CLI', '习惯规则', '最近任务']);
  assert.match(ui.text(), /可用（系统安装，首选的Nexus 托管不可用）/);
  assert.match(ui.text(), /Logged in using an API key - sk-a…/);
  assert.match(ui.text(), /Claude Code 的 Agent SDK 尚未安装/);
  assert.match(ui.text(), /~\/\.codex/);
  assert.equal(ui.dom.window.document.querySelector('pre code'), null, 'no unusable OAuth command before installation');
  assert.match(ui.text(), /cr-1 允许命令「npm test」/);
  assert.match(ui.text(), /ct-1 · Codex · 已完成/);
  assert.equal(ui.field('coders-security').value, 'standard');
  assert.equal(ui.field('coders-concurrency').value, '2');
  assert.match(ui.text(), /独立工作区可并行/);
  await ui.enter('coders-concurrency', '3');
  await ui.enter('coders-security', 'strict');
  await ui.enter('coders-default', 'claude');
  await ui.enter('coders-roots', '/srv/a\n/srv/b');
  await ui.enter('codex-source', 'system');
  await ui.enter('codex-model', 'gpt-x');
  await ui.enter('codex-key', 'codex-typed-secret');
  await ui.enter('claude-endpoint', 'https://api.deepseek.com/anthropic');
  await ui.enter('claude-model', 'deepseek-flash');
  await ui.enter('claude-token', 'claude-typed-secret');
  await ui.submit();
  const save = calls.find(call => call.method === 'save')!;
  assert.equal(save.payload.revision, 0);
  assert.deepEqual(save.payload.config.defaultCoder, 'claude');
  assert.equal(save.payload.config.securityMode, 'strict');
  assert.equal(save.payload.config.maxConcurrent, 3);
  assert.equal(save.payload.config.roots, '/srv/a\n/srv/b');
  assert.deepEqual(save.payload.config.codex, { managedVersion: '', source: 'system', model: 'gpt-x', baseUrl: '', wireApi: 'responses', apiKey: 'codex-typed-secret' });
  assert.deepEqual(save.payload.config.claude, { managedVersion: '', source: 'managed', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com/anthropic', authHeader: 'auth-token', token: 'claude-typed-secret' });
  assert.equal((ui.field('codex-key') as HTMLInputElement).value, '');
  assert.equal((ui.field('claude-token') as HTMLInputElement).value, '');
  assert.equal(ui.field('coders-concurrency').value, '3');
  assert.equal((ui.field('codex-key') as HTMLInputElement).placeholder, '已保存，留空保留当前密钥');
  await ui.submit();
  const second = calls.filter(call => call.method === 'save').at(-1)!;
  assert.equal(second.payload.revision, 1);
  assert.equal(second.payload.config.maxConcurrent, 3);
  assert.equal('apiKey' in second.payload.config.codex, false, 'an untouched secret field is not resent');
  await ui.click('安装托管版本');
  assert.deepEqual(calls.at(-1), { method: 'install', payload: { coder: 'codex', revision: 2 } });
  assert.match(ui.text(), /Codex 托管安装：进行中/);
  await ui.click('删除');
  assert.deepEqual(calls.at(-1), { method: 'rules/remove', payload: { id: 'cr-1' } });
  assert.match(ui.text(), /还没有习惯规则/);
  await ui.click('清除 token');
  assert.deepEqual(calls.at(-1), { method: 'clear-secret', payload: { coder: 'claude', revision: 2 } });
});

test('managed install gives immediate local feedback then polls stage, logs and completion', async t => {
  let view = initial();
  let confirm!: (view: CodersView) => void;
  const request = new Promise<CodersView>(resolve => { confirm = resolve; });
  const installs: unknown[] = [];
  const ui = await page(t, async (method, payload) => {
    if (method === 'install') { installs.push(payload); return request; }
    return structuredClone(view);
  });
  const codex = [...ui.dom.window.document.querySelectorAll('article')].find(card => card.querySelector('h3')?.textContent === 'Codex')!;
  const claude = [...ui.dom.window.document.querySelectorAll('article')].find(card => card.querySelector('h3')?.textContent === 'Claude Code')!;
  await ui.click('安装托管版本');
  assert.match(codex.textContent!, /正在启动 Codex 托管安装/);
  assert.equal((codex.querySelector('footer button') as HTMLButtonElement).textContent, '正在启动安装…');
  assert.equal((claude.querySelector('footer button') as HTMLButtonElement).disabled, true);
  assert.match(claude.querySelector('footer button')!.textContent!, /请先等待 Codex 安装结束/);
  assert.match(claude.textContent!, /不会自动排队/);
  view = { ...view, install: { coder: 'codex', phase: 'installing', stage: 'packages', startedAt: Date.now() - 65_000, log: '' } };
  await act(async () => confirm(structuredClone(view)));
  assert.match(codex.textContent!, /安装依赖/);
  assert.match(codex.textContent!, /已用时 1 分/);
  assert.match(codex.textContent!, /暂时没有新日志/);
  assert.equal(codex.querySelector('progress')?.hasAttribute('value'), false, 'download totals are unknown');
  assert.equal(claude.querySelector('progress'), null);
  assert.equal((codex.querySelector('footer button') as HTMLButtonElement).textContent, '正在安装…');
  await act(async () => { (claude.querySelector('footer button') as HTMLButtonElement).click(); });
  assert.deepEqual(installs, [{ coder: 'codex', revision: 0 }], 'disabled controls must not enqueue a second installer');
  view.install = { ...view.install!, stage: 'verifying', lastOutputAt: Date.now(), log: 'npm http fetch GET 200 https://registry.npmjs.org/@openai/codex 100ms\nadded 2 packages\n' };
  await act(async () => { await delay(1700); });
  assert.match(codex.textContent!, /检查程序文件/);
  assert.match(codex.querySelector('details pre')!.textContent!, /added 2 packages/);
  assert.match(codex.querySelector('details pre')!.textContent!, /https:\/\/registry.npmjs.org\/@openai\/codex/);
  view.install = { ...view.install!, phase: 'installed', finishedAt: Date.now() };
  view.codex.managed = { installed: true, version: '0.155.1' };
  await act(async () => { await delay(1700); });
  assert.match(codex.textContent!, /Codex 托管安装：已完成/);
  assert.match(codex.textContent!, /总用时/);
  assert.equal(codex.querySelector('progress'), null);
  assert.equal((codex.querySelector('footer button') as HTMLButtonElement).disabled, false);
  assert.match(codex.querySelector('footer button')!.textContent!, /重新安装托管版本/);
  assert.ok(codex.querySelector('details'), 'logs remain available after success');
  assert.equal((claude.querySelector('footer button') as HTMLButtonElement).disabled, false);
  assert.equal(claude.querySelector('footer button')!.textContent, '安装托管版本');
  assert.doesNotMatch(claude.textContent!, /不会自动排队/);
  assert.deepEqual(installs, [{ coder: 'codex', revision: 0 }], 'the second tool still requires an explicit click');
});

test('reopening settings shows an existing Claude install, refresh failures and timeout with retry', async t => {
  let failRead = false;
  let view: CodersView = { ...initial(), install: { coder: 'claude', phase: 'installing', stage: 'packages', startedAt: Date.now() - 40_000, lastOutputAt: Date.now() - 35_000, log: '' } };
  const ui = await page(t, async () => {
    if (failRead) throw new Error('connection_failed');
    return structuredClone(view);
  });
  const panel = () => ui.dom.window.document.querySelector('[aria-label="Claude Code 托管安装状态"]')!;
  assert.match(panel().textContent!, /安装依赖/);
  assert.match(panel().textContent!, /最近输出在/);
  const codex = [...ui.dom.window.document.querySelectorAll('article')].find(card => card.querySelector('h3')?.textContent === 'Codex')!;
  assert.match(codex.querySelector('footer button')!.textContent!, /请先等待 Claude Code 安装结束/);
  failRead = true;
  await act(async () => { await delay(1700); });
  assert.match(panel().textContent!, /安装状态暂时无法刷新/);
  failRead = false;
  view.install = { ...view.install!, phase: 'failed', finishedAt: Date.now(), error: 'install_timeout', log: 'npm error ETIMEDOUT\n' };
  await act(async () => { await delay(1700); });
  assert.match(panel().querySelector('[role=alert]')!.textContent!, /下载或安装超时/);
  assert.match(panel().textContent!, /ETIMEDOUT/);
  assert.doesNotMatch(panel().textContent!, /暂时无法刷新|install_timeout/);
  assert.equal(panel().querySelector('progress'), null);
  const button = panel().closest('article')!.querySelector('footer button') as HTMLButtonElement;
  assert.equal(button.disabled, false);
  assert.equal((codex.querySelector('footer button') as HTMLButtonElement).disabled, false);
  assert.equal(codex.querySelector('footer button')!.textContent, '安装托管版本');
});

test('installing Gemini keeps an installed Claude visible as waiting and restores readiness without reinstalling it', async t => {
  const view = initial();
  view.settings.defaultCoder = 'claude';
  const installedClaude = { ...view.claude, managed: { installed: true, version: '0.3.273' }, active: 'managed' as const,
    ready: true, problem: undefined, credentialState: 'configured' as const };
  view.claude = installedClaude;
  const installs: unknown[] = [];
  const ui = await page(t, async (method, payload) => {
    if (method === 'install') {
      installs.push(payload);
      view.install = { coder: 'gemini', phase: 'installing', stage: 'packages', startedAt: Date.now(), log: '' };
      view.gemini = { ...view.gemini, waitingForInstall: 'gemini', problem: 'Gemini CLI 正在进行托管安装，请等待安装结束。' };
      view.claude = { ...installedClaude, active: 'none', ready: false, waitingForInstall: 'gemini',
        problem: 'Claude Code 已完成托管安装；Gemini CLI 安装中，暂时等待共用目录释放。' };
    }
    return structuredClone(view);
  });
  const claude = ui.field('claude-source').closest('article')!;
  const gemini = ui.field('gemini-source').closest('article')!;
  const readiness = () => ui.dom.window.document.querySelector('[aria-label="工具状态检查"]')!;
  await act(async () => { (gemini.querySelector('footer button') as HTMLButtonElement).click(); });
  assert.deepEqual(installs, [{ coder: 'gemini', revision: 0 }]);
  assert.equal(claude.querySelector('header .nexus-channel-state')!.textContent, '已安装，暂时等待');
  assert.match(claude.textContent!, /托管安装：0\.3\.273/);
  assert.match(claude.textContent!, /Claude Code 已完成托管安装；Gemini CLI 安装中/);
  assert.match(claude.textContent!, /本次安装结束后自动重新检查/);
  assert.doesNotMatch(claude.textContent!, /不会自动排队|再点击安装|正在启动 Claude/);
  assert.equal(claude.querySelector('[role=alert]'), null);
  assert.equal(claude.querySelector('.nexus-install-activity'), null);
  assert.equal(gemini.querySelector('header .nexus-channel-state')!.textContent, '托管安装中');
  assert.match(readiness().textContent!, /默认工具暂时等待/);
  assert.match(readiness().textContent!, /安装：已检测到托管安装/);
  assert.doesNotMatch(readiness().textContent!, /尚未安装|默认工具待配置/);
  const claudeInstall = claude.querySelector('footer button') as HTMLButtonElement;
  assert.equal(claudeInstall.disabled, true);
  await act(async () => { claudeInstall.click(); });
  assert.equal(installs.length, 1);
  view.install = { ...view.install!, phase: 'installed', finishedAt: Date.now() };
  view.claude = installedClaude;
  view.gemini = { ...view.gemini, waitingForInstall: undefined };
  await act(async () => { await delay(1700); });
  assert.match(claude.querySelector('header .nexus-channel-state')!.textContent!, /可用（Nexus 托管）/);
  assert.match(readiness().textContent!, /默认工具配置已准备/);
  assert.doesNotMatch(claude.textContent!, /暂时等待|自动重新检查|Gemini CLI 安装中/);
  assert.equal(claudeInstall.disabled, false);
  assert.equal(claudeInstall.textContent, '重新安装托管版本');
  assert.equal(installs.length, 1, 'completion must not queue a Claude reinstall');
});

test('a rejected install request gives feedback next to its button and releases the starting state', async t => {
  const ui = await page(t, async method => {
    if (method === 'install') throw new Error('connection_failed');
    return initial();
  });
  await ui.click('安装托管版本');
  const card = [...ui.dom.window.document.querySelectorAll('article')].find(item => item.querySelector('h3')?.textContent === 'Codex')!;
  assert.match(card.textContent!, /安装请求未能确认/);
  assert.doesNotMatch(card.textContent!, /正在启动安装/);
  assert.equal((card.querySelector('footer button') as HTMLButtonElement).disabled, false);
});

test('download UI shows measured speed and bytes, unknown totals, cached data and a useful network failure', async t => {
  let view: CodersView = { ...initial(), install: { coder: 'codex', phase: 'installing', stage: 'downloading', startedAt: Date.now(),
    timeoutMs: 60 * 60_000, log: '', download: { package: '@openai/codex@0.155.1-win32-x64', state: 'downloading',
      bytes: 1024 * 1024, total: 4 * 1024 * 1024, bytesPerSecond: 64 * 1024, attempt: 1, source: 'https://registry.npmjs.org/@openai/codex' } } };
  const ui = await page(t, async () => structuredClone(view));
  const panel = () => ui.dom.window.document.querySelector('[aria-label="Codex 托管安装状态"]')!;
  assert.match(panel().textContent!, /下载速度：64.0 KB\/s/);
  assert.match(panel().textContent!, /已下载 1.0 MB \/ 4.0 MB · 25%/);
  assert.match(panel().textContent!, /下载来源：https:\/\/registry.npmjs.org/);
  assert.equal(panel().querySelector('progress')?.getAttribute('value'), String(1024 * 1024));
  view.install!.download = { ...view.install!.download!, total: undefined, bytesPerSecond: 0 };
  await act(async () => { await delay(1700); });
  assert.match(panel().textContent!, /0.0 KB\/s（等待数据）/);
  assert.match(panel().textContent!, /总大小暂未知/);
  assert.equal(panel().querySelector('progress')?.hasAttribute('value'), false);
  view.install!.download = { ...view.install!.download!, state: 'cached' };
  await act(async () => { await delay(1700); });
  assert.match(panel().textContent!, /读取本地缓存/);
  assert.doesNotMatch(panel().textContent!, /下载速度/);
  view.install = { ...view.install!, phase: 'failed', error: 'ECONNRESET', finishedAt: Date.now() };
  await act(async () => { await delay(1700); });
  assert.match(panel().textContent!, /下载连接被重置/);
  assert.doesNotMatch(panel().textContent!, /下载速度|ECONNRESET/);
});

test('a settings revision changed elsewhere blocks saving until the page reloads', async t => {
  let view = initial();
  let reads = 0;
  const api: CoderApi = async method => {
    // The first read seeds the draft; a later read reports a revision saved from another window.
    if (method === 'list' && ++reads >= 2) view = { ...view, settings: { ...view.settings, revision: 5 } };
    return structuredClone(view);
  };
  const ui = await page(t, api);
  await ui.enter('codex-model', 'gpt-y');
  await act(async () => { await delay(1700); });
  assert.match(ui.text(), /配置已在其他窗口修改/);
  const save = [...ui.dom.window.document.querySelectorAll('button')].find(item => item.textContent === '保存设置') as HTMLButtonElement;
  assert.equal(save.disabled, true);
  await ui.click('重新载入');
  assert.equal(save.disabled, false);
});

for (const coder of ['codex', 'claude', 'gemini'] as const) {
  test(`${coder} version choice survives polling, requires save before install, and restores the recommendation`, async t => {
    let view = initial();
    view[coder].managed = { installed: true, version: '0.0.1' };
    const calls: { method: string; payload: any }[] = [];
    const ui = await page(t, async (method, payload: any) => {
      calls.push({ method, payload });
      if (method === 'save') view.settings = { ...view.settings, revision: view.settings.revision + 1,
        [coder]: { ...view.settings[coder], managedVersion: payload.config[coder].managedVersion || undefined } };
      if (method === 'install') view.install = { coder, version: view.settings[coder].managedVersion, phase: 'installed', startedAt: 1, log: '' };
      return structuredClone(view);
    });
    const card = () => ui.field(`${coder}-source`).closest('article')!;
    const install = () => card().querySelector('footer button') as HTMLButtonElement;
    assert.equal(ui.field(`${coder}-version-choice`).value, 'recommended');
    await ui.enter(`${coder}-version-choice`, 'custom');
    await ui.enter(`${coder}-managed-version`, 'latest');
    await ui.submit();
    assert.equal(calls.some(call => call.method === 'save'), false);
    assert.equal(install().disabled, true);
    await ui.enter(`${coder}-managed-version`, '1.2.3-rc.1');
    await act(async () => { await delay(1550); });
    assert.equal(ui.field(`${coder}-managed-version`).value, '1.2.3-rc.1');
    assert.match(card().textContent!, /托管安装：0.0.1/);
    assert.match(card().textContent!, /待安装版本：1.2.3-rc.1/);
    assert.match(card().textContent!, /请先保存设置/);
    await act(async () => { install().click(); });
    assert.equal(calls.some(call => call.method === 'install'), false);
    await ui.submit();
    assert.equal(calls.find(call => call.method === 'save')?.payload.config[coder].managedVersion, '1.2.3-rc.1');
    assert.equal(install().disabled, false);
    await act(async () => { install().click(); });
    assert.deepEqual(calls.find(call => call.method === 'install')?.payload, { coder, revision: 1 });
    assert.match(card().textContent!, /本次安装版本：1.2.3-rc.1/);
    await ui.enter(`${coder}-version-choice`, 'recommended');
    await ui.submit();
    assert.equal(calls.filter(call => call.method === 'save').at(-1)?.payload.config[coder].managedVersion, '');
    assert.equal(ui.field(`${coder}-managed-version`), null);
    assert.equal(calls.filter(call => call.method === 'install').length, 1, 'restoring the recommendation must not replace an install');
  });
}

test('Gemini configuration saves its default, source, model and gateway while clearing typed keys and using host login instructions', async t => {
  let view = initial(); const calls: { method: string; payload: any }[] = [];
  view.geminiLogin = { shell: 'Bash', command: "GEMINI_CLI_HOME='/home/dev/.nexus/nexus-coders/gemini-home' '/usr/bin/gemini'" };
  const ui = await page(t, async (method, payload: any) => {
    calls.push({ method, payload });
    if (method === 'save') view.settings = { ...view.settings, revision: view.settings.revision + 1, defaultCoder: payload.config.defaultCoder,
      gemini: { ...payload.config.gemini, apiKey: undefined, apiKeyConfigured: view.settings.gemini.apiKeyConfigured || !!payload.config.gemini.apiKey } };
    if (method === 'clear-secret') view.settings = { ...view.settings, revision: view.settings.revision + 1, gemini: { ...view.settings.gemini, apiKeyConfigured: false } };
    return structuredClone(view);
  });
  const card = () => ui.field('gemini-source').closest('article')!;
  assert.equal(card().querySelector('pre code')?.textContent, view.geminiLogin!.command);
  assert.match(card().textContent!, /严格沙箱暂不可用/);
  await ui.enter('coders-default', 'gemini'); await ui.enter('gemini-source', 'system');
  await ui.enter('gemini-model', 'gemini-model'); await ui.enter('gemini-endpoint', 'https://gateway.example');
  await ui.enter('gemini-key', 'typed-gemini-secret'); await ui.submit();
  const saved = calls.find(call => call.method === 'save')!.payload;
  assert.equal(saved.config.defaultCoder, 'gemini');
  assert.deepEqual(saved.config.gemini, { source: 'system', managedVersion: '', model: 'gemini-model', baseUrl: 'https://gateway.example', apiKey: 'typed-gemini-secret' });
  assert.equal(ui.field('gemini-key').value, ''); assert.equal((ui.field('gemini-key') as HTMLInputElement).placeholder, '已保存，留空保留当前密钥');
  assert.match(ui.dom.window.document.querySelector('[aria-label="工具状态检查"]')!.textContent!, /默认工具：Gemini CLI/);
  await ui.submit();
  assert.equal(Object.hasOwn(calls.filter(call => call.method === 'save').at(-1)!.payload.config.gemini, 'apiKey'), false);
  await ui.click('清除 Gemini API key');
  assert.deepEqual(calls.at(-1), { method: 'clear-secret', payload: { coder: 'gemini', revision: 2 } });
  assert.equal((ui.field('gemini-key') as HTMLInputElement).placeholder, '输入 Gemini API key，或在下方登录 Google');
});


test('Antigravity settings select the new default and save credentials independently of Gemini', async t => {
  let view = initial(); const saves: any[] = [];
  view.antigravity.system = { installed: true, version: '1.5.21', path: '/usr/bin/agy' };
  view.antigravityLogin = { shell: 'Bash', command: "HOME='/private/agy-home' '/usr/bin/agy' acp --login" };
  const ui = await page(t, async (method, payload: any) => {
    if (method === 'save') {
      saves.push(payload.config);
      view = { ...view, settings: { ...view.settings, defaultCoder: payload.config.defaultCoder, revision: view.settings.revision + 1,
        antigravity: { source: payload.config.antigravity.source, model: payload.config.antigravity.model, apiKeyConfigured: true } } };
    }
    return structuredClone(view);
  });
  await ui.enter('coders-default', 'antigravity');
  await ui.enter('antigravity-source', 'system');
  await ui.enter('antigravity-model', 'fixture-model');
  await ui.enter('antigravity-key', 'new-private-key');
  await ui.submit();
  assert.equal(saves[0].defaultCoder, 'antigravity');
  assert.equal(saves[0].antigravity.source, 'system');
  assert.equal(saves[0].antigravity.apiKey, 'new-private-key');
  assert.equal(saves[0].gemini.apiKey, undefined);
  assert.equal(ui.field('antigravity-key').value, '');
  assert.match(ui.text(), /acp --login/);
  assert.match(ui.text(), /系统密钥环/);
});
