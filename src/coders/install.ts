import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access, constants, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { CoderKind } from './types.js';
import type { CodexSettings } from './settings.js';
import { redact } from './normalize.js';
import { createOutputDecoder } from './decode.js';
import type { DownloadProgress } from './install-download.js';
import { MANAGED_PACKAGES, isManagedVersion, safeDownloadUrl } from './install-shared.js';
import { antigravityBinary, antigravityPlatform, installAntigravity } from './antigravity-install.js';
export { MANAGED_PACKAGES, safeDownloadUrl } from './install-shared.js';

/** Environment variable the generated Codex provider reads its key from. */
export const CODEX_KEY_ENV = 'NEXUS_CODEX_API_KEY';
export const CODEX_OFFICIAL_BASE_URL = 'https://api.openai.com/v1';

export interface ManagedLayout {
  /** `npm install` runs here; packages land in `node_modules`. */
  root: string;
  nodeModules: string;
  /** One marker per coder, written only after a complete install; its absence means "not installed" whatever `node_modules` holds. */
  markers: string;
  /** `CODEX_HOME` for managed Codex: its config.toml, auth, trust list, and sessions. */
  codexHome: string;
  /** `CLAUDE_CONFIG_DIR` for Claude Code run by Nexus, whichever SDK copy is used. */
  claudeHome: string;
  /** Dedicated GEMINI_CLI_HOME; credentials and sessions live in its .gemini directory. */
  geminiHome: string;
  antigravityHome: string;
}

export function managedLayout(root: string): ManagedLayout {
  return { root, nodeModules: join(root, 'node_modules'), markers: join(root, 'installed'), codexHome: join(root, 'codex-home'), claudeHome: join(root, 'claude-home'), geminiHome: join(root, 'gemini-home'), antigravityHome: join(root, 'antigravity-home') };
}

export interface HostPlatform { platform: NodeJS.Platform; arch: string; musl: boolean }

let cachedHost: HostPlatform | undefined;

/**
 * musl hosts ship the musl dynamic loader and lack the glibc one. Decided from
 * the filesystem once and cached: `process.report.getReport()` would also tell,
 * but it is synchronous and took 20 s inside the long-running DSH process.
 */
export function hostPlatform(): HostPlatform {
  if (cachedHost) return cachedHost;
  const musl = process.platform === 'linux' && existsSync(`/lib/ld-musl-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}.so.1`)
    && !existsSync(process.arch === 'arm64' ? '/lib/ld-linux-aarch64.so.1' : '/lib64/ld-linux-x86-64.so.2');
  cachedHost = { platform: process.platform, arch: process.arch, musl };
  return cachedHost;
}

/**
 * The native package each coder needs on this machine. Both coders declare
 * these as optional dependencies, which npm skips silently when a download
 * fails; Nexus lists the right one explicitly so a missing binary fails the install.
 */
export function platformPackage(coder: CoderKind, host: HostPlatform = hostPlatform(), version = MANAGED_PACKAGES[coder].version): { name: string; spec: string; binary: string } {
  if (!isManagedVersion(version)) throw new Error('invalid_managed_version');
  const { name } = MANAGED_PACKAGES[coder];
  if (coder === 'antigravity') return { name: `antigravity-cli-${antigravityPlatform(host)}`, spec: version, binary: host.platform === 'win32' ? 'agy.exe' : 'agy' };
  // Gemini's npm release bundles its JavaScript runtime; it has no coder-specific native package.
  if (coder === 'gemini') return { name, spec: version, binary: 'bundle/gemini.js' };
  const suffix = `${host.platform}-${host.arch}`;
  if (coder === 'codex') {
    return { name: `${name}-${suffix}`, spec: `npm:${name}@${version}-${suffix}`, binary: '' };
  }
  const pkg = `${name}-${suffix}${host.musl ? '-musl' : ''}`;
  return { name: pkg, spec: version, binary: host.platform === 'win32' ? 'claude.exe' : 'claude' };
}

export interface InstallStatus {
  installed: boolean;
  version?: string;
  /** Binary for Codex, SDK entry for Claude Code. */
  path?: string;
  /** Claude Code: the CLI the SDK should drive instead of its built-in binary. */
  executable?: string;
  /** Why an otherwise present install is unusable. */
  problem?: string;
}

