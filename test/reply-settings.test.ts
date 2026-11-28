import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import { sessionIdFor } from '../src/channels/protocol.js';
import { replySettingsFixture } from './reply-settings-fixture.js';

const sessionId = sessionIdFor('reply-bot', 'owner', 'owner', 'wechat');
const other = sessionIdFor('reply-bot', 'other', 'other', 'wechat');
const ended = (turn: number, seq: number) => [{ type: 'turn/end', data: { turn, reason: { kind: 'completed' } }, seq, time: seq }] as SessionEvent[];

test('desktop reply sync defaults off, persists for one session, and never replays earlier replies when enabled', async () => {
  const events = ended(1, 10);
  const f = replySettingsFixture({ isBound: () => true, events: async () => events });
  assert.deepEqual(await f.settings.handle('get', { sessionId }), { sessionId, bound: true, revision: 0, syncDesktopReplies: false });
  assert.equal(f.settings.allowsTurn(sessionId, events, 1), false);
  const saved = await f.settings.handle('save', { sessionId, revision: 0, syncDesktopReplies: true });
  assert.equal(saved.syncDesktopReplies, true);
  assert.equal(f.settings.allowsTurn(sessionId, events, 1), false, 'completed local history stays local');
  assert.equal(f.settings.allowsTurn(sessionId, ended(2, 11), 2), true);
  const restarted = f.reopen();
  assert.deepEqual(await restarted.handle('get', { sessionId }), saved);
  assert.equal((await restarted.handle('get', { sessionId: other })).syncDesktopReplies, false, 'another owner does not inherit the preference');
  assert.equal((await restarted.handle('get', { sessionId: `${sessionId}-1` })).syncDesktopReplies, false, 'new sessions default off');
  await restarted.handle('save', { sessionId, revision: 1, syncDesktopReplies: false });
  assert.equal(restarted.allowsTurn(sessionId, ended(3, 12), 3), false);
  await restarted.close();
  assert.equal(restarted.allowsTurn(sessionId, ended(3, 12), 3), false);
});

test('the preference validates revisions and serializes concurrent changes without losing the first saved choice', async () => {
  const f = replySettingsFixture({ isBound: () => true, events: async () => [] });
  const outcomes = await Promise.allSettled([
    f.settings.handle('save', { sessionId, revision: 0, syncDesktopReplies: true }),
    f.settings.handle('save', { sessionId, revision: 0, syncDesktopReplies: false }),
  ]);
  assert.equal(outcomes[0]!.status, 'fulfilled');
  assert.equal(outcomes[1]!.status, 'rejected');
  if (outcomes[1]!.status === 'rejected') assert.match(String(outcomes[1]!.reason), /configuration_changed/);
  assert.equal((await f.settings.handle('get', { sessionId })).syncDesktopReplies, true);
  for (const payload of [{ sessionId: 'native-session' }, { sessionId, revision: '1', syncDesktopReplies: true },
    { sessionId, revision: -1, syncDesktopReplies: false }, { sessionId, revision: 1, syncDesktopReplies: 'yes' }]) {
    await assert.rejects(f.settings.handle('save', payload), /invalid_configuration/);
  }
  await assert.rejects(f.settings.handle('unknown', { sessionId }), /unknown_action/);
});

test('unbound sessions and navigation during a save cannot enable sync; storage failure leaves the preference disabled', async () => {
  let bound = false;
  let readEvents = async (): Promise<readonly SessionEvent[]> => [];
  const f = replySettingsFixture({ isBound: () => bound, events: () => readEvents() });
  assert.equal((await f.settings.handle('get', { sessionId })).bound, false);
  await assert.rejects(f.settings.handle('save', { sessionId, revision: 0, syncDesktopReplies: true }), /channel_session_changed/);
  bound = true;
  readEvents = async () => { bound = false; return []; };
  await assert.rejects(f.settings.handle('save', { sessionId, revision: 0, syncDesktopReplies: true }), /channel_session_changed/);
  bound = true; readEvents = async () => [];
  f.failWrites(true);
  await assert.rejects(f.settings.handle('save', { sessionId, revision: 0, syncDesktopReplies: true }), /write failed/);
  assert.equal((await f.settings.handle('get', { sessionId })).syncDesktopReplies, false);
  f.failWrites(false);
  await f.settings.handle('save', { sessionId, revision: 0, syncDesktopReplies: true });
  assert.equal((await f.settings.handle('get', { sessionId })).syncDesktopReplies, true);
});
