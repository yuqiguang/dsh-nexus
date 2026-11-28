import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Context } from '@deepseek-ai/cordis';
import { DshChannelBridge, TRANSCRIBED_NOTE, describeToolCall, heartbeatText, type BridgeExtras } from '../src/dsh/bridge.js';
import { activeLegacyReminders, describeReminders, isQuietReply, pluginInitiated, reminderInterval } from '../src/dsh/schedule.js';
import { briefingText } from '../src/assistant/briefing.js';
import { sessionIdFor, type ChannelTransport } from '../src/channels/protocol.js';

test('quiet replies and plugin-initiated messages are recognised', () => {
  for (const text of ['静默', ' 静默 ', '【静默】', '[静默]', '静默。']) assert.equal(isQuietReply(text), true, text);
  for (const text of ['静默一下', '价格降了', '', '静默：没有变化']) assert.equal(isQuietReply(text), false, text);
  assert.equal(pluginInitiated({ source: { kind: 'plugin', plugin: 'schedule' } } as never), true);
  assert.equal(pluginInitiated({ source: { kind: 'user' } } as never), false);
  const lines = describeReminders([
    { id: 'schedule-1', kind: 'at', prompt: '带合同', scheduledAt: '2026-09-20T00:00:00.000Z' },
    { id: 'schedule-2', kind: 'every', prompt: 'x'.repeat(80), everySeconds: 600, scheduledAt: '2026-09-20T01:00:00.000Z' },
  ] as never);
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /schedule-1 .*9\/20 08:00：带合同/);
  assert.match(lines[1]!, /每 10 分钟，下次 9\/20 09:00：x{60}…/);
});

test('native RRule reminders retain their recurrence and one-time rules stay out of the monitor list', () => {
  const recurring = { id: 'rrule-monitor', kind: 'rrule', title: 'check', prompt: '检查价格', scheduledAt: '2026-09-20T01:00:00Z',
    rrule: 'DTSTART:20260920T000000Z\nRRULE:FREQ=MINUTELY;INTERVAL=5' } as never;
  const once = { ...recurring as object, id: 'rrule-once', prompt: '带合同',
    rrule: 'DTSTART:20260920T010000Z\nRRULE:FREQ=DAILY;COUNT=1' } as never;
  assert.equal(reminderInterval(recurring), 300);
  assert.equal(reminderInterval(once), undefined);
  assert.match(describeReminders([recurring])[0]!, /每 5 分钟，下次/);
  assert.doesNotMatch(describeReminders([once])[0]!, /重复规则/);
  const briefing = briefingText(Date.parse('2026-09-20T00:00:00Z'), 'Asia/Shanghai', [recurring, once]);
  assert.match(briefing, /今天的提醒（1）.*\n- rrule-once/);
  assert.match(briefing, /进行中的监控（1）.*\n- rrule-monitor 每 5 分钟/);
});

function fixture(heartbeat = { firstMs: 60_000, everyMs: 300_000 }, extras: BridgeExtras = {}) {
  let clock = Date.parse('2026-09-20T10:00:00+08:00');
  const owner = { channel: 'wechat' as const, accountId: 'r-bot', ownerId: 'r-owner' };
  const texts: string[] = [];
  const events: any[] = [];
  const session = { id: sessionIdFor(owner.accountId, owner.ownerId, owner.ownerId, 'wechat'), snapshotEvents: () => events };
  const resolved: string[] = [];
  const ctx = {
    sessionController: { async create() {}, async resolveAgent(id: string) { resolved.push(id); return { agent: { id, session } }; }, async prompt() {} },
    sessions: { async flush() { return true; }, get: () => session }, sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
  } as unknown as Context;
  const transport: ChannelTransport = { async start() {}, stop() {}, async sendFile() {}, async sendText(_chatId, text) { texts.push(text); } };
  const bridge = new DshChannelBridge(ctx, transport, owner, '/local-reminder-fixture', () => {}, heartbeat, () => clock, extras);
  let seq = 0;
  const push = (type: string, data: unknown) => { events.push({ type, data, seq: seq++ }); return events.at(-1); };
  const turn = (n: number, source: unknown, reply: string, userText = 'x') => {
    push('turn/start', { turn: n });
    push('user/message', { id: `u${n}`, role: 'user', content: [{ type: 'text', text: userText }], source });
    push('assistant/message', { turn: n, message: { content: [{ type: 'text', text: reply }] } });
    const end = push('turn/end', { turn: n, reason: { kind: 'completed' } });
    bridge.onEvent(session as never, end);
    return bridge.drain();
  };
  return { bridge, texts, turn, resolved, session, push, advance: (ms: number) => { clock += ms; } };
}

test('a plugin-initiated turn whose reply is 静默 is not delivered, but user turns and real reminders are', async () => {
  const { turn, texts } = fixture();
  await turn(1, { kind: 'user', rpcId: 'wechat-user-request' }, '静默');
  assert.deepEqual(texts, ['静默'], 'the user asked for it: deliver even a quiet-looking reply');
  await turn(2, { kind: 'plugin', plugin: 'schedule' }, '静默');
  assert.equal(texts.length, 1);
  await turn(3, { kind: 'plugin', plugin: 'schedule' }, '提醒：带合同');
  assert.deepEqual(texts.at(-1), '提醒：带合同');
  await turn(4, { kind: 'plugin', plugin: 'tool-jobs' }, '编码任务完成了。');
  assert.deepEqual(texts.at(-1), '编码任务完成了。');
});

test('resumeBound resolves the pre-registered session so native runtimes attach', async () => {
  const { bridge, resolved, session } = fixture();
  await bridge.resumeBound();
  assert.deepEqual(resolved, [session.id]);
});

