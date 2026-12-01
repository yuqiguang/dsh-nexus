import type { Context } from '@deepseek-ai/cordis';
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { executeNativeTool } from '../dsh/tools.js';
import { sameChat } from '../channels/protocol.js';
import { canonical } from './permissions.js';
import { inspectArtifact } from './artifacts.js';
import { diagnosticsText, taskDiagnostics } from './run-evidence.js';
import { isActive, type CoderKind, type TaskRecord } from './types.js';
import type { CoderStore } from './store.js';
import type { CoderTasksService } from './service.js';

export const diagnosticFixtureSchema = z.object({ version: z.literal(1), runId: z.string(),
  files: z.array(z.object({ path: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/) })).max(4) });
export type DiagnosticFixture = z.infer<typeof diagnosticFixtureSchema>;

/** A sample's own assertions may not be changed by the coder to make the sample pass. */
export async function diagnosticIntegrity(task: TaskRecord, signal: AbortSignal): Promise<void> {
  if (!task.diagnostic) return;
  for (const file of task.diagnostic.files) {
    const current = await inspectArtifact(join(task.cwd, file.path), task.cwd, signal);
    if (!current.ok || current.sha256 !== file.sha256) throw new Error(`诊断输入或检查脚本已变化：${file.path}；请重新运行诊断，不能据此标为通过。`);
  }
}

export class CoderDiagnostics {
  private readonly pending = new Map<string, DiagnosticFixture>();
  constructor(private readonly ctx: Context, private readonly store: CoderStore, private readonly service: CoderTasksService) {}
  fixture(callId: string): DiagnosticFixture | undefined { return this.pending.get(callId); }

  install(): void {
    this.ctx.effect(() => this.ctx.tools.register(defineTool({
      name: 'coder_diagnose',
      description: '查看当前会话编码任务的真实运行诊断。用户主动要求测试工具时用 start，在当前工作区新建小型样例目录并通过现有 coder_task 执行文件与命令操作，沿用当前权限和审批，产生实际模型用量；不测试真实渠道、服务器或全部业务。样例完成后用 resume 测试同一编码会话续接。取消使用原任务的 job_kill 或任务页。配置准备、会话创建、模型运行、实际操作和独立验证分别报告。',
      parameters: { action: { type: 'string', enum: ['report', 'start', 'resume'], required: true },
        task_id: { type: 'string', description: 'report 可省略，查看当前会话最近任务；resume 必填诊断样例的最新任务。' },
        coder: { type: 'string', enum: ['codex', 'claude', 'gemini', 'antigravity'], description: 'start 的工具，省略沿用设置。' } },
      output: { schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true }, task_id: { type: 'string' } } },
        render: (_args, value) => [{ type: 'text', text: value.text }] },
      execute: (args, exec) => this.execute(args, exec),
    })));
  }

  async execute(args: { action: string; task_id?: string; coder?: CoderKind }, exec: ToolRunContext): Promise<{ text: string; task_id?: string }> {
    if (!exec.agent) throw new Error('诊断需要当前项目会话。');
    const task = args.task_id ? this.store.get(args.task_id) : this.store.list().find(item => item.ownerSession === exec.agent!.id && !item.verificationOnly);
    if (args.task_id && (!task || !sameChat(task.ownerSession, exec.agent.id))) throw new Error('诊断任务不属于当前会话。');
    if (args.action === 'report') return { text: task ? diagnosticsText(taskDiagnostics(task)) : '当前会话没有实际运行记录；配置已准备不能证明工具运行通过。用户需要实际测试时用 start。' };
    if (!['start', 'resume'].includes(args.action)) throw new Error('无效诊断操作。');
    const scope = await this.service.scope(exec.agent.session);
    const callId = ToolCallId(`${exec.callId}:diagnostic:${randomBytes(4).toString('hex')}`);
    let input: Record<string, unknown>;
    if (args.action === 'resume') {
      if (!task?.diagnostic || isActive(task) || !task.coderSessionId) throw new Error('请先等待诊断样例结束，并确认原生会话标识已保存。');
      input = { resume_task_id: task.id, continuation: '再次读取 input.json，重新通过文件工具写入 result.json，并重新执行 node exercise.cjs。保留原诊断输入和检查脚本，完成相同检查，用于验证同一会话续接。' };
    } else {
      const runId = randomBytes(8).toString('hex');
      const cwd = join(scope.workspace, `nexus-diagnostic-${runId}`);
      const files: Record<string, string> = {
        'input.json': JSON.stringify({ nonce: randomBytes(16).toString('hex'), values: [7, 13, 29] }) + '\n',
        'exercise.cjs': "const fs = require('node:fs'); const input = JSON.parse(fs.readFileSync('input.json', 'utf8')); fs.writeFileSync('command.json', JSON.stringify({nonce: input.nonce, product: input.values.reduce((a,b) => a*b, 1)})); console.log('diagnostic command completed');\n",
        'verify.cjs': "const fs = require('node:fs'), assert = require('node:assert/strict'); const input = JSON.parse(fs.readFileSync('input.json','utf8')); const result = JSON.parse(fs.readFileSync('result.json','utf8')), command = JSON.parse(fs.readFileSync('command.json','utf8')); assert.deepEqual(result, {nonce: input.nonce, sum: input.values.reduce((a,b)=>a+b,0)}); assert.deepEqual(command, {nonce: input.nonce, product: input.values.reduce((a,b)=>a*b,1)}); console.log('diagnostic outputs verified');\n",
      };
      await this.service.withProject(exec.agent, scope.workspace, exec.signal, async () => {
        if (await canonical(cwd) !== cwd) throw new Error('诊断目录经过链接，请检查项目目录。');
        await mkdir(cwd); // Unique directory; never reuse or remove a user's files.
        for (const [path, content] of Object.entries(files)) await writeFile(join(cwd, path), content, { flag: 'wx' });
      });
      this.pending.set(callId, { version: 1, runId, files: Object.entries(files).map(([path, content]) => ({ path, sha256: createHash('sha256').update(content).digest('hex') })) });
      input = { ...(args.coder ? { coder: args.coder } : {}), cwd,
        description: '运行 Nexus 编码工具诊断样例。读取 input.json，通过文件写入工具创建 result.json，内容严格为 {"nonce":输入的nonce,"sum":values数组之和}。通过命令工具实际执行 node exercise.cjs，生成 command.json。不得改动 input.json、exercise.cjs、verify.cjs，不修改目录外项目文件，不安装依赖。完成后报告结果，宿主会独立运行检查。',
        verify: 'node verify.cjs', outputs: ['result.json', 'command.json'] };
    }
    try {
      const result = await executeNativeTool(this.ctx, 'coder_task', input, exec, callId);
      for (const context of result.additionalContexts ?? []) exec.deferContext(context);
      const value = result.value as { task_id?: unknown } | undefined;
      const id = typeof value?.task_id === 'string' ? value.task_id : undefined;
      if (result.isError || !id) return { text: '诊断未成功受理，请查看原工具返回的配置、目录或权限错误。' + '\n' + result.content.filter(part => part.type === 'text').map(part => part.text).join('\n').slice(0, 2000) };
      return { task_id: id, text: `诊断任务 ${id} 已受理。使用 coder_diagnose report 或任务页查看实际结果；完成后可主动 resume 检查原会话续接。样例目录：${this.store.get(id)?.cwd ?? input.cwd}。样例文件保留供核对。` };
    } finally { this.pending.delete(callId); }
  }
}
