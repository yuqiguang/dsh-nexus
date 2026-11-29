import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { JobId } from '@deepseek-ai/dsh-jobs';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools';
import { executeNativeTool } from '../dsh/tools.js';

export interface NativeShellResult { executed: boolean; state: 'passed' | 'failed' | 'cancelled' | 'unknown';
  stdout: string; stderr: string; output: string; exitCode?: number; jobId?: string; detail?: string }
export class NativeShellError extends Error {
  constructor(readonly result: NativeShellResult, readonly uncertain = false) { super(result.detail ?? '原生命令未通过。'); }
}
export const COMMAND_LIMIT = 96 * 1024;
export function checkCommandSize(command: string) {
  if (Buffer.byteLength(command, 'utf8') > COMMAND_LIMIT) throw new Error('单阶段命令超过 96 KiB 上限，请缩小产物清单或使用项目中的部署脚本。');
}
const tail = (text: string) => text.length > 16_000 ? '[较早输出省略]\n' + text.slice(-16_000) : text;
const nativeCalls = new AsyncLocalStorage<string>();

/** Public batch execution explicitly supports a real Agent outside a turn. No idle wait or reused token. */
export async function runNativeShell(ctx: Context, agent: Agent, command: string, cwd: string, description: string, signal: AbortSignal,
  stageMs: number, observe: { output?(text: string): void; job?(id: string): Promise<void>;
    call?(callId: ToolCallId, run: () => Promise<ToolExecutionResult>): Promise<ToolExecutionResult> } = {}): Promise<NativeShellResult> {
  checkCommandSize(command);
  signal.throwIfAborted();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(stageMs)]);
  const owner = agent.id, callId = ToolCallId(`nexus-deploy-${randomUUID()}`);
  const children = new Set<JobId>();
  const unsubscribe = ctx.jobs.events.subscribe({ owners: 'scope' }, event => {
    if (event.type === 'registered' && event.job.owner === owner && nativeCalls.getStore() === String(callId)) children.add(event.job.id);
  });
  const kill = () => { for (const id of children) try { ctx.jobs.kill(id, owner, '部署阶段取消或超时'); } catch {} };
  deadline.addEventListener('abort', kill, { once: true });
  let started = false;
  try {
    const execute = () => executeNativeTool(ctx, process.platform === 'win32' ? 'pwsh' : 'bash', {
      command, description, workdir: cwd, timeoutMs: Math.min(stageMs, 20_000),
    }, { agent, signal: deadline }, callId);
    const outcome = await nativeCalls.run(String(callId), () => observe.call ? observe.call(callId, execute) : execute());
    const value = outcome.value as { kind?: string; exitCode?: number | null; signal?: unknown; timedOut?: boolean; aborted?: boolean; stopped?: string;
      sandbox?: { denied?: boolean; runnerFailed?: boolean }; stdout?: { text?: string }; stderr?: { text?: string }; jobId?: string } | undefined;
    if (value?.kind === 'foreground') {
      const stdout = value.stdout?.text ?? '', stderr = value.stderr?.text ?? '';
      const output = tail(stdout + (stderr ? '\n[stderr]\n' + stderr : ''));
      const executed = !value.sandbox?.runnerFailed;
      const cancelled = value.aborted || value.timedOut || value.signal || value.stopped;
      const ok = !outcome.isError && executed && value.exitCode === 0 && !cancelled && !value.sandbox?.denied;
      const result: NativeShellResult = { executed, state: ok ? 'passed' : cancelled ? 'cancelled' : 'failed', stdout, stderr, output,
        ...(typeof value.exitCode === 'number' ? { exitCode: value.exitCode } : {}),
        ...(!ok ? { detail: value.sandbox?.runnerFailed ? '原生沙箱执行器未启动命令。' : value.sandbox?.denied ? '原生沙箱拒绝了命令操作。'
          : cancelled ? '命令已取消、超时或收到停止信号。' : `原生命令退出状态：${value.exitCode ?? '未确认'}。` } : {}) };
      observe.output?.(output);
      if (!ok) throw new NativeShellError(result, typeof value.exitCode !== 'number' || !!cancelled);
      return result;
    }
    if ((value?.kind === 'background' || value?.kind === 'promoted') && typeof value.jobId === 'string' && !outcome.isError) {
      const id = value.jobId as JobId;
      children.add(id); started = true;
      await observe.job?.(id);
      let stdout = '', stderr = '', offset = 0;
      for (;;) {
        const view = await ctx.jobs.wait(id, 1000, owner, deadline);
        const read = ctx.jobs.readAt(id, offset, owner); offset = read.next;
        for (const chunk of read.chunks) { if (chunk.channel === 'stderr') stderr += chunk.text; else stdout += chunk.text; observe.output?.(chunk.text); }
        if (view.status === 'running' || view.status === 'stopping') continue;
        const match = /^exit code: (-?\d+)(?:;|$)/.exec(view.detail ?? '');
        const exitCode = match ? Number(match[1]) : undefined;
        const denied = /\[sandbox:/.test(view.detail ?? '');
        const ok = view.status === 'completed' && exitCode === 0 && !denied;
        const result: NativeShellResult = { executed: !/runner itself failed/.test(view.detail ?? ''), state: ok ? 'passed' : view.status === 'killed' ? 'cancelled' : exitCode === undefined ? 'unknown' : 'failed',
          stdout: tail(stdout), stderr: tail(stderr), output: tail(stdout + (stderr ? '\n[stderr]\n' + stderr : '')), jobId: id,
          ...(exitCode !== undefined ? { exitCode } : {}), ...(!ok ? { detail: view.detail || '后台命令没有报告退出状态。' } : {}) };
        if (!ok) throw new NativeShellError(result, exitCode === undefined || view.status === 'killed');
        return result;
      }
    }
    const detail = outcome.content.map(block => block.type === 'text' ? block.text : '').join('\n').slice(0, 2000);
    throw new NativeShellError({ executed: false, state: 'unknown', stdout: '', stderr: '', output: detail,
      detail: detail || '原生工具没有返回可核对的退出状态，不能确认执行通过。' }, true);
  } catch (error) {
    if (error instanceof NativeShellError) throw error;
    throw new NativeShellError({ executed: started || children.size > 0, state: deadline.aborted ? 'cancelled' : 'unknown', stdout: '', stderr: '', output: '',
      detail: deadline.aborted ? '部署阶段已取消或超过运行时限。' : (error as Error).message }, true);
  } finally {
    if (deadline.aborted) {
      kill();
      // Wait on our exact children, without taking job_output's cursor or stopping other work.
      for (const id of children) {
        for (let count = 0; count < 30; count++) {
          const view = await ctx.jobs.wait(id, 1000, owner).catch(() => undefined);
          if (!view || !['running', 'stopping'].includes(view.status)) break;
        }
      }
    }
    deadline.removeEventListener('abort', kill); unsubscribe();
  }
}
