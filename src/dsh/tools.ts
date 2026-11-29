import type { Context } from '@deepseek-ai/cordis';
import type { ToolRunContext, ToolExecutionResult } from '@deepseek-ai/dsh-tools';
import { ToolCallId } from '@deepseek-ai/dsh-llm';

/** A root caller supplies its real Agent and signal; the host creates the execution token. */
export type NativeToolContext = Pick<ToolRunContext, 'agent' | 'signal'> & {
  callId?: ToolCallId; rootCallId?: ToolCallId; token?: unknown; toolSet?: unknown;
};

/** Execute one native tool through the single-call or batch API, preserving agent scope. */
export async function executeNativeTool(ctx: Context, name: string, args: Record<string, unknown>, exec: NativeToolContext, callId: ToolCallId): Promise<ToolExecutionResult> {
  const tools = ctx.tools as unknown as {
    setExecutor?: unknown;
    setRoot?: unknown;
    execute(input: unknown): Promise<ToolExecutionResult | { results: { callId: ToolCallId; result: ToolExecutionResult }[]; additionalContexts?: ToolExecutionResult['additionalContexts'] }>;
  };
  // 0.2.3 selects a root registry with setRoot; both public registry APIs run batches.
  if (typeof tools.setExecutor !== 'function' && typeof tools.setRoot !== 'function') {
    return await tools.execute({ name, arguments: args, agent: exec.agent, callId,
      rootCallId: exec.rootCallId, parent: exec.token, signal: exec.signal }) as ToolExecutionResult;
  }
  const batch = await tools.execute({ calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
    agent: exec.agent, signal: exec.signal, toolSet: (exec as unknown as { toolSet?: unknown }).toolSet });
  const outcome = 'results' in batch ? batch.results[0] : undefined;
  if (!('results' in batch) || batch.results.length !== 1 || !outcome || outcome.callId !== callId) throw new Error('native_tool_result_mismatch');
  return { ...outcome.result, additionalContexts: batch.additionalContexts ?? outcome.result.additionalContexts };
}
