import type { Context } from '@deepseek-ai/cordis';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { sameChat } from '../channels/protocol.js';
import { acceptanceCheck } from './acceptance-checks.js';
import { currentArtifactEvidence } from './artifacts.js';
import { changeSummary } from './change-summary.js';
import { expectedArtifacts } from './artifacts.js';
import { isActive, type TaskRecord } from './types.js';
import { revisionEvidence, sameRevision } from './revision.js';
import { snapshotWorkTree } from './verify.js';
import { safeFailureDetail } from './retry.js';
import { coderDirectory } from './workspace.js';
import type { CoderStore } from './store.js';
import type { CoderTasksService } from './service.js';

const findingSchema = z.object({ id: z.string().regex(/^[a-f0-9]{16}$/).optional(), severity: z.enum(['error', 'warning']), text: z.string().min(1).max(2000),
  path: z.string().optional(), resolved: z.boolean() });
const reviewSchema = z.object({ at: z.number(), revision: z.string().regex(/^[a-f0-9]{64}$/), summary: z.string().min(1).max(4000),
  files: z.array(z.string()).max(1000), findings: z.array(findingSchema).max(50) });
const evidenceSchema = z.object({ at: z.number(), revision: z.string().regex(/^[a-f0-9]{64}$/),
  kind: z.enum(['screenshot', 'trace', 'report', 'reproduction']), criterion: z.string().optional(),
  path: z.string().optional(), sha256: z.string().optional(), command: z.string().optional(), note: z.string().min(1).max(4000) });
export const qualitySchema = z.object({ reviews: z.array(reviewSchema).max(20), evidence: z.array(evidenceSchema).max(100) });
export type TaskQuality = z.infer<typeof qualitySchema>;
export interface QualityView { state: 'passed' | 'issues' | 'required' | 'stale' | 'optional'; message: string;
  review?: TaskQuality['reviews'][number]; evidence: (TaskQuality['evidence'][number] & { current: boolean })[] }

/** A review is a recorded assessment, never a test result or a user approval. */
export function taskQuality(task: TaskRecord): QualityView {
  const review = task.quality?.reviews.at(-1), revision = task.result?.revision?.sha256;
  const current = review?.revision === revision && !!revision;
  const open = review?.findings.filter(item => item.severity === 'error' && !item.resolved) ?? [];
  const state: QualityView['state'] = open.length ? 'issues' : review && !current ? 'stale' : current ? 'passed' : task.qualityReviewRequired ? 'required' : 'optional';
  return { state, message: open.length ? `最终改动复核有 ${open.length} 项未解决问题。` : state === 'stale' ? '成果已变化，已有复核属于旧版本；需要按当前版本复核。'
    : state === 'passed' ? '已记录当前成果的最终改动复核；行为是否通过仍以实际检查为准。' : state === 'required' ? '本任务明确要求最终改动复核，当前尚无完整记录。' : '未要求额外复核；按任务风险及用户要求按需进行。',
    ...(review ? { review } : {}), evidence: (task.quality?.evidence ?? []).map(item => ({ ...item,
      current: item.revision === revision && !!revision && (!item.path || task.result?.artifactChecks?.some(check => check.path === item.path && check.ok && check.sha256 === item.sha256) === true) })) };
}

export function qualityPassed(task: TaskRecord): boolean {
  const view = taskQuality(task);
  return view.state !== 'issues' && (!task.qualityReviewRequired || view.state === 'passed');
}

/** Continuations are one delivery chain; a verification-only run must not erase earlier project changes. */
export function qualityFiles(task: TaskRecord, records: TaskRecord[]): { allowed: string[]; required: string[] } {
  const allowed = new Set<string>(), required = new Set<string>(), visited = new Set<string>();
  let current: TaskRecord | undefined = task;
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    for (const path of current.result?.changedFiles ?? []) allowed.add(path);
    for (const path of changeSummary(current.result?.changedFiles ?? [], expectedArtifacts(current)).project) required.add(path);
    const previous: TaskRecord | undefined = records.find(item => item.id === (current!.resumedFrom ?? current!.replaces));
    current = previous && previous.cwd === task.cwd && sameChat(previous.ownerSession, task.ownerSession)
      && previous.brief?.id === task.brief?.id && previous.brief?.revision === task.brief?.revision ? previous : undefined;
  }
  return { allowed: [...allowed], required: [...required] };
}

