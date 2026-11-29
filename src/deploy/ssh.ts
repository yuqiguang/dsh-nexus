import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { remoteMetadataSchema, STEP_NAMES, type DeploymentRelease, type DeploymentTarget, type DeploymentTargetConfig,
  type DeploymentStepName, type RemoteReleaseMetadata, type ReleaseReconciliation } from './types.js';

export const shellQuote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;
export const localArgv = (argv: readonly string[], platform = process.platform): string => platform === 'win32'
  ? `& ${argv.map(value => `'${value.replaceAll("'", "''")}'`).join(' ')}\nexit $LASTEXITCODE`
  : argv.map(shellQuote).join(' ');
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const sameMetadata = (a: RemoteReleaseMetadata | null | undefined, b: RemoteReleaseMetadata | null | undefined) =>
  a === null || b === null ? a === b : !!a && !!b && a.releaseId === b.releaseId && a.previewHash === b.previewHash
    && a.sourceSha256 === b.sourceSha256 && a.artifactsSha256 === b.artifactsSha256 && a.targetId === b.targetId && a.targetRevision === b.targetRevision && a.files === b.files;

function sshArgs(config: DeploymentTargetConfig, scp = false): string[] {
  return [...(config.sshConfigFile ? ['-F', config.sshConfigFile] : []), scp ? '-P' : '-p', String(config.sshPort),
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10', '-o', 'ConnectionAttempts=1',
    '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2', '-o', 'ClearAllForwardings=yes', '-o', 'ControlMaster=no'];
}
const destination = (config: DeploymentTargetConfig) => `${config.sshUser ? config.sshUser + '@' : ''}${config.sshHost}`;
export const sshCommand = (config: DeploymentTargetConfig, script: string, platform = process.platform) =>
  localArgv(['ssh', ...sshArgs(config), '-T', destination(config), `sh -c ${shellQuote(script)}`], platform);

export function releaseMetadata(release: DeploymentRelease): RemoteReleaseMetadata {
  if (!release.previewHash || !release.artifactsSha256 || !release.artifacts.length) throw new Error('发布预览尚未完整准备。');
  return { protocol: 1, releaseId: release.id, previewHash: release.previewHash, sourceSha256: release.sourceRevision.sha256,
    artifactsSha256: release.artifactsSha256, targetId: release.target.id, targetRevision: release.target.revision, files: release.artifacts.length };
}
export function previewHash(release: DeploymentRelease): string {
  return hash({ id: release.id, kind: release.kind, owner: release.ownerSession, cwd: release.cwd, workspace: release.workspace,
    sourceTaskId: release.sourceTaskId, source: release.sourceRevision.sha256, target: release.target, artifacts: release.artifacts,
    expectedCurrent: release.expectedCurrent, rollbackTarget: release.rollbackTarget, brief: release.brief, nativeGoal: release.nativeGoal });
}
export const operationDirectory = (release: DeploymentRelease) => `${release.target.config.remoteRoot}/${release.kind === 'rollback' ? '.nexus-operations' : 'releases'}/${release.id}`;
export const applicationDirectory = (release: DeploymentRelease) => `${release.target.config.remoteRoot}/releases/${release.rollbackTarget?.releaseId ?? release.id}`;
const lockOwner = (release: DeploymentRelease) => `${release.id}:${release.previewHash}`;

function rootScript(config: DeploymentTargetConfig): string {
  return `set -eu\nnexus_deploy_root=${shellQuote(config.remoteRoot)}\nnexus_deploy_lock="$nexus_deploy_root/.nexus-lock"\n`;
}
const metadataRead = `nexus_deploy_active=null
nexus_deploy_current=
if [ -e "$nexus_deploy_root/current" ] || [ -L "$nexus_deploy_root/current" ]; then
  [ -L "$nexus_deploy_root/current" ] || { echo 'current must be a managed symlink' >&2; exit 65; }
  nexus_deploy_current=$(readlink "$nexus_deploy_root/current")
  case "$nexus_deploy_current" in "$nexus_deploy_root"/releases/rel-*) ;; *) echo 'current points outside managed releases' >&2; exit 65;; esac
  [ -d "$nexus_deploy_current" ] && [ "$(cd "$nexus_deploy_current" && pwd -P)" = "$nexus_deploy_current" ] || exit 65
  [ -f "$nexus_deploy_current/.nexus-release.json" ] && [ ! -L "$nexus_deploy_current/.nexus-release.json" ] || exit 65
  nexus_deploy_active=$(cat "$nexus_deploy_current/.nexus-release.json")
fi`;

