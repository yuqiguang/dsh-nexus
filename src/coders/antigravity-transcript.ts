import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import type { TranscriptEntry } from './transcript.js';
import { redact } from './normalize.js';
import { commandMentionsEnvironment, isEnvironmentFile } from './rules.js';

function transcriptPath(home: string, cwd: string, sessionId: string): string {
  if (!/^[a-zA-Z0-9_-]{1,200}$/.test(sessionId)) throw new Error('antigravity_session_id_invalid');
  return join(home, 'nexus-transcripts', createHash('sha256').update(resolve(cwd)).digest('hex'), `${sessionId}.jsonl`);
}

/** Persist bounded, redacted ACP events; Antigravity's private binary session store remains its own. */
export async function recordAntigravityUpdate(home: string, cwd: string, sessionId: string, update: Record<string, any>, env: NodeJS.ProcessEnv = {}): Promise<void> {
  const entry: TranscriptEntry = { at: Date.now(), kind: 'tool', title: String(update.title ?? update.sessionUpdate ?? 'Antigravity') };
  if (['user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk'].includes(update.sessionUpdate)) {
    if (update.content?.type !== 'text' || typeof update.content.text !== 'string') return;
    entry.kind = update.sessionUpdate === 'user_message_chunk' ? 'user' : update.sessionUpdate === 'agent_thought_chunk' ? 'reasoning' : 'message';
    entry.title = entry.kind === 'user' ? '任务说明' : entry.kind === 'reasoning' ? '思考' : 'Antigravity';
    entry.body = update.content.text;
  } else if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
    const input = update.rawInput ?? {};
    const paths = Array.isArray(update.locations) ? update.locations.map((location: any) => location?.path).filter((path: unknown) => typeof path === 'string') : [];
    const environment = paths.some((path: string) => isEnvironmentFile(path)) || ['path', 'file_path'].some(key => typeof input[key] === 'string' && isEnvironmentFile(input[key]))
      || [input.command, entry.title].some(value => typeof value === 'string' && commandMentionsEnvironment(value));
    entry.kind = update.kind === 'execute' ? 'command' : update.kind === 'edit' ? 'edit' : 'tool';
    entry.title = environment ? '环境配置（内容已隐藏）' : entry.title;
    entry.body = environment ? '环境配置内容已隐藏。' : JSON.stringify({ input, content: update.content, output: update.rawOutput });
    if (['failed', 'cancelled'].includes(update.status)) entry.error = true;
  } else return;
  const safe = (value: string) => {
    for (const [name, secret] of Object.entries(env)) if (secret && /KEY|TOKEN|SECRET|PASSWORD|AUTH/i.test(name)) value = value.split(secret).join('***');
    return redact(value);
  };
  entry.title = safe(entry.title).slice(0, 300);
  entry.body = safe(entry.body ?? '').slice(0, entry.kind === 'reasoning' ? 4000 : 20_000);
  const file = transcriptPath(home, cwd, sessionId);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await appendFile(file, JSON.stringify({ version: 1, cwd: resolve(cwd), sessionId, entry }) + '\n', { mode: 0o600 });
}

export async function antigravityTranscript(homes: string[], cwd: string, sessionId: string, window: { from: number; to: number }): Promise<{ entries: TranscriptEntry[]; source?: string }> {
  if (!/^[a-zA-Z0-9_-]{1,200}$/.test(sessionId)) return { entries: [] };
  for (const home of homes) {
    const source = transcriptPath(home, cwd, sessionId), file = await readFile(source, 'utf8').catch(() => undefined);
    if (file === undefined) continue;
    const entries: TranscriptEntry[] = [];
    for (const line of file.split('\n')) {
      try {
        const record = JSON.parse(line), entry = record.entry;
        if (record.version !== 1 || record.cwd !== resolve(cwd) || record.sessionId !== sessionId || !entry || !Number.isFinite(entry.at)
          || entry.at < window.from || entry.at > window.to || !['user', 'message', 'reasoning', 'command', 'edit', 'tool', 'interrupted'].includes(entry.kind) || typeof entry.title !== 'string') continue;
        entries.push({ at: entry.at, kind: entry.kind, title: redact(entry.title).slice(0, 300),
          ...(typeof entry.body === 'string' ? { body: redact(entry.body).slice(0, 20_000) } : {}), ...(entry.error === true ? { error: true } : {}) });
      } catch { /* Ignore an incomplete append while a task is active. */ }
    }
    return { entries: entries.slice(-400), source };
  }
  return { entries: [] };
}