export function qualityText(task: TaskRecord): string {
  const view = taskQuality(task);
  return [`交付质量 ${task.id}：${view.message}`, ...(view.review ? [`复核摘要：${view.review.summary}`, `复核成果：${view.review.revision}`,
    ...view.review.findings.map(item => `- ${item.id ? `[${item.id}] ` : ''}${item.resolved ? '已解决' : item.severity === 'error' ? '待解决' : '建议'}${item.path ? ` ${item.path}` : ''}：${item.text}`)] : []),
    ...view.evidence.map(item => `- ${item.kind}${item.criterion ? ` · ${item.criterion}` : ''}：${item.current ? '检查时版本' : '旧版本或文件已变化'}；${item.path ?? item.command}；${item.note}`),
    '截图、轨迹和复现记录只补充证据，不替代约定检查；没有要求时不新增人工验收。'].join('\n');
}

const recordInput = z.object({ action: z.enum(['review', 'evidence']), task_id: z.string(), revision: z.string().regex(/^[a-f0-9]{64}$/),
  summary: z.string().trim().min(1).max(4000).optional(), files: z.array(z.string().min(1).max(1000)).max(1000).optional(),
  findings: z.array(findingSchema).max(50).optional(), kind: evidenceSchema.shape.kind.optional(), criterion: z.string().optional(),
  path: z.string().optional(), command: z.string().optional(), note: z.string().trim().min(1).max(4000).optional() });