export interface CoderDetection { managed: InstallStatus; system: InstallStatus }

async function exists(path: string, mode = constants.F_OK): Promise<boolean> {
  return access(path, mode).then(async () => (await stat(path)).isFile()).catch(() => false);
}

async function packageVersion(directory: string): Promise<string | undefined> {
  try { return (JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')) as { version?: string }).version; }
  catch { return undefined; }
}

/** Run a program with a timeout and return its trimmed combined output; never throws. */
export function probe(command: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs = 15_000): Promise<{ ok: boolean; output: string }> {
  return new Promise(resolvePromise => {
    let output = '';
    let child;
    try { child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (error) { resolvePromise({ ok: false, output: (error as Error).message }); return; }
    let settled = false;
    const settle = (result: { ok: boolean; output: string }) => { if (settled) return; settled = true; clearTimeout(timer); resolvePromise(result); };
    // On timeout, do not wait for `close`: a grandchild may keep the pipes open long after the child is gone.
    const timer = setTimeout(() => { child.kill('SIGKILL'); child.stdout.destroy(); child.stderr.destroy(); settle({ ok: false, output: `${output}\n[probe timed out after ${timeoutMs} ms]`.trim() }); }, timeoutMs);
    timer.unref();
    const stdoutDecoder = createOutputDecoder(), stderrDecoder = createOutputDecoder();
    const collect = (text: string) => { output = (output + text).slice(-4096); };
    child.stdout.on('data', chunk => collect(stdoutDecoder.push(chunk)));
    child.stderr.on('data', chunk => collect(stderrDecoder.push(chunk)));
    child.on('error', error => { collect(stdoutDecoder.flush() + stderrDecoder.flush()); settle({ ok: false, output: `${output}\n${error.message}`.trim() }); });
    child.on('close', code => { collect(stdoutDecoder.flush() + stderrDecoder.flush()); settle({ ok: code === 0, output: output.trim() }); });
  });
}

/** First executable named `name` on PATH, or undefined. */
export async function onPath(name: string, env: NodeJS.ProcessEnv = process.env, platform = process.platform): Promise<string | undefined> {
  const windows = platform === 'win32';
  const path = Object.entries(env).find(([key]) => windows ? key.toLowerCase() === 'path' : key === 'PATH')?.[1] ?? '';
  // Windows npm also writes extensionless POSIX scripts; those are not Windows executables.
  const extensions = windows && !/\.(?:exe|com|cmd|bat)$/i.test(name) ? ['.exe', '.com', '.cmd', '.bat'] : [''];
  for (const item of path.split(windows ? ';' : ':')) {
    const directory = item.replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(directory)) continue;
    for (const extension of extensions) {
      const candidate = join(directory, name + extension);
      // App Execution Aliases are launch stubs, not a usable unattended interpreter.
      if (windows && /^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(name)
        && /(?:^|[\\/])Microsoft[\\/]WindowsApps(?:[\\/]|$)/i.test(candidate)) continue;
      if (await exists(candidate, constants.X_OK)) return candidate;
    }
  }
  return undefined;
}

/** Use the pinned Windows native executable, not npm's shell wrapper. */
export function managedCodexBinary(layout: ManagedLayout, host: HostPlatform = hostPlatform()): string {
  if (host.platform !== 'win32') return join(layout.nodeModules, '.bin', 'codex');
  const target = host.arch === 'x64' ? 'x86_64' : host.arch === 'arm64' ? 'aarch64' : undefined;
  if (!target) throw new Error(`unsupported_codex_arch: ${host.arch}`);
  return join(layout.nodeModules, platformPackage('codex', host).name, 'vendor', `${target}-pc-windows-msvc`, 'bin', 'codex.exe');
}

/** Resolve known npm Codex shims without interpreting a batch file or using a shell. */
async function systemCodexBinary(shim: string, host: HostPlatform): Promise<string | undefined> {
  if (host.platform !== 'win32' || /\.(?:exe|com)$/i.test(shim)) return shim;
  try {
    const fromShim = createRequire(join(dirname(shim), 'nexus-resolve.cjs'));
    const packageRoot = dirname(fromShim.resolve('@openai/codex/package.json'));
    const fromCodex = createRequire(join(packageRoot, 'package.json'));
    const nativeRoot = dirname(fromCodex.resolve(`${platformPackage('codex', host).name}/package.json`));
    const relative = host.arch === 'x64' ? 'x86_64-pc-windows-msvc' : 'aarch64-pc-windows-msvc';
    const binary = join(nativeRoot, 'vendor', relative, 'bin', 'codex.exe');
    return await exists(binary, constants.X_OK) ? binary : undefined;
  } catch { return undefined; }
}

/** Windows npm.cmd must be run through its Node entry, without cmd.exe quoting. */
export async function npmInvocation(command: string, env: NodeJS.ProcessEnv, platform = process.platform): Promise<{ command: string; args: string[] }> {
  if (platform !== 'win32' || !/^npm(?:\.cmd)?$/i.test(basename(command))) return { command, args: [] };
  const npm = isAbsolute(command) ? command : await onPath('npm', env, platform);
  if (!npm) throw new Error('npm_not_found: 请先安装 Windows Node.js 和 npm，并重新启动桌面端。');
  const cli = join(dirname(npm), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const adjacentNode = join(dirname(npm), 'node.exe');
  const node = await exists(adjacentNode, constants.X_OK) ? adjacentNode : await onPath('node', env, platform);
  if (!node || !await exists(cli)) throw new Error('npm_launcher_missing: 未找到 Windows npm 的 Node 启动文件，请修复 Node.js 安装。');
  return { command: node, args: [cli] };
}

export function parseCodexVersion(output: string): string | undefined {
  return /codex(?:-cli)?\s+v?(\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.]+)?)/.exec(output)?.[1];
}

/** `claude --version` prints `2.1.258 (Claude Code)`. */
export function parseClaudeVersion(output: string): string | undefined {
  return /^\s*v?(\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.]+)?)/.exec(output)?.[1];
}

