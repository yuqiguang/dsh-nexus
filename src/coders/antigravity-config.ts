import { randomUUID, createHash } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { AcpLaunch } from './acp.js';

export const ANTIGRAVITY_STRICT_PROBLEM = 'Antigravity CLI 的 Nexus 工具桥尚未接入严格沙箱；请选择标准模式或已支持严格模式的编码工具。';
export interface AntigravityLaunch extends AcpLaunch {}

/** Native tools are denied in every execution mode; only the supervised private MCP tools may act. */
export function antigravityTaskSettings(key: boolean): Record<string, unknown> {
  return {
    agentMode: '', toolPermission: 'request-review', artifactReviewPolicy: 'always-proceed',
    enableTerminalSandbox: false, allowNonWorkspaceAccess: false,
    modelProvider: key ? 'gemini' : '',
    permissions: {
      deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)', 'read_url(*)', 'execute_url(*)'],
      allow: ['mcp(nexus_coder/*)', 'mcp(nexus_web/*)'],
    },
  };
}

export function antigravityWorkspace(home: string, cwd: string): string {
  return join(resolve(home), 'workspaces', createHash('sha256').update(resolve(cwd)).digest('hex'));
}

/** Home is private to this tool; project hooks, plugins, and personal CLI preferences are outside it. */
export async function prepareAntigravityLaunch(launch: AntigravityLaunch, taskCwd: string) {
  const workspace = antigravityWorkspace(launch.home, taskCwd), config = join(launch.home, '.gemini', 'antigravity-cli');
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  await mkdir(config, { recursive: true, mode: 0o700 });
  const temporary = join(config, `.settings-${randomUUID()}.json`);
  try {
    await writeFile(temporary, JSON.stringify(antigravityTaskSettings(!!launch.env.GEMINI_API_KEY)), { mode: 0o600 });
    await rename(temporary, join(config, 'settings.json'));
  } finally { await rm(temporary, { force: true }); }
  const env: NodeJS.ProcessEnv = { ...launch.env, HOME: launch.home, USERPROFILE: launch.home };
  // Antigravity uses its own native home layout, rather than Gemini's alternate-home override.
  delete env.GEMINI_CLI_HOME;
  return { launch: { ...launch, env }, cwd: workspace, workspace, async close() {} };
}

export function antigravityAcpArgs(launch: AntigravityLaunch): string[] {
  return [...(launch.args ?? []), 'acp', '--process-per-session', '--disable-telemetry', '--include-default-customizations=false'];
}