function expectedActive(release: DeploymentRelease, allowActivated = false): string {
  if (release.expectedCurrent === undefined) throw new Error('发布预览没有核对线上版本。');
  const expected = JSON.stringify(release.expectedCurrent);
  const applied = JSON.stringify(release.rollbackTarget ?? releaseMetadata(release));
  return `${metadataRead}\n[ "$nexus_deploy_active" = ${shellQuote(expected)} ]${allowActivated ? ` || [ "$nexus_deploy_active" = ${shellQuote(applied)} ]` : ''} || { echo 'online version changed since preview' >&2; exit 66; }\n`;
}
function boundScript(release: DeploymentRelease): string {
  return rootScript(release.target.config) + `nexus_deploy_operation=${shellQuote(operationDirectory(release))}
nexus_deploy_application=${shellQuote(applicationDirectory(release))}
nexus_deploy_state="$nexus_deploy_operation/.nexus-state"
[ -d "$nexus_deploy_root" ] && [ "$(cd "$nexus_deploy_root" && pwd -P)" = "$nexus_deploy_root" ] || exit 65
[ -d "$nexus_deploy_operation" ] && [ "$(cd "$nexus_deploy_operation" && pwd -P)" = "$nexus_deploy_operation" ] || exit 65
[ -d "$nexus_deploy_application" ] && [ "$(cd "$nexus_deploy_application" && pwd -P)" = "$nexus_deploy_application" ] || exit 65
[ -f "$nexus_deploy_operation/.nexus-release.json" ] && [ ! -L "$nexus_deploy_operation/.nexus-release.json" ] || exit 65
[ "$(cat "$nexus_deploy_operation/.nexus-release.json")" = ${shellQuote(JSON.stringify(releaseMetadata(release)))} ] || exit 65
[ -f "$nexus_deploy_lock/owner" ] && [ "$(cat "$nexus_deploy_lock/owner")" = ${shellQuote(lockOwner(release))} ] || { echo 'release lock owner changed' >&2; exit 67; }
`;
}

/** Read-only SSH probe. It creates no directory and never runs a deployment script. */
export function probeCommand(target: DeploymentTarget, release?: DeploymentRelease, platform = process.platform): string {
  const script = rootScript(target.config) + `
if [ -e "$nexus_deploy_root" ]; then
  [ -d "$nexus_deploy_root" ] && [ "$(cd "$nexus_deploy_root" && pwd -P)" = "$nexus_deploy_root" ] || exit 65
fi
${metadataRead}
printf 'NEXUS_PROBE=1\\nNEXUS_ACTIVE=%s\\nNEXUS_CURRENT=%s\\n' "$nexus_deploy_active" "$nexus_deploy_current"
if [ -d "$nexus_deploy_lock" ]; then
  if [ -f "$nexus_deploy_lock/owner" ]; then printf 'NEXUS_LOCK=%s\\n' "$(cat "$nexus_deploy_lock/owner")"; else printf 'NEXUS_LOCK=unknown\\n'; fi
else printf 'NEXUS_LOCK=\\n'; fi
${release ? `nexus_deploy_operation=${shellQuote(operationDirectory(release))}
if [ -f "$nexus_deploy_operation/.nexus-release.json" ] && [ ! -L "$nexus_deploy_operation/.nexus-release.json" ]; then
  printf 'NEXUS_RELEASE=%s\\n' "$(cat "$nexus_deploy_operation/.nexus-release.json")"
elif [ -e "$nexus_deploy_operation" ]; then echo 'release directory has no valid metadata' >&2; exit 65
else printf 'NEXUS_RELEASE=null\\n'; fi
nexus_deploy_state="$nexus_deploy_operation/.nexus-state"
for nexus_deploy_step in ${STEP_NAMES.join(' ')}; do
  if [ -f "$nexus_deploy_state/done/$nexus_deploy_step" ]; then
    [ "$(cat "$nexus_deploy_state/done/$nexus_deploy_step")" = ${shellQuote(release.previewHash ?? '')} ] || exit 65
    printf 'NEXUS_DONE=%s\\n' "$nexus_deploy_step"
  fi
  if [ -f "$nexus_deploy_state/failed/$nexus_deploy_step" ]; then printf 'NEXUS_FAILED=%s:%s\\n' "$nexus_deploy_step" "$(cat "$nexus_deploy_state/failed/$nexus_deploy_step")"; fi
  if [ -f "$nexus_deploy_state/running/$nexus_deploy_step" ]; then
    nexus_deploy_marker=$(cat "$nexus_deploy_state/running/$nexus_deploy_step")
    nexus_deploy_pid=$(printf '%s' "$nexus_deploy_marker" | cut -d: -f1); nexus_deploy_ticks=$(printf '%s' "$nexus_deploy_marker" | cut -d: -f2); nexus_deploy_live=unknown
    case "$nexus_deploy_pid:$nexus_deploy_ticks" in *[!0-9:]*|:*) ;; *)
      if [ -r "/proc/$nexus_deploy_pid/stat" ]; then
        if [ "$(awk '{print $22}' "/proc/$nexus_deploy_pid/stat")" = "$nexus_deploy_ticks" ] && kill -0 "$nexus_deploy_pid" 2>/dev/null; then nexus_deploy_live=live; else nexus_deploy_live=stale; fi
      elif [ -d /proc ]; then nexus_deploy_live=stale; fi;; esac
    printf 'NEXUS_RUNNING=%s:%s\\n' "$nexus_deploy_step" "$nexus_deploy_live"
  fi