export function installCoderQuality(ctx: Context, store: CoderStore, service: CoderTasksService): void {
  ctx.effect(() => ctx.tools.register(defineTool({ name: 'coder_quality',
    description: '按需记录最终改动复核和行为证据。先读 get 获取成果摘要，再在官方差异/文件及实际检查中完成复核后登记 review；不能把登记当成执行了自动审查。review 的 files 须覆盖任务所有项目改动，findings 记录问题及复核结果。evidence 关联已独立核验的截图、报告、轨迹文件或已执行的复现命令与验收项。登记前核对成果和文件未变化，不能用文字把失败或未执行检查改为通过。只有明确要求时才设任务 quality_review_required，不增加用户确认。',
    parameters: { action: { type: 'string', enum: ['get', 'review', 'evidence'], required: true }, task_id: { type: 'string', required: true },
      revision: { type: 'string', description: 'review/evidence 必填 get 返回的完整成果摘要。' },
      summary: { type: 'string', description: '复核需求覆盖、边界与回归风险的实际结论。' },
      files: { type: 'array', items: { type: 'string' }, description: '实际复核的项目文件，相对任务 cwd 或绝对路径。' },
      findings: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
        id: { type: 'string', description: '处理已有发现时沿用 get 返回的编号；未解决发现不能通过省略或降级消除。' },
        severity: { type: 'string', enum: ['error', 'warning'], required: true }, text: { type: 'string', required: true },
        path: { type: 'string' }, resolved: { type: 'boolean', required: true } } } },
      kind: { type: 'string', enum: ['screenshot', 'trace', 'report', 'reproduction'] }, criterion: { type: 'string', description: '关联验收项 ID；文件或命令必须属于该项的检查。' },
      path: { type: 'string', description: '已在 outputs/acceptance_checks 声明并独立核验的证据文件。' },
      command: { type: 'string', description: '已登记且实际执行通过的检查命令；无文件的复现记录必填。' },
      note: { type: 'string', description: '实际观察、复现步骤与适用范围，最多 4000 字。' } },
    output: { schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } }, render: (_args, value) => [{ type: 'text', text: value.text }] },
    async execute(args, exec) {
      if (!exec.agent) throw new Error('质量记录需要所属会话。');
      const task = store.get(args.task_id);
      if (!task || !sameChat(task.ownerSession, exec.agent.id)) throw new Error('任务不属于当前会话。');
      if (args.action === 'get') return { text: qualityText(task) + (task.result?.revision ? `\n当前记录的成果摘要：${task.result.revision.sha256}` : '\n尚无成果版本，请先沿原任务完成独立验证。')
        + '\n本恢复链需复核的项目文件：\n' + qualityFiles(task, store.list()).required.map(path => `- ${path}`).join('\n') };
      await coderDirectory(await service.scope(exec.agent.session), task.cwd);
      const input = recordInput.parse(args);
      if (isActive(task) || task.result?.execution !== 'completed' || !task.result.revision || input.revision !== task.result.revision.sha256) throw new Error('任务未完成或成果版本不匹配，请读取最新结果。');
      if (store.list().some(item => item.resumedFrom === task.id || item.replaces === task.id)) throw new Error('此任务已有后续执行，请复核最新任务。');
      const target = task.result.revision;
      await service.withProject(exec.agent, task.cwd, exec.signal, async () => {
        if (!sameRevision(target, revisionEvidence(await snapshotWorkTree(task.cwd, exec.signal), task.cwd))) throw new Error('独立检查后成果已变化，请沿最新任务复验后再登记。');
        const [checked] = await currentArtifactEvidence([task], exec.signal);
        if (checked?.result?.artifactChecks?.some(check => !check.ok)) throw new Error('声明文件未通过或已变化，请沿原任务复验。');
        let review: TaskQuality['reviews'][number] | undefined, evidence: TaskQuality['evidence'][number] | undefined;
        if (input.action === 'review') {
          if (!input.summary || !input.files || !input.findings) throw new Error('复核需要 summary、files 和 findings（无问题时为空数组）。');
          const files = [...new Set(input.files.map(path => resolve(task.cwd, path)))];
          const scope = qualityFiles(task, store.list());
          if (files.some(path => !scope.allowed.includes(path)) || scope.required.some(path => !files.includes(path))) throw new Error('复核文件必须覆盖全部项目改动，并来自本任务恢复链的改动记录。');
          const findings = input.findings.map(item => ({ ...item, text: safeFailureDetail(item.text), ...(item.path ? { path: resolve(task.cwd, item.path) } : {}) }));
          if (findings.some(item => item.path && !files.includes(item.path))) throw new Error('问题文件不在已复核范围内。');
          const prior = task.quality?.reviews.at(-1)?.findings ?? [];
          for (const finding of findings) {
            finding.id ??= createHash('sha256').update(JSON.stringify([finding.text, finding.path ?? ''])).digest('hex').slice(0, 16);
            const previous = prior.find(item => item.id === finding.id);
            if (previous?.severity === 'error' && !previous.resolved && !finding.resolved) finding.severity = 'error';
          }
          if (new Set(findings.map(item => item.id)).size !== findings.length) throw new Error('发现编号重复，请合并对应记录。');
          for (const finding of prior.filter(item => item.severity === 'error' && !item.resolved)) {
            if (!findings.some(item => item.id === finding.id)) findings.push(finding);
          }
          if (findings.length > 50) throw new Error('未解决发现及新记录超过上限，请先处理已有问题。');
          review = { at: Date.now(), revision: target.sha256, summary: safeFailureDetail(input.summary), files, findings };
        } else {
          if (!input.kind || !input.note || !input.path && !input.command) throw new Error('证据需要 kind、note 及已核验文件或已执行命令。');
          const path = input.path ? resolve(task.cwd, input.path) : undefined;
          const artifact = path ? task.result!.artifactChecks?.find(check => check.path === path && check.ok && check.sha256) : undefined;
          if (path && !artifact) throw new Error('证据文件尚未独立核验，请先声明并沿原任务复验。');
          if (input.command && !task.result!.verifyChecks?.some(check => check.command === input.command && check.ok && check.executed)) throw new Error('证据命令没有实际执行通过的检查记录。');
          if (input.kind !== 'reproduction' && !path) throw new Error('截图、报告及轨迹需要已核验的文件。');
          if (input.criterion) {
            const contract = acceptanceCheck(task, input.criterion);
            if (!contract || path && !contract.files.some(file => resolve(task.cwd, file) === path) || input.command && !contract.commands.includes(input.command)) throw new Error('证据不属于该验收项已登记的检查范围。');
          }
          evidence = { at: Date.now(), revision: target.sha256, kind: input.kind, note: safeFailureDetail(input.note),
            ...(input.criterion ? { criterion: input.criterion } : {}), ...(path ? { path, sha256: artifact!.sha256 } : {}), ...(input.command ? { command: input.command } : {}) };
        }
        exec.signal.throwIfAborted();
        if (!sameRevision(target, revisionEvidence(await snapshotWorkTree(task.cwd, exec.signal), task.cwd))) throw new Error('登记期间成果已变化，请重新核对。');
        await store.recordQuality(task.id, current => {
          if (isActive(current) || current.result?.revision?.sha256 !== target.sha256 || store.list().some(item => item.resumedFrom === task.id || item.replaces === task.id)) throw new Error('登记期间任务已变化，请重新核对。');
          const quality = current.quality ?? { reviews: [], evidence: [] };
          return { reviews: review ? [...quality.reviews, review].slice(-20) : quality.reviews,
            evidence: evidence ? [...quality.evidence.filter(item => !(item.revision === evidence!.revision && item.kind === evidence!.kind && item.criterion === evidence!.criterion && item.path === evidence!.path && item.command === evidence!.command)), evidence].slice(-100) : quality.evidence };
        });
      });
      return { text: qualityText(store.get(task.id)!) };
    },
  })));
}
