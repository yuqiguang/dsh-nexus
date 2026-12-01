import { runEvidenceSchema } from './run-evidence.js';
import { diagnosticFixtureSchema } from './diagnostics.js';
import { qualitySchema } from './quality.js';
import { advanceTiming, initialTiming, TIMING_PHASES } from './timing.js';
import { REVIEW_FAILURES, REVIEW_ERROR_CODES } from './review.js';
import { briefSnapshotSchema } from './brief.js';
import { acceptanceChecksSchema } from './acceptance-checks.js';
import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain';
import { randomBytes } from 'node:crypto';
import { z, type ZodType } from 'zod';
import { isActive, type HabitRule, type TaskRecord } from './types.js';
import { revisionSchema } from './revision.js';
import { nativeGoalRefSchema } from './native-goal.js';
import { taskActionReceiptSchema, type TaskActionReceipt } from './controls.js';

const decisionSchema = z.object({
  authorization: z.object({ source: z.literal('native-user-question'), scope: z.literal('once'), taskId: z.string(), ownerSession: z.string(), cwd: z.string(),
    briefId: z.string().optional(), briefRevision: z.number().int().positive().optional(), operationId: z.string().regex(/^[a-f0-9]{64}$/) }).optional(),
  at: z.number(),
  kind: z.enum(['command', 'file-write', 'file-read', 'network', 'question', 'other']),
  summary: z.string(),
  layer: z.enum(['hard', 'habit', 'user', 'supervisor']),
  outcome: z.enum(['allow', 'deny', 'answer', 'ask', 'timeout']),
  reason: z.string().optional(),
  blockKey: z.string().optional(),
  remembered: z.array(z.string()).optional(),
});

const resultSchema = z.object({
  revision: revisionSchema.optional(),
  artifactChecks: z.array(z.object({ path: z.string(), ok: z.boolean(), detail: z.string(), sha256: z.string().optional(), size: z.number().nonnegative().optional() })).optional(),
  execution: z.enum(['completed', 'failed', 'stopped']).optional(),
  verification: z.enum(['passed', 'failed', 'not-run']).optional(),
  preflightCheck: z.object({ command: z.string(), ok: z.boolean(), executed: z.boolean(), output: z.string() }).optional(),
  summary: z.string(),
  changedFiles: z.array(z.string()),
  commits: z.array(z.string()).optional(),
  outsideRoots: z.array(z.string()),
  verifyOk: z.boolean().optional(),
  verifyOutput: z.string().optional(),
  verifyChecks: z.array(z.object({ command: z.string(), ok: z.boolean(), executed: z.boolean(), output: z.string() })).optional(),
  detail: z.string().optional(),
});