done` : 'printf "NEXUS_RELEASE=null\\n"'}
`;
  return sshCommand(target.config, script, platform);
}

export function parseProbe(output: string, target: DeploymentTarget, release?: DeploymentRelease): ReleaseReconciliation {
  const lines = output.split(/\r?\n/);
  const single = (name: string) => {
    const found = lines.filter(line => line.startsWith(name + '='));
    if (found.length !== 1) throw new Error('SSH 线上核对结果缺少唯一身份字段。');
    return found[0]!.slice(name.length + 1);
  };
  if (single('NEXUS_PROBE') !== '1') throw new Error('线上核对协议不可用。');
  const metadata = (name: string) => {
    const raw: unknown = JSON.parse(single(name));
    if (raw === null) return null;
    const parsed = remoteMetadataSchema.parse(raw);
    if (parsed.targetId !== target.id || name === 'NEXUS_RELEASE' && parsed.targetRevision !== target.revision) throw new Error('线上版本不属于这个目标及配置版本。');
    return parsed;
  };
  const active = metadata('NEXUS_ACTIVE'), remoteRelease = metadata('NEXUS_RELEASE');
  if (single('NEXUS_CURRENT') !== (active ? `${target.config.remoteRoot}/releases/${active.releaseId}` : '')) throw new Error('线上链接与版本元数据不匹配。');
  if (release && remoteRelease && !sameMetadata(remoteRelease, releaseMetadata(release))) throw new Error('远端发布记录与本地预览不匹配。');
  const list = (name: string) => lines.filter(line => line.startsWith(name + '=')).map(line => line.slice(name.length + 1));
  const stepName = (value: string): DeploymentStepName => {
    if (!STEP_NAMES.includes(value as DeploymentStepName)) throw new Error('远端步骤名称不可用。');
    return value as DeploymentStepName;
  };
  const done = list('NEXUS_DONE').map(stepName);
  const failed = list('NEXUS_FAILED').map(value => { const [name, code] = value.split(':');
    if (!/^[0-9]+$/.test(code ?? '')) throw new Error('远端失败步骤缺少退出状态。');
    return { name: stepName(name!), exitCode: Number(code) }; });
  const running = list('NEXUS_RUNNING').map(value => { const [name, live] = value.split(':');
    if (!['live', 'stale', 'unknown'].includes(live!)) throw new Error('远端步骤运行状态不可用。');
    return { name: stepName(name!), liveness: live as 'live' | 'stale' | 'unknown' }; });
  if (done.length !== new Set(done).size || running.some(row => done.includes(row.name)) || failed.some(row => done.includes(row.name))) throw new Error('远端步骤记录存在冲突。');
  const state = { active, release: remoteRelease, lock: single('NEXUS_LOCK') || null, done, failed, running };
  return { ...state, at: Date.now(), hash: hash(state) };
}

