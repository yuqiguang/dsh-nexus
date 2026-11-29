import { z } from 'zod';
import { revisionSchema } from '../coders/revision.js';
import { isAbsolute } from 'node:path';

const text = (max: number) => z.string().trim().min(1).max(max).refine(value => !value.includes('\0'), '不能包含 NUL');
export const relativeArtifactPath = text(500).refine(value => /^[A-Za-z0-9_.+@=/\-]+$/.test(value)
  && !value.startsWith('/') && !value.split('/').some(part => !part || part === '.' || part === '..'), '产物路径须为无上级跳转的相对路径');
export const targetConfigSchema = z.object({
  name: text(80), sshHost: text(200).regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/),
  sshUser: text(100).regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/).optional(), sshPort: z.number().int().min(1).max(65535).default(22),
  sshConfigFile: text(4000).refine(value => isAbsolute(value), 'SSH 配置文件须为本机绝对路径').optional(), remoteRoot: text(1000).refine(value => /^\/[A-Za-z0-9_.+@=/\-]+$/.test(value)
    && value !== '/' && !value.split('/').slice(1).some(part => !part || part === '.' || part === '..'), '远程目录须为明确的 Linux 绝对路径'),
  artifacts: z.array(relativeArtifactPath).min(1).max(100), buildCommand: text(4000).optional(),
  verifyCommands: z.array(text(2000)).max(10).default([]), deployCommand: text(4000), startCommand: text(4000).optional(),
  healthCommand: text(4000), rollbackCommand: text(4000).optional(),
  migration: z.object({ command: text(4000), recovery: text(4000) }).strict().optional(),
  stageMinutes: z.number().int().min(1).max(60).default(10),
}).strict();
export type DeploymentTargetConfig = z.infer<typeof targetConfigSchema>;
export const targetSchema = z.object({ id: z.string().regex(/^dt-[0-9a-f-]{36}$/), revision: z.number().int().positive(),
  project: text(4000), createdBy: text(200), createdAt: z.number(), updatedAt: z.number(), config: targetConfigSchema });
export type DeploymentTarget = z.infer<typeof targetSchema>;
export const artifactSchema = z.object({ path: relativeArtifactPath, size: z.number().int().nonnegative(), sha256: z.string().regex(/^[a-f0-9]{64}$/), mode: z.enum(['0644', '0755']) });
export type ReleaseArtifact = z.infer<typeof artifactSchema>;
export const STEP_NAMES = ['build', 'verify', 'connect', 'upload', 'checksum', 'migration', 'deploy', 'activate', 'start', 'health', 'probe', 'rollback', 'unlock'] as const;
export type DeploymentStepName = typeof STEP_NAMES[number];
export const shellStepSchema = z.object({ name: z.enum(STEP_NAMES), command: z.string(), startedAt: z.number(), finishedAt: z.number().optional(),
  state: z.enum(['running', 'passed', 'failed', 'cancelled', 'unknown', 'not-run']), executed: z.boolean(), jobId: z.string().optional(),
  exitCode: z.number().int().optional(), output: z.string(), detail: z.string().optional(), source: z.enum(['native', 'remote-reconciliation']).default('native') });
export type DeploymentStep = z.infer<typeof shellStepSchema>;
export const RELEASE_PHASES = ['preparing', 'ready', 'publishing', 'rolling-back', 'reconciling', 'completed', 'failed', 'cancelled', 'unconfirmed'] as const;
export type ReleasePhase = typeof RELEASE_PHASES[number];
export const remoteMetadataSchema = z.object({ protocol: z.literal(1), releaseId: z.string().regex(/^rel-[0-9a-f-]{36}$/),
  previewHash: z.string().regex(/^[a-f0-9]{64}$/), sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  artifactsSha256: z.string().regex(/^[a-f0-9]{64}$/), targetId: z.string(), targetRevision: z.number().int().positive(), files: z.number().int().positive() }).strict();
export type RemoteReleaseMetadata = z.infer<typeof remoteMetadataSchema>;
export const onlineSchema = z.object({ key: z.string(), targetId: z.string(), at: z.number(), current: remoteMetadataSchema.nullable(),
  targetRevision: z.number().int().positive(), health: z.enum(['passed', 'failed', 'unknown']), healthReleaseId: z.string().optional(), healthCheckedAt: z.number().optional() });
