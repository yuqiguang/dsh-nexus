import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { act, createElement } from 'react';
import { JSDOM } from 'jsdom';
import { SessionReplySync, type SessionReplyApi, type SessionReplyPayload } from '../src/client/SessionReplySync.js';
import type { SessionReplyView } from '../src/channels/reply-settings.js';
import { sessionIdFor } from '../src/channels/protocol.js';

const sessionId = sessionIdFor('reply-ui', 'owner', 'owner', 'wechat');
const initial = (id = sessionId): SessionReplyView => ({ sessionId: id, bound: true, revision: 0, syncDesktopReplies: false });

async function page(t: TestContext, api: SessionReplyApi, id = sessionId) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' });
  const globals = { window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(dom.window.document.getElementById('root')!);
  t.after(async () => {
    await act(async () => root.unmount()); dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
    }
  });
  const rerender = async (next: string) => { await act(async () => root.render(createElement(SessionReplySync, { sessionId: next, api }))); };
  await rerender(id);
  return { document: dom.window.document, rerender,
    checkbox: () => dom.window.document.querySelector('input[type=checkbox]') as HTMLInputElement | null,
    click: async () => { await act(async () => (dom.window.document.querySelector('input[type=checkbox]') as HTMLInputElement).click()); } };
}

test('the session switch defaults off and saves the exact session and revision before reflecting the choice', async t => {
  let view = initial();
  const calls: { method: string; payload: SessionReplyPayload }[] = [];
  const api: SessionReplyApi = async (method, payload) => {
    calls.push({ method, payload });
    if (method === 'save') view = { ...view, revision: view.revision + 1, syncDesktopReplies: payload.syncDesktopReplies! };
    return structuredClone(view);
  };
  const ui = await page(t, api);
  assert.equal(ui.checkbox()!.checked, false);
  assert.match(ui.document.body.textContent!, /同步电脑回复到手机/);
  assert.match(ui.document.body.textContent!, /手机发起的任务仍会通知手机/);
  await ui.click();
  assert.equal(ui.checkbox()!.checked, true);
  assert.deepEqual(calls[1], { method: 'save', payload: { sessionId, revision: 0, syncDesktopReplies: true } });
  await ui.click();
  assert.equal(ui.checkbox()!.checked, false);
  assert.deepEqual(calls[2], { method: 'save', payload: { sessionId, revision: 1, syncDesktopReplies: false } });
});

test('changing the viewed session aborts a pending save and never carries its result into the next session', async t => {
  let release!: (view: SessionReplyView) => void;
  let saveSignal: AbortSignal | undefined;
  const next = `${sessionId}-1`;
  const api: SessionReplyApi = async (method, payload, signal) => {
    if (method === 'save') { saveSignal = signal; return new Promise(resolve => { release = resolve; }); }
    return { ...initial(payload.sessionId), syncDesktopReplies: payload.sessionId === sessionId };
  };
  const ui = await page(t, api);
  assert.equal(ui.checkbox()!.checked, true);
  await ui.click();
  assert.equal(ui.checkbox()!.disabled, true);
  assert.equal(ui.checkbox()!.checked, true, 'the saved setting stays visible while waiting');
  await ui.rerender(next);
  assert.equal(saveSignal?.aborted, true);
  assert.equal(ui.checkbox()!.checked, false);
  await act(async () => release({ ...initial(), revision: 1, syncDesktopReplies: true }));
  assert.equal(ui.checkbox()!.checked, false, 'a late old-session save cannot change the new switch');
});

test('ordinary local sessions make no channel request and historical channel sessions expose no sync switch', async t => {
  let reads = 0;
  const api: SessionReplyApi = async (_method, payload) => { reads++; return { ...initial(payload.sessionId), bound: false, syncDesktopReplies: true }; };
  const ui = await page(t, api, 'ordinary-desktop-session');
  assert.equal(reads, 0); assert.equal(ui.checkbox(), null);
  await ui.rerender(sessionId);
  assert.equal(reads, 1); assert.equal(ui.checkbox(), null);
});

test('a rejected stale save keeps the confirmed setting and requires reload before another change', async t => {
  let reads = 0;
  const api: SessionReplyApi = async (method, payload) => {
    if (method === 'save') throw new Error('configuration_changed');
    return { ...initial(payload.sessionId), revision: reads++ ? 2 : 0, syncDesktopReplies: reads > 1 };
  };
  const ui = await page(t, api);
  await ui.click();
  assert.equal(ui.checkbox()!.checked, false);
  assert.equal(ui.checkbox()!.disabled, true);
  assert.match(ui.document.querySelector('[role=alert]')!.textContent!, /其他窗口修改/);
  await act(async () => (ui.document.querySelector('button') as HTMLButtonElement).click());
  assert.equal(ui.checkbox()!.checked, true);
  assert.equal(ui.checkbox()!.disabled, false);
  assert.equal(ui.document.querySelector('[role=alert]'), null);
});
