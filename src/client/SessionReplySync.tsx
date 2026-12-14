import { useEffect, useRef, useState } from 'react';
import type { SessionReplyView } from '../channels/reply-settings.js';
import { explain } from './ChannelSettings.js';

export interface SessionReplyPayload { sessionId: string; revision?: number; syncDesktopReplies?: boolean }
export type SessionReplyApi = (method: 'get' | 'save', payload: SessionReplyPayload, signal?: AbortSignal) => Promise<SessionReplyView>;

export const sessionReplyApi: SessionReplyApi = async (method, payload, signal) => {
  const rpcId = crypto.randomUUID();
  const response = await fetch(`/api/nexus-replies/${method}`, { method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000) });
  if (response.status === 401) throw new Error('session_expired');
  if (!response.ok) throw new Error('connection_failed');
  const message = await response.json();
  if (message.rpcId !== rpcId) throw new Error('connection_failed');
  if (!message.result?.ok) throw new Error(message.result?.error?.code ?? 'connection_failed');
  if (message.result.value?.sessionId !== payload.sessionId) throw new Error('connection_failed');
  return message.result.value as SessionReplyView;
};

function ReplySync({ sessionId, api }: { sessionId: string; api: SessionReplyApi }) {
  const [view, setView] = useState<SessionReplyView>();
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const requests = useRef(0);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const reload = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    saving.current = false; setBusy(false);
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      const version = ++requests.current;
      try {
        const next = await api('get', { sessionId }, controller.signal);
        if (!controller.signal.aborted && !saving.current && requests.current === version) { setView(next); setProblem(''); }
      } catch (error) {
        if (!controller.signal.aborted && !saving.current && requests.current === version) setProblem(explain((error as Error).message));
      }
    };
    reload.current = load;
    const poll = async () => {
      if (!saving.current) await load();
      if (!controller.signal.aborted) timer = setTimeout(() => { void poll(); }, 5000);
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [sessionId, api]);

  const save = async (syncDesktopReplies: boolean) => {
    const controller = lifetime.current;
    if (!view?.bound || !controller || saving.current) return;
    ++requests.current;
    saving.current = true; setBusy(true); setProblem('');
    try {
      const next = await api('save', { sessionId, revision: view.revision, syncDesktopReplies }, controller.signal);
      if (!controller.signal.aborted) setView(next);
    } catch (error) {
      if (!controller.signal.aborted) setProblem(explain((error as Error).message));
    } finally {
      if (!controller.signal.aborted) { saving.current = false; setBusy(false); }
    }
  };

  if (view && !view.bound) return null;
  if (!view && !problem) return null;
  return <section className="nexus-reply-sync" aria-label="手机回复设置">
    {view && <>
      <label><input type="checkbox" checked={view.syncDesktopReplies} disabled={busy || !!problem}
        onChange={event => { void save(event.target.checked); }} />同步电脑回复到手机</label>
      <p className="nexus-channel-hint">仅此会话，默认关闭。手机发起的任务仍会通知手机；开启后同步接下来的电脑聊天回复及主动交付的文件。</p>
    </>}
    {problem && <p role="alert">{problem} <button type="button" disabled={busy} onClick={() => { void reload.current(); }}>重新载入</button></p>}
  </section>;
}

/** The input dock passes the exact viewed session; changing tabs never changes the channel's binding. */
export function SessionReplySync({ sessionId, api = sessionReplyApi }: { sessionId: string; api?: SessionReplyApi }) {
  if (!/^nexus-(wechat|feishu|wecom)-[a-f0-9]{32}(?:-\d+)?$/.test(sessionId)) return null;
  return <ReplySync key={sessionId} sessionId={sessionId} api={api} />;
}
