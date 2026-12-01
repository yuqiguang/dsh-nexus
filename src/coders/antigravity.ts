import { runAcpTask, type AcpRunDeps } from './acp.js';
import { spawnAcpProcess } from './gemini-process.js';
import { antigravityAcpArgs, ANTIGRAVITY_STRICT_PROBLEM, prepareAntigravityLaunch, type AntigravityLaunch } from './antigravity-config.js';
import { recordAntigravityUpdate } from './antigravity-transcript.js';
import type { TaskRecord } from './types.js';
import type { CoderRun } from './retry.js';

export type AntigravityRunDeps = AcpRunDeps<AntigravityLaunch>;

export function runAntigravityTask(task: TaskRecord, deps: AntigravityRunDeps): CoderRun {
  return runAcpTask(task, deps, {
    name: 'Antigravity', tool: 'antigravity.message', strictProblem: ANTIGRAVITY_STRICT_PROBLEM,
    prepare: prepareAntigravityLaunch,
    spawn: (cwd, launch) => spawnAcpProcess(cwd, { ...launch, args: antigravityAcpArgs(launch) }),
    // Scoped mcp(...) rules authorize the private bridges. Unknown native permission requests fail closed.
    permission: () => false,
    errorStatus: error => error.code === -32000 && /authentication required/i.test(error.message ?? '') ? 401 : undefined,
    initialize: async (send, initialized, launch) => {
      if (!launch.env.GEMINI_API_KEY) return;
      if (!initialized.authMethods?.some((method: any) => method.id === 'gemini-api-key')) throw new Error('此 Antigravity 版本未提供 Gemini API key 认证。');
      await send('authenticate', { methodId: 'gemini-api-key' }, 60_000);
    },
    configure: async (send, loaded, sessionId, launch) => {
      if (!launch.model) return;
      const option = loaded.configOptions?.find((item: any) => item.category === 'model' || item.id === 'model');
      const choices = Array.isArray(option?.options) ? option.options.flatMap((item: any) => item.options ?? [item]) : [];
      if (option && choices.some((item: any) => item.value === launch.model)) {
        await send('session/set_config_option', { sessionId, configId: option.id, value: launch.model }, 60_000);
      } else if (!option && loaded.models?.availableModels?.some((model: any) => model.modelId === launch.model)) {
        await send('session/set_model', { sessionId, modelId: launch.model }, 60_000);
      } else throw new Error('Antigravity 未提供所选模型；请检查模型名称，或留空使用默认模型。');
    },
    record: (launch, cwd, sessionId, update) => recordAntigravityUpdate(launch.home, cwd, sessionId, update, launch.env),
  });
}