export const taskSchema: ZodType<TaskRecord> = z.object({
  runEvidence: runEvidenceSchema.optional(), diagnostic: diagnosticFixtureSchema.optional(),
  qualityReviewRequired: z.boolean().optional(), quality: qualitySchema.optional(),
  nativeGoal: nativeGoalRefSchema.optional(),
  startRevision: revisionSchema.optional(),
  workspace: z.string().optional(),
  actionRequestId: z.string().optional(),
  outputs: z.array(z.string()).max(100).optional(),
  acceptanceChecks: acceptanceChecksSchema.optional(),
  timing: z.object({ since: z.number(), phase: z.enum(TIMING_PHASES).optional(),
    ms: z.object({ queue: z.number().nonnegative(), execution: z.number().nonnegative(), review: z.number().nonnegative(), user: z.number().nonnegative(), verification: z.number().nonnegative(), retry: z.number().nonnegative() }),
    reviews: z.number().int().nonnegative(), retries: z.number().int().nonnegative(), toolRetries: z.number().int().nonnegative().optional(), resumes: z.number().int().nonnegative().optional() }).optional(),
  reviewDepth: z.number().int().nonnegative().optional(),
  verificationOnly: z.boolean().optional(),
  id: z.string(),
  coder: z.enum(['claude', 'codex', 'gemini', 'antigravity']),
  description: z.string(),
  continuation: z.string().optional(),
  preflight: z.string().optional(),
  brief: briefSnapshotSchema.optional(),
  planStep: z.string().optional(),
  cwd: z.string(),
  verify: z.string().optional(),
  verifyCommands: z.array(z.string()).max(9).optional(),
  verifyCwd: z.string().optional(),
  verifyNetwork: z.enum(['offline', 'loopback', 'ask']).optional(),
  verificationSkipped: z.object({ at: z.number(), command: z.string() }).optional(),
  stopReason: z.string().optional(),
  stopCause: z.enum(['user-wait-timeout', 'retry-no-progress']).optional(),
  userWaitTimeout: z.object({ startedAt: z.number(), endedAt: z.number(), summary: z.string(), reason: z.string().optional() }).optional(),
  retry: z.object({ source: z.enum(['tool', 'nexus']), phase: z.enum(['waiting', 'resuming', 'recovered', 'stopped']), reason: z.string(),
    waitedMs: z.number().nonnegative().optional(), prolonged: z.boolean().optional(),
    attempt: z.number().int().nonnegative().optional(), maxAttempts: z.number().int().nonnegative().optional(), retryAt: z.number().optional() }).optional(),
  permissions: z.object({ version: z.literal(1), mode: z.literal('unattended'), securityMode: z.enum(['standard', 'strict', 'full']).optional(), writableRoots: z.array(z.string()), network: z.enum(['ask', 'unrestricted']), webResearch: z.boolean().optional(), autoApproveSafe: z.boolean().optional(), reviewPolicy: z.object({ commands: z.enum(['auto', 'ask']), files: z.enum(['auto', 'ask']), network: z.enum(['auto', 'ask']), instructions: z.string().max(4000) }).strict().optional(), reviewRoots: z.array(z.string()).optional(), allowedNetworkDomains: z.array(z.string()).default([]),
    maxDurationMs: z.number().positive(), maxRepeatedDenials: z.number().int().positive(), isolation: z.enum(['codex-workspace', 'claude-sandbox', 'dsh-supervised', 'unrestricted']) }).optional(),
  status: z.enum(['queued', 'running', 'waiting-user', 'verifying', 'completed', 'failed', 'cancelled', 'interrupted']),
  ownerSession: z.string(),
  jobId: z.string().optional(),
  completionNotice: z.object({ messageId: z.string(), seq: z.number().int().nonnegative(), at: z.number() }).optional(),
  coderSessionId: z.string().optional(),
  resumedFrom: z.string().optional(),
  replaces: z.string().optional(),
  dependsOn: z.array(z.string()).max(10).optional(),
  createdAt: z.number(),
  startedAt: z.number().optional(),
  updatedAt: z.number(),
  escalations: z.number(),
  decisions: z.array(decisionSchema),
  safetyReviews: z.array(z.object({ at: z.number(), id: z.string(), taskId: z.string(), phase: z.enum(['request', 'result']), provider: z.string().optional(), model: z.string().optional(), system: z.string().optional(), input: z.string().optional(), output: z.string().optional(), reason: z.string().optional(),
    attempt: z.number().int().positive().optional(), maxTokens: z.number().int().positive().optional(), finishReason: z.string().optional(), failure: z.enum(REVIEW_FAILURES).optional(), errorCode: z.enum(REVIEW_ERROR_CODES).optional(),
    usage: z.object({ inputTokens: z.number(), outputTokens: z.number(), reasoningTokens: z.number().optional(), totalTokens: z.number().optional() }).optional() })).optional(),
  autoAllowed: z.number().optional(),
  pending: z.object({ at: z.number(), kind: decisionSchema.shape.kind, summary: z.string(), detail: z.string().optional(), reason: z.string().optional() }).optional(),
  result: resultSchema.optional(),
  activity: z.string().optional(),
  trace: z.array(z.object({ at: z.number(), text: z.string() })).optional(),
});

export const ruleSchema: ZodType<HabitRule> = z.object({
  id: z.string(),
  source: z.enum(['user', 'learned', 'project']),
  kind: z.enum(['command', 'file-write', 'file-read', 'question', 'other']),
  pattern: z.string(),
  decision: z.enum(['allow', 'deny', 'answer']),
  answer: z.string().optional(),
  note: z.string().optional(),
  createdAt: z.number(),
});

export const coderDomain = defineDomain({
  name: 'nexus_coders',
  version: 1,
  layout: 'per-record',
  tables: { tasks: domainTable<string, TaskRecord>(taskSchema), rules: domainTable<string, HabitRule>(ruleSchema),
    actions: domainTable<string, TaskActionReceipt>(taskActionReceiptSchema) },
});

export type CoderDomain = Domain<typeof coderDomain>;

/** Opens the domain; narrowed to what tests must fake. */
export interface DomainOpener {
  open(spec: typeof coderDomain): Promise<CoderDomain>;
}

const KEEP_DECISIONS = 50;

export type RuleInput = Pick<HabitRule, 'kind' | 'pattern' | 'decision' | 'answer' | 'note'> & { source?: HabitRule['source'] };

/** Task records and habit rules live in native storage so a restart can report what was interrupted and keep what was learned. */
export class CoderStore {
  private constructor(private readonly domain: CoderDomain) {}

