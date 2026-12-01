import { runAcpTask, type AcpRunDeps } from './acp.js';
import { GEMINI_MCP_NAMES, GEMINI_STRICT_PROBLEM, prepareGeminiLaunch, type GeminiLaunch } from './gemini-config.js';
import { spawnGeminiAcp } from './gemini-process.js';
import type { TaskRecord } from './types.js';
import type { CoderRun } from './retry.js';

export type GeminiRunDeps = AcpRunDeps<GeminiLaunch>;

/** Preserve Gemini's existing launch, permission metadata and stored native sessions. */
export function runGeminiTask(task: TaskRecord, deps: GeminiRunDeps): CoderRun {
  return runAcpTask(task, deps, {
    name: 'Gemini', tool: 'gemini.message', strictProblem: GEMINI_STRICT_PROBLEM,
    prepare: prepareGeminiLaunch, spawn: spawnGeminiAcp,
    permission: (params, sessionId) => params.sessionId === sessionId
      && GEMINI_MCP_NAMES.includes(params.toolCall?._meta?.['gemini-cli']?.mcp?.server_name),
  });
}
