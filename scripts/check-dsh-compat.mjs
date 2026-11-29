import { spawn, execFile, execFileSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import semver from 'semver';

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const isDsh = name => /^@deepseek-ai\/dsh(?:-|$)/.test(name);
const exec = promisify(execFile);

/** Pin a single host's public packages without changing the distributed manifest. */
export function compatibilityManifest(source, version, hostLibraries = {}) {
  if (semver.valid(version) !== version || !semver.satisfies(version, source.engines.dsh, { includePrerelease: true })) {
    throw new Error(`Unsupported DSH version: ${version}`);
  }
  const manifest = structuredClone(source);
  manifest.private = true;
  for (const field of ['devDependencies', 'peerDependencies']) {
    for (const name of Object.keys(manifest[field] ?? {})) {
      if (isDsh(name)) manifest[field][name] = version;
    }
  }
  for (const [name, range] of Object.entries(hostLibraries)) {
    if (!['@deepseek-ai/cordis', 'zod', 'react', 'react-dom'].includes(name) || !semver.validRange(range)) throw new Error('Invalid host library requirement.');
    if (name !== 'react-dom') manifest.peerDependencies[name] = range;
    manifest.devDependencies[name] = range;
  }
  return manifest;
}

export function compatibilityOptions(args, defaultVersion) {
  const versions = [];
  let smoke = false, offline = false;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === '--version') {
      const version = args[++index];
      if (!version || semver.valid(version) !== version) throw new Error('--version requires an exact semantic version.');
      versions.push(version);
    } else if (argument === '--smoke') smoke = true;
    else if (argument === '--offline') offline = true;
    else throw new Error(`Unknown argument: ${argument}`);
  }
  return { versions: [...new Set(versions.length ? versions : [defaultVersion])], smoke, offline };
}