export type DeploymentOnline = z.infer<typeof onlineSchema>;
export const reconciliationSchema = z.object({ at: z.number(), active: remoteMetadataSchema.nullable(), release: remoteMetadataSchema.nullable(),
  lock: z.string().nullable(), done: z.array(z.enum(STEP_NAMES)), failed: z.array(z.object({ name: z.enum(STEP_NAMES), exitCode: z.number().int() })),
  running: z.array(z.object({ name: z.enum(STEP_NAMES), liveness: z.enum(['live', 'stale', 'unknown']) })),
  health: z.enum(['passed', 'failed', 'unknown']).optional(), healthCheckedAt: z.number().optional(),
  hash: z.string().regex(/^[a-f0-9]{64}$/) });
export type ReleaseReconciliation = z.infer<typeof reconciliationSchema>;
export const releaseSchema = z.object({ id: z.string().regex(/^rel-[0-9a-f-]{36}$/), revision: z.number().int().positive(), kind: z.enum(['release', 'rollback']),
  ownerSession: text(200), cwd: text(4000), workspace: text(4000), sourceTaskId: z.string(), sourceRevision: revisionSchema,
  target: targetSchema, brief: z.object({ id: z.string(), revision: z.number().int().positive(), objective: z.string() }).optional(),
  nativeGoal: z.object({ id: z.string(), revision: z.number().int().positive(), objective: z.string() }).optional(),
  phase: z.enum(RELEASE_PHASES), createdAt: z.number(), updatedAt: z.number(), jobId: z.string().optional(), jobRequestId: z.string().uuid().optional(),
  artifacts: z.array(artifactSchema), artifactsSha256: z.string().optional(), previewHash: z.string().optional(),
  expectedCurrent: remoteMetadataSchema.nullable().optional(), rollbackTarget: remoteMetadataSchema.optional(),
  previousReleaseId: z.string().optional(), rollbackFrom: z.string().optional(), steps: z.array(shellStepSchema),
  migrationRecoveryAcknowledgedAt: z.number().optional(),
  remoteStarted: z.boolean(), message: z.string(), reconciliation: reconciliationSchema.optional(),
  lastOperation: z.string().optional(), origin: z.enum(['channel', 'desktop', 'unknown']).default('unknown') });
export type DeploymentRelease = z.infer<typeof releaseSchema>;
export const DEPLOY_ACTIONS = ['prepare', 'publish', 'rollback', 'reconcile', 'cancel', 'resume', 'abandon'] as const;
export type DeploymentAction = typeof DEPLOY_ACTIONS[number];
export const operationResultSchema = z.object({ requestId: z.string().uuid(), sourceTaskId: z.string(), ownerSession: z.string(), action: z.enum(DEPLOY_ACTIONS), ok: z.boolean(), releaseId: z.string().optional(), jobId: z.string().optional(),
  message: z.string(), unconfirmed: z.boolean().optional() });
export type DeploymentActionResult = z.infer<typeof operationResultSchema>;
export const operationSchema = z.object({ requestId: z.string().uuid(), digest: z.string(), ownerSession: z.string(), sourceTaskId: z.string(),
  action: z.enum(DEPLOY_ACTIONS), at: z.number(), result: operationResultSchema.optional() });
export type DeploymentOperation = z.infer<typeof operationSchema>;
export const deployActionSchema = z.object({ action: z.enum(DEPLOY_ACTIONS), requestId: z.string().uuid(), sourceTaskId: z.string(), ownerSession: text(200),
  cwd: text(4000), workspace: text(4000), sourceSha256: z.string().regex(/^[a-f0-9]{64}$/), targetId: z.string(), targetRevision: z.number().int().positive(),
  releaseId: z.string().optional(), releaseRevision: z.number().int().positive().optional(), previewHash: z.string().optional(),
  jobId: z.string().optional(), jobRequestId: z.string().uuid().optional(),
  reconciliationHash: z.string().optional(), migrationRecovered: z.boolean().optional() }).strict();
export type DeploymentActionInput = z.infer<typeof deployActionSchema>;
export interface DeploymentView { task: { id: string; ownerSession: string; cwd: string; workspace: string; sourceSha256?: string; canPrepare: boolean; reason?: string };
  targets: DeploymentTarget[]; releases: DeploymentRelease[]; online: DeploymentOnline[]; operations: DeploymentOperation[] }
export const RELEASE_LABEL: Record<ReleasePhase, string> = { preparing: '准备发布', ready: '预览已准备，尚未发布', publishing: '发布中',
  'rolling-back': '回退中', reconciling: '核对线上状态', completed: '已完成', failed: '失败', cancelled: '已取消', unconfirmed: '结果未确认' };
