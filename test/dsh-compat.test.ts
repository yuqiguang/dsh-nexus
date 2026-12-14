import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolRunContext } from '@deepseek-ai/dsh-tools';
import { SessionId } from '@deepseek-ai/dsh-session';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { executeNativeTool } from '../src/dsh/tools.js';
import { inspectSession } from '../src/dsh/history.js';
import { scheduleCatalog } from '../src/dsh/schedule.js';
import { automationRevision, manageAutomation } from '../src/dsh/automation.js';
import { ChannelNavigation } from '../src/dsh/navigation.js';
import type { SessionRosterView } from '../src/sessions/index.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('DSH 0.3 model menus use the separate model controller and retain only routable models', async () => {
  let reads = 0;
  const ctx = { get: (name: string) => name === 'modelController' ? { catalog: async () => {
    reads++; return { default: { provider: 'active', model: 'chat' }, routableProviders: ['active'], failures: [],
      groups: [{ id: 'active', models: [{ id: 'chat' }] }, { id: 'disabled', models: [{ id: 'hidden' }] }] };
  } } : undefined, sessionController: {} } as unknown as Context;
  const navigation = new ChannelNavigation(ctx, '/unused', undefined, new AbortController().signal, Date.now, async () => false, () => {});
  const menu = await navigation.run('base', 'chat', { kind: 'models' });
  assert.equal(reads, 1); assert.match(menu, /1\. active\/chat/); assert.doesNotMatch(menu, /hidden|disabled/);
});

test('channel session menus accept optional title projections without rendering malformed values', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'nexus-title-projection-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const base = 'nexus-wechat-' + 'a'.repeat(32);
  const items = ['旧会话标题', undefined, { text: 'unexpected title shape' }, ''].map((title, index) => ({
    sessionId: SessionId(index ? `${base}-${index}` : base), cwd, updatedAt: index, running: false, blank: false, agentAvailable: false,
    ...(title === undefined ? {} : { projections: { values: { title } } }),
  }));
  const ctx = { sessionController: { list: async () => ({ items }) } } as unknown as Context;
  const roster = { activeFor: () => base } as unknown as SessionRosterView;
  const navigation = new ChannelNavigation(ctx, cwd, roster, new AbortController().signal, Date.now, async () => false, () => {});
  const menu = await navigation.run(base, 'chat', { kind: 'sessions' });
  assert.match(menu, /0 \[当前\] 旧会话标题/);
  assert.equal(menu.match(/未命名/g)?.length, 3);
  assert.doesNotMatch(menu, /\[object Object\]|unexpected title shape/);
});

test('channel switching uses live inbox queues while saved hints catch up and still blocks queued work', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'nexus-navigation-live-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const base = 'nexus-wechat-' + 'a'.repeat(32), viewer = `${base}-1`;
  let selected = viewer, queued = false, userNotice = false, dueReminder = false;
  const rows = [base, viewer].map(sessionId => ({ sessionId: SessionId(sessionId), cwd, running: false, updatedAt: 1,
    projections: { values: { inbox: { 'next-turn': ['stale consumed message'], 'next-step': [] } } } }));
  const ctx = { sessionController: { list: async () => ({ items: rows }) }, agents: { get: (id: string) => ({
    session: { snapshotEvents: () => [{ type: 'turn/end' }], inheritedEventCount: 0 },
    inbox: { nextTurn: queued && id === viewer ? ['real queued work'] : [], nextStep: [{ source: { kind: userNotice ? 'user' : 'schedule' },
      content: [{ type: 'text', text: dueReminder ? '[SCHEDULE REMINDER]\nDo the scheduled work.' : '[SCHEDULE CHANGE]\nThe task was deleted; no action needed.' }] }] },
    runMaintenance: (task: () => Promise<unknown>) => task(),
  }) } } as unknown as Context;
  const roster = { activeFor: () => selected, select: async (_base: string, target: string) => { selected = target; } } as unknown as SessionRosterView;
  const navigation = new ChannelNavigation(ctx, cwd, roster, new AbortController().signal, Date.now, async () => false, () => {});
  assert.match(await navigation.run(base, 'chat', { kind: 'switch-session', value: '0' }), /已切换到会话 0/);
  assert.equal(selected, base);
  selected = viewer; queued = true;
  assert.match(await navigation.run(base, 'chat', { kind: 'switch-session', value: '0' }), /当前或目标会话仍在执行/);
  assert.equal(selected, viewer);
  queued = false; userNotice = true;
  assert.match(await navigation.run(base, 'chat', { kind: 'switch-session', value: '0' }), /当前或目标会话仍在执行/);
  userNotice = false; dueReminder = true;
  assert.match(await navigation.run(base, 'chat', { kind: 'switch-session', value: '0' }), /当前或目标会话仍在执行/);
  assert.equal(selected, viewer, 'a due reminder or user-authored lookalike remains actionable work');
});