export interface DetectOptions {
  env?: NodeJS.ProcessEnv;
  host?: HostPlatform;
  /** Test seam for `codex --version` and `claude --version`. */
  probe?: typeof probe;
  /** Test seam for the SDK the plugin itself can import. */
  pluginSdk?: () => Promise<{ version: string; path: string } | undefined>;
}

let cachedPluginSdk: Promise<{ version: string; path: string } | undefined> | undefined;

/**
 * The Agent SDK resolvable from the plugin: its entry module and version. The
 * package hides package.json behind exports, so resolve the entry. Resolved
 * once: `import.meta.resolve` is synchronous and goes through the host's module
 * hooks, and the answer cannot change while the process runs.
 */
function pluginSdk(): Promise<{ version: string; path: string } | undefined> {
  return cachedPluginSdk ??= (async () => {
    try {
      const entry = fileURLToPath(import.meta.resolve('@anthropic-ai/claude-agent-sdk'));
      const version = await packageVersion(dirname(entry));
      return version ? { version, path: entry } : undefined;
    } catch { return undefined; }
  })();
}

export interface InstallMarker { coder: CoderKind; version: string; platformPackage: string; at: number }

export async function readMarker(layout: ManagedLayout, coder: CoderKind): Promise<InstallMarker | undefined> {
  try {
    const marker = JSON.parse(await readFile(join(layout.markers, `${coder}.json`), 'utf8')) as InstallMarker;
    return marker?.coder === coder && typeof marker.version === 'string' ? marker : undefined;
  } catch { return undefined; }
}

export async function detectCodex(layout: ManagedLayout, options: DetectOptions = {}): Promise<CoderDetection> {
  const env = options.env ?? process.env;
  const run = options.probe ?? probe;
  const host = options.host ?? hostPlatform();
  const managedBin = managedCodexBinary(layout, host);
  const marker = await readMarker(layout, 'codex');
  let managed: InstallStatus = { installed: false };
  if (marker) {
    managed = marker.platformPackage === platformPackage('codex', host).name && await exists(managedBin, constants.X_OK) ? { installed: true, version: marker.version, path: managedBin }
      : { installed: false, version: marker.version, problem: 'binary_missing' };
  } else if (await packageVersion(join(layout.nodeModules, '@openai', 'codex'))) managed = { installed: false, problem: 'install_incomplete' };
  const systemShim = await onPath('codex', env, host.platform);
  const systemBin = systemShim ? await systemCodexBinary(systemShim, host) : undefined;
  let system: InstallStatus = { installed: false };
  if (systemShim && !systemBin) system = { installed: false, path: systemShim, problem: 'windows_launcher_unsupported' };
  if (systemBin) {
    const result = await run(systemBin, ['--version'], env);
    const version = parseCodexVersion(result.output);
    system = result.ok && version ? { installed: true, version, path: systemBin } : { installed: false, path: systemBin, problem: 'version_check_failed' };
  }
  return { managed, system };
}