async function run() {
  if (process.argv.includes('--help')) {
    console.log('npm run compat -- [--version <DSH version>] [--version <another version>] [--smoke] [--offline]');
    console.log('Creates isolated source snapshots and profiles; keeps logs and reports in a new temporary directory.');
    return;
  }
  const npmCli = process.env.npm_execpath;
  if (!npmCli) throw new Error('Run this check through npm run compat.');
  const source = JSON.parse(await readFile(join(projectRoot, 'package.json'), 'utf8'));
  const options = compatibilityOptions(process.argv.slice(2), source.devDependencies['@deepseek-ai/dsh']);
  // Validate every target before creating or installing anything.
  const targets = options.versions.map(version => ({ version, manifest: compatibilityManifest(source, version) }));
  const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: projectRoot, encoding: 'utf8' })
    .split('\0').filter(name => /^(?:src\/|test\/|scripts\/|locale\/|validation\/|examples\/static-ssh\/|docs\/CODER_VERIFICATION\.md$)/.test(name)
      || /^(?:[^/]+\.md|package(?:-lock)?\.json|tsconfig\.json|cordis\.patch\.yml|LICENSE)$/.test(name));
  const output = await mkdtemp(join(tmpdir(), 'nexus-dsh-compat-'));
  const sourceRoot = join(output, 'source');
  const sourceHash = createHash('sha256');
  // Freeze the bytes once so a long first-host run cannot observe later edits
  // when it starts the next host. Both hosts test the same source snapshot.
  for (const file of [...files].sort()) {
    await mkdir(dirname(join(sourceRoot, file)), { recursive: true });
    await cp(join(projectRoot, file), join(sourceRoot, file));
    sourceHash.update(file + '\0');
    sourceHash.update(await readFile(join(sourceRoot, file)));
    sourceHash.update('\0');
  }
  const report = { sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: projectRoot, encoding: 'utf8' }).trim(),
    sourceDirty: execFileSync('git', ['status', '--porcelain'], { cwd: projectRoot, encoding: 'utf8' }).trim().length > 0,
    sourceSha256: sourceHash.digest('hex'),
    nodeVersion: process.version, platform: process.platform, createdAt: new Date().toISOString(),
    scope: 'isolated source and local model/channel fixtures; no account, desktop or real-server verification', hosts: [] };
  const save = () => writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  console.log(`Compatibility evidence: ${output}`);
  const env = { ...process.env, NODE_OPTIONS: '--max-old-space-size=384', DSH_TELEMETRY_DISABLED: '1' };
  for (const key of Object.keys(env)) {
    if (/^(?:DSH_|NEXUS_(?:FEISHU|WECHAT|WECOM)_)/.test(key) || /(?:KEY|SECRET|TOKEN|PASSWORD)/i.test(key)) delete env[key];
  }
  env.DSH_TELEMETRY_DISABLED = '1';
  // npm test and npm run smoke must not inherit a caller's alternate build directory.
  delete env.NEXUS_DIST;
  if (options.offline) env.NEXUS_SMOKE_OFFLINE = '1';
  else delete env.NEXUS_SMOKE_OFFLINE;
  for (const target of targets) {
    const root = join(output, target.version);
    await mkdir(root, { mode: 0o700 });
    for (const file of files) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await cp(join(sourceRoot, file), join(root, file));
    }
    await writeFile(join(root, 'package.json'), JSON.stringify(target.manifest, null, 2) + '\n');
    const host = { version: target.version, status: 'running', steps: [] };
    report.hosts.push(host);
    await save();
    const step = async (name, args, timeoutMs = 900_000) => {
      const logPath = join(root, `${name}.log`);
      const log = createWriteStream(logPath, { mode: 0o600 });
      const entry = { name, status: 'running', log: logPath, startedAt: new Date().toISOString() };
      host.steps.push(entry);
      await save();
      console.log(`DSH ${target.version}: ${name}`);
      let timedOut = false;
      try {
        const child = spawn(process.execPath, args, { cwd: root, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
        child.stdout.pipe(log, { end: false });
        child.stderr.pipe(log, { end: false });
        const kill = signal => {
          try { process.platform === 'win32' ? child.kill(signal) : process.kill(-child.pid, signal); } catch {}
        };
        const timer = setTimeout(() => { timedOut = true; kill('SIGTERM'); }, timeoutMs);
        const hardStop = setTimeout(() => kill('SIGKILL'), timeoutMs + 10_000);
        try {
          const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
          entry.exitCode = code;
          entry.status = !timedOut && code === 0 ? 'passed' : 'failed';
          if (entry.status !== 'passed') throw new Error(`${name} ${timedOut ? 'timed out' : 'failed'}. See ${logPath}`);
        } finally { clearTimeout(timer); clearTimeout(hardStop); }
      } catch (error) {
        entry.status = 'failed';
        throw error;
      } finally {
        await new Promise(resolve => log.end(resolve));
        entry.finishedAt = new Date().toISOString();
        await save();
      }
    };
    try {
      const libraryRequests = [['@deepseek-ai/dsh', 'dependencies.@deepseek-ai/cordis'], ['@deepseek-ai/dsh-storage-domain', 'dependencies.zod'],
        ['@deepseek-ai/dsh-client-ui-renderer', 'devDependencies.react'], ['@deepseek-ai/dsh-client-ui-renderer', 'devDependencies.react-dom']];
      const metadata = await Promise.all(libraryRequests.map(([name, field]) => exec(process.execPath,
        [npmCli, 'view', `${name}@${target.version}`, field, '--json', '--registry=https://registry.npmjs.org/', ...(options.offline ? ['--offline'] : [])],
        { cwd: root, env, timeout: 60_000 })));
      const hostLibraries = Object.fromEntries(['@deepseek-ai/cordis', 'zod', 'react', 'react-dom'].map((name, index) => {
        const range = JSON.parse(metadata[index].stdout);
        if (typeof range !== 'string' || !semver.validRange(range)) throw new Error(`Cannot determine the host ${name} requirement.`);
        return [name, range];
      }));
      const manifest = compatibilityManifest(source, target.version, hostLibraries);
      await writeFile(join(root, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
      // npm cannot reconcile a saved 4.0 Cordis/old-host peer graph with 4.1 in
      // one install. Re-resolve only the host packages, retaining other locks.
      const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
      for (const path of Object.keys(lock.packages)) {
        if (/(?:^|\/)node_modules\/@deepseek-ai\//.test(path) || /^node_modules\/(?:react|react-dom|scheduler)$/.test(path)) delete lock.packages[path];
      }
      lock.packages[''] = { ...lock.packages[''], devDependencies: manifest.devDependencies, peerDependencies: manifest.peerDependencies };
      await writeFile(join(root, 'package-lock.json'), JSON.stringify(lock, null, 2) + '\n');
      await step('install', [npmCli, 'install', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org/',
        ...(options.offline ? ['--offline'] : [])]);
      const installed = JSON.parse(await readFile(join(root, 'node_modules/@deepseek-ai/dsh/package.json'), 'utf8'));
      const nodeRequirement = installed.engines?.node ?? source.engines.node;
      host.nodeRequirement = { range: nodeRequirement, source: installed.engines?.node ? 'host' : 'plugin' };
      if (installed.version !== target.version || !semver.satisfies(process.version, nodeRequirement)) {
        throw new Error(`DSH ${target.version} requires Node ${nodeRequirement}; running ${process.version}.`);
      }
      host.clientLibraries = Object.fromEntries(await Promise.all(['react', 'react-dom'].map(async name => [name,
        JSON.parse(await readFile(join(root, 'node_modules', name, 'package.json'), 'utf8')).version])));
      // Compile, test and pack the real product contract. Exact peers were only
      // needed to resolve this fixture's dependency tree, not to narrow support.
      const productManifest = { ...source, devDependencies: manifest.devDependencies };
      await writeFile(join(root, 'package.json'), JSON.stringify(productManifest, null, 2) + '\n');
      const installedLock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
      installedLock.packages[''].peerDependencies = source.peerDependencies;
      await writeFile(join(root, 'package-lock.json'), JSON.stringify(installedLock, null, 2) + '\n');
      await step('check', [npmCli, 'run', 'check']);
      await step('build', [npmCli, 'run', 'build']);
      const testFiles = (await readdir(join(root, 'dist/test'))).filter(name => name.endsWith('.test.js')).sort();
      if (!testFiles.length) throw new Error('The build produced no tests.');
      await step('test', ['--max-old-space-size=384', '--test', '--test-reporter=spec', '--test-concurrency=1',
        ...testFiles.map(name => `dist/test/${name}`)]);
      const testLog = await readFile(join(root, 'test.log'), 'utf8');
      host.tests = Object.fromEntries(['tests', 'pass', 'fail', 'skipped'].map(name => [name,
        Number(new RegExp(`(?:ℹ|#) ${name} (\\d+)`).exec(testLog)?.[1] ?? 0)]));
      await step('entries', ['--input-type=module', '-e',
        "for (const entry of ['plugin', 'memory/plugin', 'connectors/mail/plugin', 'connectors/agenda/plugin']) { await import('./dist/src/' + entry + '.js'); console.log(entry + ': loaded'); }"]);
      if (options.smoke) {
        await step('smoke', [npmCli, 'run', 'smoke'], 1_800_000);
        const smoke = JSON.parse(await readFile(join(root, '.nexus/smoke/latest.json'), 'utf8'));
        host.smoke = { passed: smoke.passed, phases: smoke.phases.length, checks: smoke.checks.length, evidence: smoke.evidence };
      }
      host.status = 'passed';
      console.log(`DSH ${target.version}: passed (${host.tests.pass} tests, ${host.tests.skipped} skipped${host.smoke ? `; ${host.smoke.checks} native checks` : ''})`);
    } catch (error) {
      host.status = 'failed';
      host.error = error.message;
      process.exitCode = 1;
      console.error(`DSH ${target.version}: ${error.message}`);
    } finally { await save(); }
  }
  console.log(`Report: ${join(output, 'report.json')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await run();
}
