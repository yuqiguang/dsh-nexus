import { SessionReplySettings, type ReplySettingsDeps, type ReplySettingsDomain } from '../src/channels/reply-settings.js';

export function replySettingsFixture(deps: ReplySettingsDeps) {
  const rows = new Map<string, unknown>();
  let failWrites = false;
  const table = { get: (key: string) => rows.get(key), async put(key: string, value: unknown) {
    if (failWrites) throw new Error('write failed');
    rows.set(key, structuredClone(value));
  } };
  const domain = { table: () => table, async close() {} } as unknown as ReplySettingsDomain;
  return { settings: new SessionReplySettings(domain, deps), rows, reopen: () => new SessionReplySettings(domain, deps),
    failWrites: (fail: boolean) => { failWrites = fail; } };
}