export async function detectClaude(layout: ManagedLayout, options: DetectOptions = {}): Promise<CoderDetection> {
  const env = options.env ?? process.env;
  const run = options.probe ?? probe;
  const native = platformPackage('claude', options.host);
  const platform = (options.host ?? hostPlatform()).platform;
  const sdkDirectory = join(layout.nodeModules, '@anthropic-ai', 'claude-agent-sdk');
  const marker = await readMarker(layout, 'claude');
  let managed: InstallStatus = { installed: false };
  if (marker) {
    const binary = join(layout.nodeModules, native.name, native.binary);
    managed = await exists(join(sdkDirectory, 'sdk.mjs')) && await exists(binary, constants.X_OK)
      ? { installed: true, version: marker.version, path: join(sdkDirectory, 'sdk.mjs') }
      : { installed: false, version: marker.version, problem: 'platform_package_missing' };
  } else if (await packageVersion(sdkDirectory)) managed = { installed: false, problem: 'install_incomplete' };
  // "System" Claude Code: the plugin's own SDK drives the `claude` command on PATH, or its built-in binary when that matches this libc.
  const plugin = await (options.pluginSdk ?? pluginSdk)();
  const cli = await onPath('claude', env, platform);
  const executable = cli && !(platform === 'win32' && /\.(?:cmd|bat)$/i.test(cli)) ? cli : undefined;
  let system: InstallStatus = { installed: false };
  if (plugin) {
    const result = executable ? await run(executable, ['--version'], env) : undefined;
    const cliVersion = result?.ok ? parseClaudeVersion(result.output) : undefined;
    if (executable && cliVersion) system = { installed: true, version: `claude ${cliVersion}（SDK ${plugin.version}）`, path: plugin.path, executable };
    else if (await exists(join(dirname(plugin.path), '..', '..', native.name, native.binary), constants.X_OK)) system = { installed: true, version: `SDK ${plugin.version} 内置`, path: plugin.path };
    else system = { installed: false, version: `SDK ${plugin.version}`, path: plugin.path, problem: cli && !executable ? 'windows_launcher_unsupported' : cli ? 'version_check_failed' : 'claude_cli_missing' };
  } else if (executable) {
    // The CLI is visible even when the plugin SDK is absent, so the settings
    // page can report what is installed and why it cannot start yet.
    const result = await run(executable, ['--version'], env);
    const cliVersion = result?.ok ? parseClaudeVersion(result.output) : undefined;
    system = cliVersion
      ? { installed: true, version: `claude ${cliVersion}`, path: executable, executable, problem: 'claude_sdk_missing' }
      : { installed: false, path: executable, problem: 'version_check_failed' };
  } else if (cli) {
    system = { installed: false, path: cli, problem: 'windows_launcher_unsupported' };
  }
  return { managed, system };
}

export async function detectGemini(layout: ManagedLayout, options: DetectOptions = {}): Promise<CoderDetection> {
  const host = options.host ?? hostPlatform();
  const env = { ...(options.env ?? process.env), GEMINI_CLI_HOME: layout.geminiHome, GEMINI_CLI_NO_RELAUNCH: '1', ELECTRON_RUN_AS_NODE: '1' };
  const run = options.probe ?? probe;
  const directory = join(layout.nodeModules, '@google', 'gemini-cli');
  const entry = join(directory, 'bundle', 'gemini.js');
  const marker = await readMarker(layout, 'gemini');
  const version = await packageVersion(directory);
  const managed: InstallStatus = marker
    ? marker.platformPackage === MANAGED_PACKAGES.gemini.name && version === marker.version && await exists(entry, constants.R_OK)
      ? { installed: true, version, path: entry } : { installed: false, version: marker.version, problem: 'binary_missing' }
    : { installed: false, ...(version ? { problem: 'install_incomplete' } : {}) };
  let path = await onPath('gemini', env, host.platform);
  if (path && host.platform === 'win32' && /\.(?:cmd|bat)$/i.test(path)) {
    const script = join(dirname(path), 'node_modules', '@google', 'gemini-cli', 'bundle', 'gemini.js');
    if (!await exists(script, constants.R_OK)) return { managed, system: { installed: false, path, problem: 'windows_launcher_unsupported' } };
    path = script;
  }
  if (!path) return { managed, system: { installed: false } };
  const result = /\.m?js$/i.test(path) ? await run(process.execPath, [path, '--version'], env) : await run(path, ['--version'], env);
  const detectedVersion = result.output.match(/^(?:Gemini CLI\s+)?v?(\d+\.\d+\.\d+(?:-[\w.-]+)?)\s*$/m)?.[1];
  return { managed, system: result.ok && detectedVersion ? { installed: true, path, version: detectedVersion } : { installed: false, path, problem: 'version_check_failed' } };
}

