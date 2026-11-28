import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import { z } from 'zod';
import { ChannelError } from './types.js';

interface ReplySettingsRecord {
  revision: number;
  syncDesktopReplies: boolean;
  /** Enabling sync applies to subsequent replies, including a turn that is still running. */
  afterSeq: number;
}

export const replySettingsDomain = defineDomain({ name: 'nexus_reply_settings', version: 1, layout: 'per-record', tables: {
  sessions: domainTable<string, ReplySettingsRecord>(z.object({ revision: z.number().int().positive(), syncDesktopReplies: z.boolean(), afterSeq: z.number().int().min(-1) })),
} });
export type ReplySettingsDomain = Domain<typeof replySettingsDomain>;

export interface SessionReplyView {
  sessionId: string;
  /** Only the channel's current, mounted session can opt into desktop reply sync. */
  bound: boolean;
  revision: number;
  syncDesktopReplies: boolean;
}
export interface ReplySettingsDeps {
  isBound(sessionId: string): boolean;
  events(sessionId: string): Promise<readonly SessionEvent[]>;
}

/** A preference for one native session; it never changes task provenance or channel binding. */
export class SessionReplySettings {
  private readonly saves = new Map<string, Promise<unknown>>();
  private stopped = false;
  constructor(private readonly domain: ReplySettingsDomain, private readonly deps: ReplySettingsDeps) {}
  static async open(opener: { open(spec: typeof replySettingsDomain): Promise<ReplySettingsDomain> }, deps: ReplySettingsDeps) {
    return new SessionReplySettings(await opener.open(replySettingsDomain), deps);
  }

  allowsTurn(sessionId: string, events: readonly SessionEvent[], turn: number): boolean {
    if (this.stopped) return false;
    const settings = this.domain.table('sessions').get(sessionId);
    if (!settings?.syncDesktopReplies) return false;
    const boundary = events.findLast(event => (event.type === 'turn/end' || event.type === 'turn/start') && event.data.turn === turn);
    return !!boundary && boundary.seq > settings.afterSeq;
  }

  private view(sessionId: string): SessionReplyView {
    const settings = this.domain.table('sessions').get(sessionId);
    return { sessionId, bound: this.deps.isBound(sessionId), revision: settings?.revision ?? 0,
      syncDesktopReplies: settings?.syncDesktopReplies ?? false };
  }

  async handle(method: string, payload: unknown): Promise<SessionReplyView> {
    if (this.stopped) throw new ChannelError('connection_cancelled');
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new ChannelError('invalid_configuration');
    const input = payload as Record<string, unknown>, sessionId = input.sessionId;
    if (typeof sessionId !== 'string' || !/^nexus-(wechat|feishu|wecom)-[a-f0-9]{32}(?:-\d+)?$/.test(sessionId)) throw new ChannelError('invalid_configuration');
    if (method === 'get') return this.view(sessionId);
    if (method !== 'save') throw new ChannelError('unknown_action');
    if (typeof input.syncDesktopReplies !== 'boolean' || !Number.isSafeInteger(input.revision) || Number(input.revision) < 0) throw new ChannelError('invalid_configuration');
    const syncDesktopReplies = input.syncDesktopReplies;
    const save = (this.saves.get(sessionId) ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (this.stopped) throw new ChannelError('connection_cancelled');
      if (!this.deps.isBound(sessionId)) throw new ChannelError('channel_session_changed');
      const current = this.view(sessionId);
      if (input.revision !== current.revision) throw new ChannelError('configuration_changed');
      const events = await this.deps.events(sessionId);
      // Navigation or a disconnect while the log was being read cannot enable a different session.
      if (this.stopped) throw new ChannelError('connection_cancelled');
      if (!this.deps.isBound(sessionId)) throw new ChannelError('channel_session_changed');
      const afterSeq = events.reduce((last, event) => Math.max(last, event.seq), -1);
      await this.domain.table('sessions').put(sessionId, { revision: current.revision + 1, syncDesktopReplies, afterSeq });
      return this.view(sessionId);
    });
    this.saves.set(sessionId, save);
    try { return await save; }
    finally { if (this.saves.get(sessionId) === save) this.saves.delete(sessionId); }
  }

  async close(): Promise<void> {
    this.stopped = true;
    await Promise.allSettled(this.saves.values());
    await this.domain.close();
  }
}
