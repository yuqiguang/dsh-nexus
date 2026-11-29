import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import type { Records } from '../src/channels/records.js';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolCallId } from '@deepseek-ai/dsh-llm';
import type { GenerateOptions } from '@deepseek-ai/dsh-llm';
import type { SessionId } from '@deepseek-ai/dsh-session';
import { executeNativeTool, type NativeToolContext } from '../src/dsh/tools.js';
import { scheduleCatalog } from '../src/dsh/schedule.js';

/** Exercise the public tool pipeline on either supported host interface. */
export function smokeTool(ctx: Context, input: NativeToolContext & { name: string; arguments: Record<string, unknown>; callId: ToolCallId }) {
  return executeNativeTool(ctx, input.name, input.arguments, input, input.callId);
}

/** Exchange the host's public browser entry for a cookie, including the 0.2.3 token provider. */
export async function smokeCookie(ctx: Context, origin: string): Promise<string> {
  const connection = ctx.connection as unknown as { authenticatedUrl?: (baseUrl: string) => string };
  let url: string | undefined;
  if (typeof connection.authenticatedUrl === 'function') url = connection.authenticatedUrl(origin);
  else {
    const entries: { label: string; url: string }[] = [];
    (ctx as unknown as { emit(event: 'webserver/entry-url', baseUrl: string, entries: { label: string; url: string }[]): void })
      .emit('webserver/entry-url', origin, entries);
    url = entries.find(entry => entry.label === 'dsh web')?.url;
  }
  assert.ok(url, 'host did not contribute its authenticated browser entry');
  assert.equal(new URL(url).origin, new URL(origin).origin, 'fixture login must stay on its local host');
  const exchange = await fetch(url, { redirect: 'manual' });
  assert.equal(exchange.status, 303, 'host token exchange must succeed');
  const cookie = exchange.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  assert.ok(cookie, 'host token exchange must issue a cookie');
  return cookie;
}

/** Normalize fixed-session Host reminders and frozen Session reminder fixtures. */
export function smokeSchedules(ctx: Context) {
  return scheduleCatalog(ctx.get('schedule') as { catalog(): Promise<unknown[]> } | undefined);
}

export function smokeInactiveStatus(ctx: Context) {
  return typeof (ctx.get('schedule') as { edit?: unknown } | undefined)?.edit === 'function' ? 'ended' : 'inactive';
}

export function smokeScheduleHistory(ctx: Context, sessionId: SessionId, id: string) {
  const service = ctx.get('schedule') as { edit?: unknown; history(request: unknown): Promise<{ records: unknown[] } | { code: string }> };
  return service.history({ id, limit: 10, ...(typeof service.edit === 'function' ? {} : { sessionId }) });
}

export function smokeDailySchedule(ctx: Context, sessionId: SessionId, input: { title: string; prompt: string; daily: { time: string; time_zone: string } }) {
  const service = ctx.get('schedule') as { edit?: unknown; create(request: unknown, actor?: unknown): Promise<{ id: string; prompt: string }> };
  return typeof service.edit === 'function'
    ? service.create({ title: input.title, prompt: input.prompt, timing: { kind: 'daily', daily: input.daily }, target: { kind: 'session', sessionId } }, sessionId)
    : service.create(sessionId, input);
}

/** Model fixtures use the schema actually sent by their host, including its explicit destination. */
export function smokeScheduleArgs(options: Pick<GenerateOptions, 'tools'>, input: { title: string; prompt: string; after_seconds?: number; every_seconds?: number }): Record<string, unknown> {
  const schema = options.tools?.find(tool => tool.name === 'schedule_create')?.parameters;
  const fields = (schema?.properties ?? schema) as Record<string, unknown> | undefined;
  if (!fields?.rrule) return { ...input };
  const interval = input.every_seconds;
  const start = new Date(Date.now() + (input.after_seconds ?? 0) * 1000).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  assert.ok(interval === undefined || interval % 60 === 0, 'RRule fixtures use minute intervals');
  return { title: input.title, prompt: input.prompt, target: 'this_session',
    rrule: `DTSTART:${start}\nRRULE:${interval === undefined ? 'FREQ=DAILY;COUNT=1' : `FREQ=MINUTELY;INTERVAL=${interval / 60}`}` };
}

/** Frozen single reminders and current Host batches carry structured prompt evidence. */
export function smokeReminderPrompts(text: string): string[] {
  const single = /^reminder_prompt_json: (.+)$/m.exec(text)?.[1];
  if (single) {
    const prompt: unknown = JSON.parse(single);
    assert.equal(typeof prompt, 'string');
    return [prompt as string];
  }
  const batch = /^reminders_json: (.+)$/m.exec(text)?.[1];
  assert.ok(batch, 'native reminder has no structured prompt');
  const records: unknown = JSON.parse(batch);
  assert.ok(Array.isArray(records) && records.length > 0);
  return records.map(record => {
    assert.equal(typeof record?.reminder_prompt, 'string');
    return record.reminder_prompt as string;
  });
}

export class MemoryRecords implements Records {
  readonly values = new Map<string, unknown>();
  private tail: Promise<unknown> = Promise.resolve();
  async read(key: string): Promise<unknown> { return structuredClone(this.values.get(key)); }
  async modify(key: string, update: (value: unknown) => Promise<unknown>): Promise<unknown> {
    const task = this.tail.catch(() => {}).then(async () => {
      const value = await update(await this.read(key));
      if (value !== undefined) this.values.set(key, structuredClone(value));
      return this.read(key);
    });
    this.tail = task;
    return task;
  }
}

export async function until(predicate: () => boolean | Promise<boolean>, description: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!await predicate()) {
    assert.ok(Date.now() < deadline, description);
    await delay(2);
  }
}

export function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

function runs(command: string, args: string[]): boolean {
  try { execFileSync(command, args, { stdio: 'ignore', timeout: 5000 }); return true; } catch { return false; }
}

/**
 * `process.platform === 'linux'` is not the same claim as "this machine can isolate a process".
 * A kernel can be built or configured to refuse unprivileged user namespaces (`unshare --user`),
 * which is the guard the coder process tests actually need.
 */
export function hasUserNamespaces(): boolean {
  return process.platform === 'linux' && runs('unshare', ['--user', '--map-root-user', 'true']);
}

/**
 * The confined local check additionally shells out to `bwrap` and to `ip link set lo up` inside a
 * private network namespace — see src/coders/local-check.ts. Neither is guaranteed: bubblewrap is
 * absent from the GitHub Actions runner images and from slim container images, so gating these
 * tests on the platform alone reports a capability the machine does not have and they fail instead
 * of saying why. Gate on the real thing and let the skip reason name what is missing.
 *
 * This is a guard on the *test*, not on the feature: the code still refuses to run a confined
 * check without full enforcement rather than degrading, and CI installs bubblewrap so the
 * coverage is not lost there.
 */
export function missingLocalCheckDependency(): string | undefined {
  if (process.platform !== 'linux') return `needs Linux, this is ${process.platform}`;
  if (!runs('bwrap', ['--version'])) return 'bubblewrap (bwrap) is not installed';
  if (!runs('ip', ['-V'])) return 'iproute2 (ip) is not installed';
  if (!hasUserNamespaces()) return 'unprivileged user namespaces are disabled';
  return undefined;
}