/** Acquire an owner-bound remote lock and pin the actual previous version before uploading. */
export function connectCommand(release: DeploymentRelease, transferFrom?: DeploymentRelease, platform = process.platform): string {
  const script = rootScript(release.target.config) + expectedActive(release) + `
mkdir -p "$nexus_deploy_root/${release.kind === 'rollback' ? '.nexus-operations' : 'releases'}"
[ "$(cd "$nexus_deploy_root" && pwd -P)" = "$nexus_deploy_root" ] || exit 65
[ "$(cd "$nexus_deploy_root/${release.kind === 'rollback' ? '.nexus-operations' : 'releases'}" && pwd -P)" = "$nexus_deploy_root/${release.kind === 'rollback' ? '.nexus-operations' : 'releases'}" ] || exit 65
if mkdir "$nexus_deploy_lock" 2>/dev/null; then
  printf '%s\\n' ${shellQuote(lockOwner(release))} > "$nexus_deploy_lock/owner"
${transferFrom ? `elif [ -f "$nexus_deploy_lock/owner" ] && [ "$(cat "$nexus_deploy_lock/owner")" = ${shellQuote(lockOwner(transferFrom))} ]; then
  printf '%s\\n' ${shellQuote(lockOwner(release))} > "$nexus_deploy_lock/owner.next"
  mv "$nexus_deploy_lock/owner.next" "$nexus_deploy_lock/owner"` : ''}
else echo 'another release holds the remote lock' >&2; exit 67; fi
nexus_deploy_operation=${shellQuote(operationDirectory(release))}
[ ! -e "$nexus_deploy_operation" ] || { echo 'release directory already exists' >&2; exit 65; }
mkdir "$nexus_deploy_operation"
mkdir -p "$nexus_deploy_operation/.nexus-state/done" "$nexus_deploy_operation/.nexus-state/running" "$nexus_deploy_operation/.nexus-state/failed"
printf '%s\\n' ${shellQuote(JSON.stringify(releaseMetadata(release)))} > "$nexus_deploy_operation/.nexus-release.json"
printf '%s\\n' ${shellQuote(release.previewHash!)} > "$nexus_deploy_operation/.nexus-state/done/connect"
${release.kind === 'release' ? [
    ...[...new Set(release.artifacts.map(file => dirname(file.path).replaceAll('\\', '/')))].filter(path => path !== '.').map(path => `mkdir -p ${shellQuote(operationDirectory(release) + '/' + path)}`),
    `printf '%s\\n' ${shellQuote(release.artifacts.map(file => `${file.sha256}  ${file.path}`).join('\n'))} > "$nexus_deploy_operation/.nexus-sha256"`,
  ].join('\n') : ''}
`;
  return sshCommand(release.target.config, script, platform);
}

/** Explicit source files only. Directory batches preserve the preview's relative file names. */
export function uploadCommands(release: DeploymentRelease, platform = process.platform): string[] {
  const groups = new Map<string, string[]>();
  for (const file of release.artifacts) { const parent = dirname(file.path).replaceAll('\\', '/');
    const files = groups.get(parent) ?? []; files.push('./' + file.path); groups.set(parent, files); }
  const commands: string[] = [];
  for (const [parent, files] of groups) for (let offset = 0; offset < files.length; offset += 30) commands.push(localArgv(['scp',
    ...sshArgs(release.target.config, true), ...files.slice(offset, offset + 30), `${destination(release.target.config)}:${operationDirectory(release)}/${parent === '.' ? '' : parent + '/'}`], platform));
  return commands;
}