export async function detectAntigravity(layout: ManagedLayout, options: DetectOptions = {}): Promise<CoderDetection> {
  const env = options.env ?? process.env, run = options.probe ?? probe, host = options.host ?? hostPlatform();
  const managedPath = antigravityBinary(layout, host), marker = await readMarker(layout, 'antigravity');
  const detect = async (path: string | undefined, managed: boolean): Promise<InstallStatus> => {
    if (!path || !await exists(path, constants.X_OK)) return { installed: false };
    if (managed && !marker) return { installed: false, path, problem: 'install_incomplete' };
    const result = await run(path, ['--version'], env), version = /\bv?(\d+\.\d+\.\d+(?:-[\w.-]+)?)/.exec(result.output)?.[1];
    if (!result.ok || !version) return { installed: false, path, problem: 'version_check_failed' };
    if (managed && (marker!.version !== version || marker!.platformPackage !== `antigravity-cli-${antigravityPlatform(host)}`)) return { installed: false, path, version, problem: 'install_incomplete' };
    return { installed: true, path, version };
  };
  return { managed: await detect(managedPath, true), system: await detect(await onPath('agy', env, host.platform), false) };
}

/**
 * The managed Codex home's config.toml, regenerated from settings. Approval and
 * sandbox defaults provide a supported startup baseline. The adapter requests and
 * verifies untrusted approvals through the app-server API before starting any turn.
 * Codex 0.155 rejects untrusted in config.toml, but still supports it in thread RPCs.
 */
export function codexConfigToml(settings: Pick<CodexSettings, 'model' | 'baseUrl' | 'wireApi' | 'apiKey'>): string {
  const quote = (value: string) => JSON.stringify(value);
  const lines = ['# Generated by Nexus Next from the coder settings; saving the settings overwrites this file.',
    'approval_policy = "on-request"', 'sandbox_mode = "workspace-write"'];
  if (settings.model) lines.push(`model = ${quote(settings.model)}`);
  if (settings.apiKey) {
    lines.push('model_provider = "nexus"', '', '[model_providers.nexus]', 'name = "Nexus"',
      `base_url = ${quote(settings.baseUrl ?? CODEX_OFFICIAL_BASE_URL)}`, `env_key = ${quote(CODEX_KEY_ENV)}`,
      `wire_api = ${quote(settings.wireApi ?? 'responses')}`);
  }
  return lines.join('\n') + '\n';
}

export async function writeCodexHome(layout: ManagedLayout, settings: CodexSettings): Promise<void> {
  await mkdir(layout.codexHome, { recursive: true, mode: 0o700 });
  await writeFile(join(layout.codexHome, 'config.toml'), codexConfigToml(settings), { mode: 0o600 });
}

export async function ensureClaudeHome(layout: ManagedLayout): Promise<void> {
  await mkdir(layout.claudeHome, { recursive: true, mode: 0o700 });
}

export interface InstallProgress {
  coder: CoderKind;
  phase: 'installing' | 'installed' | 'failed';
  version?: string;
  stage?: 'preparing' | 'downloading' | 'packages' | 'verifying' | 'configuring';
  startedAt: number;
  lastOutputAt?: number;
  timeoutMs?: number;
  download?: DownloadProgress;
  finishedAt?: number;
  error?: string;
  /** Bounded, sanitized tail of npm's output, for the page. */
  log: string;
}

