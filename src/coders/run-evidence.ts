import { z } from 'zod';
import { isActive, type TaskRecord } from './types.js';
import { safeFailureDetail, type ProviderFailureKind } from './retry.js';

export type SuccessfulOperation = 'command' | 'file-read' | 'file-write' | 'other';
export const runEvidenceSchema = z.object({ version: z.literal(1), platform: z.string(), arch: z.string(), node: z.string(),
  source: z.enum(['managed', 'system']).optional(), toolVersion: z.string().optional(),
  sessionObserved: z.boolean(), resumedSessionObserved: z.boolean(),
  operations: z.object({ command: z.number().int().nonnegative(), 'file-read': z.number().int().nonnegative(),
    'file-write': z.number().int().nonnegative(), other: z.number().int().nonnegative() }),
  providerFailure: z.enum(['network', 'rate-limit', 'overloaded', 'quota', 'authentication', 'permanent']).optional(),
});
export type RunEvidence = z.infer<typeof runEvidenceSchema>;
export interface DiagnosticStage { name: string; state: 'passed' | 'failed' | 'waiting' | 'unknown' | 'skipped'; detail: string }
export interface TaskDiagnostics { taskId: string; platform?: string; source?: string; toolVersion?: string;
  mode: string; stages: DiagnosticStage[]; next: string }

const remedies: Record<ProviderFailureKind, string> = {
  authentication: '检查本工具登录、凭据及账号权限后，沿原任务续接。',
  network: '检查模型端点、代理和网络；已有文件先核对，再沿原任务续接。',
  'rate-limit': '等待服务限流窗口结束后续接，避免重复派发。',
  overloaded: '检查模型服务状态，稍后沿原任务续接。',
  quota: '检查账号额度或预算后续接。', permanent: '核对模型、工具版本和请求长度，修正后续接；不要原样反复重试。',
};

/** Only adapter success events and host check receipts count; descriptions and summaries are never parsed as evidence. */
export function taskDiagnostics(task: TaskRecord): TaskDiagnostics {
  const run = task.runEvidence, result = task.result;
  const operations = run ? Object.values(run.operations).reduce((sum, count) => sum + count, 0) : 0;
  const skipped = task.verificationOnly === true;
  const denied = task.decisions.filter(item => item.outcome === 'deny');
  const failedCheck = result?.verifyChecks?.find(item => !item.ok || !item.executed);
  const providerFailure = run?.providerFailure;
  const settled = !isActive(task);
  const stages: DiagnosticStage[] = [
    { name: '启动与原生会话', state: skipped ? 'skipped' : run?.sessionObserved ? 'passed' : !task.startedAt ? settled ? 'failed' : 'waiting' : 'unknown',
      detail: skipped ? '本轮仅复验，没有启动编码工具。' : run?.sessionObserved ? '工具已返回原生会话标识；这本身不证明模型连接成功。' : !task.startedAt ? '尚未实际启动。' : '尚无已保存的原生会话证据。' },
    { name: '模型运行', state: skipped ? 'skipped' : providerFailure ? 'failed' : operations > 0 || result?.execution === 'completed' ? 'passed' : settled && result?.execution === 'failed' ? 'failed' : 'unknown',
      detail: skipped ? '仅复验不证明模型可用。' : providerFailure ? remedies[providerFailure] : operations > 0 || result?.execution === 'completed' ? '观察到工具成功操作或有效的完成回合。' : safeFailureDetail(result?.detail ?? '尚无模型成功运行证据。') },
    { name: '文件与命令', state: skipped ? 'skipped' : operations > 0 ? 'passed' : 'unknown',
      detail: run ? `成功命令 ${run.operations.command}，读取 ${run.operations['file-read']}，写入 ${run.operations['file-write']}，其他操作 ${run.operations.other}；只表示这些实际操作。` : '历史任务没有记录结构化操作证据。' },
    { name: '权限与用户交互', state: task.pending ? 'waiting' : denied.length ? 'failed' : task.decisions.some(item => item.layer === 'user' && ['allow', 'answer'].includes(item.outcome)) ? 'passed' : 'unknown',
      detail: task.pending ? `等待原请求回答：${task.pending.summary}` : denied.length ? `有 ${denied.length} 次拒绝；最近原因：${safeFailureDetail(denied.at(-1)?.reason ?? '请查看原决定')}` : '是否需要审批或提问取决于实际操作；未发生交互不算已验证。' },
    { name: '原会话续接', state: skipped ? 'skipped' : run?.resumedSessionObserved ? 'passed' : task.resumedFrom ? settled && result?.execution === 'failed' ? 'failed' : 'unknown' : 'skipped',
      detail: skipped ? '仅复验没有续接编码会话。' : run?.resumedSessionObserved ? '适配器已核对续接返回的原会话标识。' : task.resumedFrom ? '尚无原会话续接成功证据；检查工具版本、原目录和会话记录。' : '本任务未尝试续接。' },
    { name: '宿主独立验证', state: result?.verification === 'passed' && result.verifyOk === true ? 'passed' : result?.verification === 'failed' || failedCheck ? 'failed' : task.status === 'verifying' ? 'waiting' : 'unknown',
      detail: failedCheck ? `${failedCheck.executed ? '失败' : '未执行'}：${failedCheck.command}；${safeFailureDetail(failedCheck.output).slice(-800)}` : result?.verification === 'passed' && result.verifyOk ? '已登记的检查通过；不代表未声明的行为或其他环境。' : '检查未完成或没有独立检查记录。' },
  ];
  return { taskId: task.id, ...(run ? { platform: `${run.platform}/${run.arch} · Node ${run.node}`, source: run.source, toolVersion: run.toolVersion } : {}),
    mode: task.permissions?.securityMode ?? '历史记录未注明', stages,
    next: task.pending ? '在所属会话回答原问题。' : providerFailure ? remedies[providerFailure] : failedCheck ? '核对实际失败输出及验证环境；编码已完成时沿原任务仅复验。'
      : task.status === 'cancelled' || task.status === 'interrupted' ? '已停止；需要继续时使用最新任务的原会话续接入口。'
        : denied.length ? '查看拒绝的具体操作和理由，修正范围后继续；已拒绝的操作不能换入口绕过。'
          : isActive(task) ? '查看任务当前动作，等待实际执行结果。' : '按当前项目要求核对结果；如需连接或续接样例，可主动运行 coder_diagnose。' };
}

export function diagnosticsText(view: TaskDiagnostics): string {
  return [`实际运行诊断 ${view.taskId}（${view.mode}）`, ...(view.platform ? [view.platform] : []),
    ...view.stages.map(stage => `${stage.name}：${({ passed: '有通过证据', failed: '失败或受阻', waiting: '等待', unknown: '尚未证实', skipped: '未测试' })[stage.state]}；${stage.detail}`),
    `下一步：${view.next}`].join('\n');
}