test('single-call and batch native tools preserve call identity, scope, errors and deferred context', async () => {
  const callId = ToolCallId('runtime-call');
  const agent = { session: { id: SessionId('chat-current') } };
  const scope = {};
  const exec = { agent, signal: new AbortController().signal, callId, rootCallId: callId, token: {}, toolSet: scope } as unknown as ToolRunContext;
  for (const api of ['single', 'executor', 'root'] as const) {
    const modern = api !== 'single';
    const expected = { isError: false, value: { python: '/python' }, content: [] };
    const contexts: never[] = [];
    const ctx = { tools: { ...(api === 'executor' ? { setExecutor() {} } : api === 'root' ? { setRoot() {} } : {}),
      async execute(input: Record<string, unknown>) {
        assert.equal(input.agent, agent); assert.equal(input.signal, exec.signal);
        if (modern) {
          assert.deepEqual(input.calls, [{ type: 'tool-call', id: callId, name: 'runtime', arguments: '{}' }]);
          assert.equal(input.toolSet, scope);
          return { results: [{ callId, result: expected }], additionalContexts: contexts };
        }
        assert.equal(input.callId, callId); assert.equal(input.parent, exec.token);
        return { ...expected, additionalContexts: contexts };
      } } } as unknown as Context;
    assert.deepEqual(await executeNativeTool(ctx, 'runtime', {}, exec, callId), { ...expected, additionalContexts: contexts });
  }
  const mismatch = { tools: { setExecutor() {}, execute: async () => ({ results: [{ callId: 'other', result: {} }] }) } } as unknown as Context;
  await assert.rejects(executeNativeTool(mismatch, 'runtime', {}, exec, callId), /native_tool_result_mismatch/);
  const failed = { isError: true, content: [], error: { code: 'denied' } };
  const ctx = { tools: { setExecutor() {}, execute: async () => ({ results: [{ callId, result: failed }] }) } } as unknown as Context;
  assert.equal((await executeNativeTool(ctx, 'runtime', {}, exec, callId)).isError, true);
});

test('history fallback keeps the inherited cut, opens read-only and closes on failed reads', async () => {
  const id = SessionId('fork'); const signal = new AbortController().signal;
  for (const fail of [false, true]) {
    let closed = false;
    const ctx = { sessionController: {}, sessionPersistence: { async open(actual: unknown, mode: string, options: { signal: unknown }) {
      assert.equal(actual, id); assert.equal(mode, 'read'); assert.equal(options.signal, signal);
      return { inheritedEventCount: 5, read: async () => { if (fail) throw new Error('read failed'); return { events: [] }; }, close: async () => { closed = true; } };
    } } } as unknown as Context;
    if (fail) await assert.rejects(inspectSession(ctx, id, signal), /read failed/);
    else assert.deepEqual(await inspectSession(ctx, id, signal), { events: [], inheritedEventCount: 5 });
    assert.equal(closed, true);
  }
  const ctx = { sessionController: { inspect: async () => ({ events: [], inheritedEventCount: 3 }) } } as unknown as Context;
  assert.equal((await inspectSession(ctx, id, signal)).inheritedEventCount, 3);
});