  static async open(facility: DomainOpener): Promise<CoderStore> {
    return new CoderStore(await facility.open(coderDomain));
  }

  private get tasks() { return this.domain.table('tasks'); }
  private get ruleTable() { return this.domain.table('rules'); }

  get(id: string): TaskRecord | undefined { return this.tasks.get(id); }
  action(id: string) { return this.domain.table('actions').get(id); }
  actions(taskId: string) { return [...this.domain.table('actions').entries()].map(([, action]) => action).filter(action => action.taskId === taskId).sort((a, b) => b.at - a.at); }
  putAction(action: TaskActionReceipt) { return this.domain.table('actions').put(action.requestId, action); }

  list(): TaskRecord[] {
    return [...this.tasks.entries()].map(([, task]) => task).sort((a, b) => b.createdAt - a.createdAt);
  }

  active(): TaskRecord[] { return this.list().filter(isActive); }

  put(task: TaskRecord): Promise<void> { return this.tasks.put(task.id, { ...task, timing: task.timing ?? initialTiming(task) }); }

  /** Linking UI placement must not change the task's last execution timestamp. */
  async linkNotice(id: string, notice: NonNullable<TaskRecord['completionNotice']>): Promise<void> {
    await this.tasks.update(id, current => current.completionNotice ? current : { ...current, completionNotice: notice });
  }

  /** Quality annotations do not change the executed result or invalidate feedback on identical acceptance evidence. */
  recordQuality(id: string, change: (task: TaskRecord) => NonNullable<TaskRecord['quality']>): Promise<TaskRecord> {
    return this.tasks.update(id, current => ({ ...current, quality: change(current) }));
  }

  async auditReview(record: import('./review.js').ReviewAudit): Promise<void> {
    await this.update(record.taskId, current => ({ safetyReviews: [...(current.safetyReviews ?? []), { ...record, at: Date.now() }].slice(-100) }));
  }

  update(id: string, change: (task: TaskRecord) => Partial<TaskRecord>): Promise<TaskRecord> {
    return this.tasks.update(id, current => {
      const next = change(current);
      const decisions = next.decisions ?? current.decisions;
      const now = Date.now();
      const merged = { ...current, ...next, decisions: decisions.slice(-KEEP_DECISIONS), updatedAt: now };
      return { ...merged, timing: advanceTiming(current, merged, now) };
    });
  }

  /** Jobs do not survive the process: anything still active at startup was interrupted. */
  async markInterrupted(): Promise<string[]> {
    const interrupted = this.active();
    for (const task of interrupted) {
      await this.tasks.update(task.id, current => ({ ...current, timing: current.timing ? { ...advanceTiming(current, current, current.updatedAt)!, phase: undefined } : undefined, updatedAt: Date.now(), status: 'interrupted', pending: undefined, reviewDepth: 0, ...(task.retry ? { retry: { ...task.retry, phase: 'stopped' as const, retryAt: undefined, reason: 'DSH 已重启，自动续接已停止；请在所属会话检查后继续' } } : {}), result: {
        summary: task.status === 'queued' ? '进程重启，排队任务未自动启动；请确认后重新派发。' : '进程重启，任务中断；编码工具的会话 ID 已保留，可以续接。', changedFiles: [], outsideRoots: [],
        ...(task.result ?? {}),
      } }));
    }
    return interrupted.map(task => task.id);
  }

  /** Stored rules, oldest first: user-set rules before learned ones, so the user's own word matches first. */
  rules(): HabitRule[] {
    const order = { user: 0, learned: 1, project: 2 };
    return [...this.ruleTable.entries()].map(([, rule]) => rule)
      .sort((a, b) => order[a.source] - order[b.source] || a.createdAt - b.createdAt);
  }

  /** Adds a rule, or returns the identical rule that already exists. */
  async addRule(input: RuleInput): Promise<{ rule: HabitRule; existed: boolean }> {
    const existing = this.rules().find(rule => rule.kind === input.kind && rule.pattern === input.pattern
      && rule.decision === input.decision && (rule.answer ?? '') === (input.answer ?? ''));
    if (existing) return { rule: existing, existed: true };
    const rule: HabitRule = { id: `cr-${randomBytes(4).toString('hex')}`, source: input.source ?? 'user', kind: input.kind,
      pattern: input.pattern, decision: input.decision, ...(input.answer ? { answer: input.answer } : {}),
      ...(input.note ? { note: input.note } : {}), createdAt: Date.now() };
    await this.ruleTable.put(rule.id, rule);
    return { rule, existed: false };
  }

  removeRule(id: string): Promise<boolean> { return this.ruleTable.delete(id); }

  close(): Promise<void> { return this.domain.close(); }
}