export function remoteStepCommand(release: DeploymentRelease, name: DeploymentStepName, command: string, platform = process.platform): string {
  const env = `NEXUS_REMOTE_ROOT=${shellQuote(release.target.config.remoteRoot)} NEXUS_RELEASE_DIR=${shellQuote(applicationDirectory(release))} NEXUS_PREVIOUS_DIR=${shellQuote(release.expectedCurrent ? `${release.target.config.remoteRoot}/releases/${release.expectedCurrent.releaseId}` : '')}`;
  const stateGuard = ['start', 'health'].includes(name) ? `${metadataRead}\n[ "$nexus_deploy_active" = ${shellQuote(JSON.stringify(release.rollbackTarget ?? releaseMetadata(release)))} ] || exit 66\n` : expectedActive(release);
  const script = boundScript(release) + stateGuard + `
nexus_deploy_step=${shellQuote(name)}
[ ! -e "$nexus_deploy_state/done/$nexus_deploy_step" ] && [ ! -e "$nexus_deploy_state/running/$nexus_deploy_step" ] || { echo 'step already executed or unconfirmed' >&2; exit 68; }
nexus_deploy_ticks=$(awk '{print $22}' /proc/$$/stat)
printf '%s:%s\\n' "$$" "$nexus_deploy_ticks" > "$nexus_deploy_state/running/$nexus_deploy_step"
if (cd "$nexus_deploy_application" && ${env} sh -c ${shellQuote(command)}); then
  printf '%s\\n' ${shellQuote(release.previewHash!)} > "$nexus_deploy_state/done/$nexus_deploy_step"
  rm -f "$nexus_deploy_state/failed/$nexus_deploy_step" "$nexus_deploy_state/running/$nexus_deploy_step"
else
  nexus_deploy_exit=$?
  printf '%s\\n' "$nexus_deploy_exit" > "$nexus_deploy_state/failed/$nexus_deploy_step"
  rm -f "$nexus_deploy_state/running/$nexus_deploy_step"
  exit "$nexus_deploy_exit"
fi
`;
  return sshCommand(release.target.config, script, platform);
}
export function checksumCommand(release: DeploymentRelease, platform = process.platform): string {
  const desired = release.rollbackTarget ?? releaseMetadata(release);
  const body = `set -eu\n[ "$(cat .nexus-release.json)" = ${shellQuote(JSON.stringify(desired))} ] || exit 65\n[ "$(cat .nexus-sha256)" = ${shellQuote(release.artifacts.map(file => `${file.sha256}  ${file.path}`).join('\n'))} ] || exit 65\nsha256sum -c .nexus-sha256\n`
    + release.artifacts.map(file => `chmod ${file.mode} ${shellQuote(file.path)}`).join('\n');
  return remoteStepCommand(release, 'checksum', body, platform);
}
export function activateCommand(release: DeploymentRelease, platform = process.platform): string {
  const root = release.target.config.remoteRoot;
  return remoteStepCommand(release, 'activate', `set -eu\nnexus_deploy_next=${shellQuote(root + '/current.next.' + release.id)}
[ ! -e "$nexus_deploy_next" ] && [ ! -L "$nexus_deploy_next" ] || exit 65
ln -s ${shellQuote(applicationDirectory(release))} "$nexus_deploy_next"
mv -Tf "$nexus_deploy_next" ${shellQuote(root + '/current')}`, platform);
}
export function unlockCommand(release: DeploymentRelease, platform = process.platform): string {
  const script = boundScript(release) + `
[ ! -e "$nexus_deploy_state/running/health" ] || exit 68
printf '%s\\n' ${shellQuote(release.previewHash!)} > "$nexus_deploy_state/done/unlock"
rm "$nexus_deploy_lock/owner"
rmdir "$nexus_deploy_lock"
`;
  return sshCommand(release.target.config, script, platform);
}
export function abandonCommand(release: DeploymentRelease, platform = process.platform): string {
  const script = rootScript(release.target.config) + metadataRead + `
[ "$nexus_deploy_active" != ${shellQuote(JSON.stringify(release.rollbackTarget ?? releaseMetadata(release)))} ] || { echo 'cannot abandon the active application' >&2; exit 69; }
[ -f "$nexus_deploy_lock/owner" ] && [ "$(cat "$nexus_deploy_lock/owner")" = ${shellQuote(lockOwner(release))} ] || exit 67
rm "$nexus_deploy_lock/owner"
rmdir "$nexus_deploy_lock"
`;
  return sshCommand(release.target.config, script, platform);
}
export function healthCommand(target: DeploymentTarget, active: RemoteReleaseMetadata, platform = process.platform): string {
  const script = rootScript(target.config) + metadataRead + `
[ "$nexus_deploy_active" = ${shellQuote(JSON.stringify(active))} ] || exit 66
cd ${shellQuote(target.config.remoteRoot + '/releases/' + active.releaseId)}
NEXUS_REMOTE_ROOT=${shellQuote(target.config.remoteRoot)} NEXUS_RELEASE_DIR=${shellQuote(target.config.remoteRoot + '/releases/' + active.releaseId)} sh -c ${shellQuote(target.config.healthCommand)}
${metadataRead}
[ "$nexus_deploy_active" = ${shellQuote(JSON.stringify(active))} ] || exit 66
`;
  return sshCommand(target.config, script, platform);
}