test('live history inspection sees an idle turn before its persistence debounce without resuming a session', async () => {
  const id = SessionId('live-fork');
  const events = [{ type: 'turn/start' }, { type: 'turn/end' }];
  const session = { snapshotEvents: () => events, inheritedEventCount: 5 };
  for (const attached of [false, true]) {
    const ctx = { agents: { get: () => attached ? { session } : undefined }, sessions: { get: () => session },
      sessionController: { resolveAgent: () => { throw new Error('inspection must not resume'); } },
      sessionPersistence: { open: () => { throw new Error('the durable log still ends at turn/start'); } },
    } as unknown as Context;
    assert.deepEqual(await inspectSession(ctx, id), { events, inheritedEventCount: 5 });
  }
});

test('Host schedules bind only to their fixed destination, never to editors or new-session targets', async () => {
  const entries = await scheduleCatalog({ catalog: async () => [
    { id: 'old', sessionId: 'chat-old' },
    { id: 'fixed', sessionId: 'spoofed', target: { kind: 'session', sessionId: 'chat-new' } },
    { id: 'reserved', target: { kind: 'new_once', sessionId: 'chat-new' } },
    { id: 'fresh', target: { kind: 'new' }, involvedSessionIds: ['chat-new'] },
  ] });
  assert.deepEqual(entries.map(entry => [entry.id, entry.sessionId]), [['old', 'chat-old'], ['fixed', 'chat-new']]);
});

test('Host edits use optimistic timestamps, preserve destination and prompt, and verify readback', async () => {
  const agent = { session: { id: SessionId('chat-new') } };
  let entry: Record<string, unknown> | undefined = { id: 'task', target: { kind: 'session', sessionId: 'chat-old' },
    involvedSessionIds: ['chat-new'], status: 'active', kind: 'daily', title: 'Title', prompt: 'Keep prompt',
    time: '08:00', timeZone: 'Asia/Shanghai', scheduledAt: '2026-11-27T00:00:00Z', updatedAt: 'v1' };
  let writes = 0, readOnly = false, conflict = false;
  const schedule = { catalog: async () => entry ? [structuredClone(entry)] : [],
    async edit(request: { action: string; expectedUpdatedAt: unknown; patch?: Record<string, unknown> }, actor: unknown) {
      assert.equal(actor, agent.session.id); assert.equal(request.expectedUpdatedAt, entry?.updatedAt);
      if (conflict) return { code: 'schedule_conflict' };
      writes++;
      if (request.action === 'delete') { entry = undefined; return { deleted: true }; }
      assert.equal('target' in request.patch!, false); assert.equal('prompt' in request.patch!, false);
      entry = { ...entry, title: request.patch!.title, updatedAt: 'v2' }; return structuredClone(entry);
    } };
  const ctx = { get: () => schedule, tools: { get: (name: string) => ['schedule_list', 'schedule_edit'].includes(name) ? {} : undefined },
    sandboxPolicy: { resolve: () => ({ mode: readOnly ? 'read-only' : 'workspace-write' }) } } as unknown as Context;
  const registry = { sameChat: (a: string, b: string) => [a, b].every(id => id.startsWith('chat-')) };
  const exec = { agent, signal: new AbortController().signal } as unknown as ToolRunContext;
  const [original] = await scheduleCatalog(schedule);
  const args = { action: 'update' as const, id: 'task', title: 'Changed', revision: automationRevision(original!) };
  readOnly = true;
  assert.equal((await manageAutomation(ctx, registry, args, exec) as { code: string }).code, 'read_only'); assert.equal(writes, 0);
  readOnly = false; conflict = true;
  assert.equal((await manageAutomation(ctx, registry, args, exec) as { code: string }).code, 'schedule_conflict'); assert.equal(writes, 0);
  conflict = false;
  const result = await manageAutomation(ctx, registry, args, exec) as { updated: boolean; prompt: string; sessionId: string; revision: string };
  assert.equal(result.updated, true); assert.equal(result.prompt, 'Keep prompt'); assert.equal(result.sessionId, 'chat-old'); assert.equal(writes, 1);
  assert.equal((await manageAutomation(ctx, registry, args, exec) as { code: string }).code, 'schedule_conflict');
  const deleted = await manageAutomation(ctx, registry, { action: 'delete', id: 'task', revision: result.revision }, exec) as { deleted: boolean };
  assert.equal(deleted.deleted, true); assert.equal(writes, 2);
});