const tick = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('a long WeChat user turn sends one progress reminder; pushed turns and finished turns stay silent', async t => {
  const { bridge, texts, push, session, advance } = fixture({ firstMs: 15, everyMs: 60 });
  t.after(() => bridge.close());
  // A reminder-started turn: no heartbeat however long it runs.
  push('turn/start', { turn: 1 });
  push('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: 'x' }], source: { kind: 'plugin', plugin: 'schedule' } });
  bridge.onEvent(session as never, push('step/start', { turn: 1, step: 1 }));
  await tick(40);
  assert.deepEqual(texts, []);
  bridge.onEvent(session as never, push('turn/end', { turn: 1, reason: { kind: 'completed' } }));
  await bridge.drain();
  texts.length = 0;
  // A user turn: one beat names the running tool; later steps cannot spend more unsolicited replies.
  push('turn/start', { turn: 2 });
  push('user/message', { id: 'u2', role: 'user', content: [{ type: 'text', text: '整理一下仓库' }], source: { kind: 'user', rpcId: 'wechat-user-request' } });
  bridge.onEvent(session as never, push('step/start', { turn: 2, step: 1 }));
  push('tool/call', { turn: 2, step: 1, callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'npm test', description: '跑测试' }) });
  advance(90_000);
  await tick(25);
  assert.equal(texts.length, 1);
  assert.equal(texts[0], '还在处理，已用 2 分钟。最近一步：bash：跑测试。回复“状态”查看，/cancel 停止。');
  bridge.onEvent(session as never, push('step/start', { turn: 2, step: 2 }));
  advance(300_000);
  await tick(70);
  assert.equal(texts.length, 1, 'a second step must not send another unsolicited WeChat reminder');
  bridge.onEvent(session as never, push('step/start', { turn: 2, step: 3 }));
  await tick(25);
  assert.equal(texts.length, 1, 'a later step must not re-arm the consumed reminder');
  push('assistant/message', { turn: 2, message: { content: [{ type: 'text', text: '整理好了。' }] } });
  bridge.onEvent(session as never, push('turn/end', { turn: 2, reason: { kind: 'completed' } }));
  await bridge.drain();
  await tick(80);
  assert.deepEqual(texts.slice(1), ['整理好了。'], 'no heartbeat after the turn ended');
});

test('version-1 schedule events fold locally without the removed native helper', () => {
  const change = (data: unknown) => ({ type: 'schedule/change', data, seq: 0 });
  const oneShot = { version: 1, operation: 'create', schedule: { id: 'schedule-1', kind: 'at', prompt: '带合同', scheduledAt: '2026-09-20T00:00:00.000Z' } };
  const every = { version: 1, operation: 'create', schedule: { id: 'schedule-2', kind: 'every', prompt: '巡检', everySeconds: 600, scheduledAt: '2026-09-20T01:00:00.000Z' } };
  assert.deepEqual(activeLegacyReminders([]), [], 'an empty log folds to nothing');
  assert.deepEqual(activeLegacyReminders([change(oneShot), change(every)] as never).map(record => record.id), ['schedule-1', 'schedule-2']);
  // A dispatch retires a one-shot record but only advances a fixed-rate one.
  assert.deepEqual(activeLegacyReminders([change(oneShot), change(every), change({ version: 1, operation: 'dispatch', id: 'schedule-1' })] as never).map(record => record.id), ['schedule-2']);
  assert.deepEqual(activeLegacyReminders([change(oneShot), change(every), change({ version: 1, operation: 'dispatch', id: 'schedule-2' })] as never).map(record => record.id), ['schedule-1', 'schedule-2']);
  assert.deepEqual(activeLegacyReminders([change(oneShot), change({ version: 1, operation: 'delete', id: 'schedule-1' })] as never), []);
  // Unreadable payloads are skipped instead of failing the status reply.
  assert.deepEqual(activeLegacyReminders([change({ version: 2, operation: 'create', schedule: oneShot.schedule }), change(null), change({ version: 1, operation: 'create', schedule: { kind: 'at' } })] as never), []);
});

test('heartbeat text picks a readable detail from the tool arguments and truncates', () => {
  assert.equal(describeToolCall({ name: 'read', arguments: '{"path":"/a"}' }), 'read');
  assert.equal(describeToolCall({ name: 'coder_task', arguments: JSON.stringify({ task: '  修复登录\n页 ' }) }), 'coder_task：修复登录 页');
  assert.equal(describeToolCall({ name: 'bash', arguments: '{"command":"' }), 'bash', 'partial JSON falls back to the name');
  assert.equal(describeToolCall({ name: 'bash', arguments: JSON.stringify({ command: 'x'.repeat(100) }) }).length, 80);
  assert.equal(heartbeatText(20_000), '还在处理，已用 1 分钟。回复“状态”查看，/cancel 停止。');
});

test('a voice question is answered in text, exactly like a typed one', async () => {
  const { turn, texts } = fixture({ firstMs: 60_000, everyMs: 300_000 });
  await turn(1, { kind: 'user', rpcId: 'wechat-user-request' }, '明天下午三点。', `几点开会？${TRANSCRIBED_NOTE}`);
  assert.deepEqual(texts, ['明天下午三点。'], 'a transcribed question gets the ordinary text reply');
  await turn(2, { kind: 'user', rpcId: 'wechat-user-request' }, '好的。', '写下来');
  assert.deepEqual(texts, ['明天下午三点。', '好的。']);
  await turn(3, { kind: 'plugin', plugin: 'schedule' }, '提醒：带合同', `带合同${TRANSCRIBED_NOTE}`);
  assert.equal(texts.at(-1), '提醒：带合同');
  // A spoken reply was removed on 2026-09-22: iLink accepted the voice item but the WeChat client rendered nothing.
  assert.equal(texts.length, 3, 'nothing extra goes out for a voice question');
});