export type NpmRunner = (args: string[], cwd: string, onOutput: (chunk: string) => void, signal: AbortSignal,
  onDownload?: (progress?: DownloadProgress) => void) => Promise<{ code: number | null; error?: string }>;

/**
 * Runs npm in its own process group so a timeout can end the whole tree:
 * SIGTERM first, SIGKILL after the grace period. npm traps SIGTERM and may
 * keep downloading otherwise.
 */
export function createNpmRunner(command = 'npm', killGraceMs = 5_000): NpmRunner {
  return async (args, cwd, onOutput, signal, onDownload) => {
    let invocation: Awaited<ReturnType<typeof npmInvocation>>;
    try { invocation = await npmInvocation(command, process.env); }
    catch (error) { return { code: null, error: (error as Error).message }; }
    let worker: { command: string; args: string[] } | undefined;
    if (onDownload && args[0] === 'install') {
      // Use an external Node executable, never the desktop Electron executable.
      const npm = invocation.args[0] ?? (isAbsolute(command) ? command : await onPath(command, process.env));
      const cli = npm && await realpath(npm).catch(() => undefined);
      const node = invocation.args.length ? invocation.command : await onPath('node', process.env);
      if (cli && basename(cli) === 'npm-cli.js' && node) worker = { command: node,
        args: [fileURLToPath(new URL('./install-worker.js', import.meta.url)), dirname(dirname(cli)), invocation.command, ...invocation.args, ...args] };
    }
    if (signal.aborted) return { code: null, error: 'install_timeout' };
    return new Promise<{ code: number | null; error?: string }>(resolvePromise => {
      let child;
      try {
        child = spawn(worker?.command ?? invocation.command, worker?.args ?? [...invocation.args, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe', worker ? 'pipe' : 'ignore'], detached: process.platform !== 'win32', windowsHide: true,
          env: { ...process.env, NPM_CONFIG_UPDATE_NOTIFIER: 'false' } });
      } catch (error) { resolvePromise({ code: null, error: (error as Error).message }); return; }
      const group = (signalName: NodeJS.Signals) => {
        if (process.platform === 'win32' && child.pid && child.exitCode === null) {
          const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
          if (systemRoot) {
            const killer = spawn(join(systemRoot, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
            killer.on('error', () => { try { child.kill(signalName); } catch { /* already gone */ } });
            return;
          }
        }
        try { process.platform === 'win32' || !child.pid ? child.kill(signalName) : process.kill(-child.pid, signalName); } catch { /* already gone */ }
      };
      let killer: NodeJS.Timeout | undefined;
      const abort = () => { group('SIGTERM'); killer = setTimeout(() => group('SIGKILL'), killGraceMs); killer.unref(); };
      if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
      // One decoder per stream: an installer's own output follows the console code page on Windows, and its progress lines
      // reach the owner directly, so they are read back as text rather than as UTF-8 with replacement characters.
      const logDecoder = createOutputDecoder(), errorDecoder = createOutputDecoder();
      child.stdout!.on('data', chunk => onOutput(logDecoder.push(chunk)));
      child.stderr!.on('data', chunk => onOutput(errorDecoder.push(chunk)));
      let metrics = '', workerError: string | undefined;
      child.stdio[3]?.on('data', chunk => {
        metrics += chunk.toString();
        if (metrics.length > 64_000) { metrics = ''; return; }
        let end: number;
        while ((end = metrics.indexOf('\n')) >= 0) {
          const line = metrics.slice(0, end); metrics = metrics.slice(end + 1);
          try {
            const value = JSON.parse(line) as (DownloadProgress & { error?: string }) | null;
            if (value === null) onDownload?.();
            else if (typeof value.error === 'string' && /^(?:E[A-Z0-9_]+|ERR_[A-Z_]+|download_[a-z_]+|npm_launcher_missing|npm_start_failed|MODULE_NOT_FOUND)$/.test(value.error)) workerError = value.error;
            else if (typeof value.package === 'string' && value.package.length <= 200
              && ['connecting', 'downloading', 'cached', 'retrying', 'verified'].includes(value.state)
              && [value.bytes, value.bytesPerSecond, value.attempt, value.total ?? 0].every(n => Number.isFinite(n) && n >= 0)) {
              onDownload?.({ package: safeInstallText(value.package), state: value.state, bytes: value.bytes,
                bytesPerSecond: value.bytesPerSecond, attempt: value.attempt,
                ...(value.total !== undefined ? { total: value.total } : {}),
                ...(typeof value.source === 'string' ? { source: safeInstallText(value.source).slice(0, 1000) } : {}) });
            }
          } catch { /* Ignore malformed worker metrics, never render raw data. */ }
        }
      });
      const finish = (result: { code: number | null; error?: string }) => {
        onOutput(logDecoder.flush()); onOutput(errorDecoder.flush());
        signal.removeEventListener('abort', abort);
        if (killer) clearTimeout(killer);
        resolvePromise(signal.aborted ? { ...result, error: result.error ?? 'install_timeout' } : { ...result, ...(workerError ? { error: workerError } : {}) });
      };
      child.on('error', error => finish({ code: null, error: error.message }));
      child.on('close', code => finish({ code }));
    });
  };
}

const INSTALL_TIMEOUT_MS = 60 * 60_000;
const LOG_LIMIT = 4096;

function safeInstallText(text: string): string {
  return redact(text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/\b(?:https?|ftp):\/\/[^\s"'<>]+/gi, safeDownloadUrl))
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 ***')
    .replace(/\b((?:_auth(?:Token)?|authorization|[\w-]*(?:token|password|passwd|secret|api[_-]?key))["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1***')
    .replace(/\b(?:sk|npm)_[A-Za-z0-9_-]+|\bsk-[A-Za-z0-9_-]+/g, '***');
}

/** Publish whole lines so a credential split across stream chunks is never exposed. */
function installLog(progress: InstallProgress, now: () => number) {
  let pending = '', oversized = false;
  const append = () => {
    const line = oversized ? '[过长日志行已省略]' : safeInstallText(pending);
    progress.log = (progress.log + line + '\n').slice(-LOG_LIMIT);
    pending = ''; oversized = false;
  };
  return {
    write(chunk: string) {
      if (!chunk) return;
      progress.lastOutputAt = now();
      const parts = chunk.split(/\r\n|[\r\n]/);
      for (let i = 0; i < parts.length; i++) {
        if (!oversized) {
          if (pending.length + parts[i]!.length > LOG_LIMIT * 4) { pending = ''; oversized = true; }
          else pending += parts[i];
        }
        if (i < parts.length - 1) append();
      }
    },
    flush() { if (pending || oversized) append(); },
  };
}

/** Installs one coder's pinned package into the managed root; one install at a time, progress readable by the page. */
export class CoderInstaller {
  private current?: InstallProgress;
  private running?: Promise<void>;

  constructor(private readonly layout: ManagedLayout, private readonly npm: NpmRunner = createNpmRunner(),
    private readonly afterInstall: (coder: CoderKind) => Promise<void> = async () => {}, private readonly now: () => number = Date.now,
    private readonly host: HostPlatform = hostPlatform(), private readonly timeoutMs = INSTALL_TIMEOUT_MS,
    private readonly nativeInstall: typeof installAntigravity = installAntigravity) {}

  progress(): InstallProgress | undefined { return this.current ? { ...this.current, ...(this.current.download ? { download: { ...this.current.download } } : {}) } : undefined; }

  /** The coder whose install is running right now, if any. */
  installing(): CoderKind | undefined { return this.current?.phase === 'installing' ? this.current.coder : undefined; }

  /** Starts an install; rejects when one is already running. The returned promise settles when npm finishes. */
  start(coder: CoderKind, version = MANAGED_PACKAGES[coder].version): Promise<void> {
    if (!isManagedVersion(version)) throw new Error('invalid_managed_version');
    if (this.current?.phase === 'installing') throw new Error('install_in_progress');
    this.current = { coder, version, phase: 'installing', stage: 'preparing', startedAt: this.now(), timeoutMs: this.timeoutMs, log: '' };
    this.running = this.run(coder, version).catch(error => {
      if (this.current) Object.assign(this.current, { phase: 'failed', finishedAt: this.now(), error: safeInstallText((error as Error)?.message ?? String(error)).slice(-LOG_LIMIT) });
    });
    return this.running;
  }

  whenDone(): Promise<void> { return this.running ?? Promise.resolve(); }

  private async run(coder: CoderKind, version: string): Promise<void> {
    const pkg = { ...MANAGED_PACKAGES[coder], version };
    const native = platformPackage(coder, this.host, version);
    await mkdir(this.layout.root, { recursive: true, mode: 0o700 });
    await mkdir(this.layout.markers, { recursive: true, mode: 0o700 });
    // A reinstall is "not installed" until it completes; nothing may pick up a half-written binary.
    await rm(join(this.layout.markers, `${coder}.json`), { force: true });
    if (coder === 'antigravity') {
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(new Error('install_timeout')), this.timeoutMs);
      timer.unref();
      try {
        await this.nativeInstall(this.layout, this.host, version, this.current!, controller.signal, { probe });
        controller.signal.throwIfAborted();
        this.current!.stage = 'configuring';
        await writeFile(join(this.layout.markers, 'antigravity.json'), JSON.stringify({ coder, version, platformPackage: native.name, at: this.now() }) + '\n', { mode: 0o600 });
        await this.afterInstall(coder);
        Object.assign(this.current!, { phase: 'installed', finishedAt: this.now() });
      } finally { clearTimeout(timer); }
      return;
    }
    const manifestPath = join(this.layout.root, 'package.json');
    let manifest: { name: string; private: true; dependencies: Record<string, string> } = { name: 'nexus-coders', private: true, dependencies: {} };
    try { manifest = { ...manifest, ...JSON.parse(await readFile(manifestPath, 'utf8')) as Partial<typeof manifest> }; } catch { /* first install */ }
    manifest.dependencies = { ...manifest.dependencies, [pkg.name]: pkg.version, [native.name]: native.spec };
    // A failed attempt leaves its dependency entries behind. Retrying the other
    // tool must not silently resume that failed install through the shared npm root.
    // Completed installs stay in the manifest so npm does not prune their files.
    for (const other of (Object.keys(MANAGED_PACKAGES) as CoderKind[]).filter(other => other !== coder)) if (!await readMarker(this.layout, other)) {
      const name = MANAGED_PACKAGES[other].name;
      for (const dependency of Object.keys(manifest.dependencies)) {
        if (dependency === name || dependency.startsWith(name + '-')) delete manifest.dependencies[dependency];
      }
    }
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('install_timeout')), this.timeoutMs);
    timer.unref();
    const progress = this.current!;
    progress.stage = 'packages';
    const log = installLog(progress, this.now);
    let result: Awaited<ReturnType<NpmRunner>>;
    try {
      result = await this.npm(['install', '--no-audit', '--no-fund', '--loglevel=http', '--omit=dev', '--omit=optional'], this.layout.root,
        chunk => log.write(chunk), controller.signal, download => {
          progress.download = download;
          progress.stage = download ? 'downloading' : 'packages';
        });
    } finally { clearTimeout(timer); log.flush(); }
    if (controller.signal.aborted) throw new Error('install_timeout');
    if (result.code !== 0) throw new Error(result.error ?? `npm exited with ${result.code}`);
    progress.stage = 'verifying';
    const binary = coder === 'codex' ? managedCodexBinary(this.layout, this.host) : join(this.layout.nodeModules, native.name, native.binary);
    if (!await exists(binary, coder === 'gemini' ? constants.R_OK : constants.X_OK)) throw new Error(`platform_package_missing: ${native.name}`);
    const nativeVersion = coder === 'codex' ? `${version}-${this.host.platform}-${this.host.arch}` : version;
    if (await packageVersion(join(this.layout.nodeModules, pkg.name)) !== version
      || await packageVersion(join(this.layout.nodeModules, native.name)) !== nativeVersion) throw new Error('installed_version_mismatch');
    if (coder === 'claude' && !await exists(join(this.layout.nodeModules, pkg.name, 'sdk.mjs'))) throw new Error('installed_sdk_missing');
    progress.stage = 'configuring';
    const marker: InstallMarker = { coder, version: pkg.version, platformPackage: native.name, at: this.now() };
    await writeFile(join(this.layout.markers, `${coder}.json`), JSON.stringify(marker, null, 2) + '\n', { mode: 0o600 });
    await this.afterInstall(coder);
    Object.assign(progress, { phase: 'installed', finishedAt: this.now() });
  }
}
