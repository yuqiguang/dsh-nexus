import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createGunzip } from 'node:zlib';
import type { HostPlatform, InstallProgress, ManagedLayout } from './install.js';
import { isManagedVersion } from './install-shared.js';

export const ANTIGRAVITY_RELEASES = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app';
const MAX_BYTES = 512 * 1024 * 1024;

export function antigravityPlatform(host: HostPlatform): string {
  const os = host.platform === 'win32' ? 'windows' : host.platform;
  const arch = host.arch === 'x64' ? 'amd64' : host.arch;
  if (!['linux', 'darwin', 'windows'].includes(os) || !['amd64', 'arm64'].includes(arch)) throw new Error('antigravity_platform_unsupported');
  return `${os}_${arch}${os === 'linux' && host.musl ? '_musl' : ''}`;
}

export function antigravityBinary(layout: ManagedLayout, host: HostPlatform): string {
  return join(layout.root, 'antigravity-bin', host.platform === 'win32' ? 'agy.exe' : 'agy');
}

export function antigravityManifest(value: unknown, version: string): { url: string; sha512: string } {
  const manifest = value as { version?: unknown; url?: unknown; sha512?: unknown } | null;
  if (!manifest || !isManagedVersion(manifest.version) || typeof manifest.url !== 'string'
    || typeof manifest.sha512 !== 'string' || !/^[a-f0-9]{128}$/i.test(manifest.sha512)) throw new Error('antigravity_manifest_invalid');
  const url = new URL(manifest.url);
  if (url.protocol !== 'https:' || url.hostname !== 'storage.googleapis.com' || url.port || url.username || url.password
    || url.search || url.hash || !url.pathname.startsWith('/antigravity-public/antigravity-cli/')
    || /(?:^|\/)\.\.(?:\/|$)/.test(decodeURIComponent(url.pathname))) throw new Error('antigravity_manifest_invalid');
  if (manifest.version !== version) throw new Error(`antigravity_version_unavailable: 官方当前版本为 ${manifest.version}，所选版本为 ${version}；请使用已安装的系统版本，或更新推荐版本。`);
  return { url: url.href, sha512: manifest.sha512.toLowerCase() };
}

/** Extract only the flat official executable. Archive paths never become filesystem paths. */
export async function extractAntigravity(archive: string, destination: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const file = await open(destination, 'wx', 0o700);
  const input = createReadStream(archive), unzip = createGunzip();
  const abort = () => { input.destroy(); unzip.destroy(new Error('install_timeout')); };
  signal.addEventListener('abort', abort, { once: true });
  input.on('error', error => unzip.destroy(error));
  input.pipe(unzip);
  let pending = Buffer.alloc(0), remaining = 0, padding = 0, writing = false, found = false, total = 0, ended = false;
  try {
    for await (const chunk of unzip) {
      signal.throwIfAborted();
      total += chunk.length;
      if (total > MAX_BYTES) throw new Error('antigravity_archive_too_large');
      pending = Buffer.concat([pending, chunk]);
      while (pending.length) {
        if (remaining) {
          const count = Math.min(remaining, pending.length);
          if (writing) {
            for (let offset = 0; offset < count;) {
              const result = await file.write(pending.subarray(offset, count));
              if (!result.bytesWritten) throw new Error('antigravity_binary_write_failed');
              offset += result.bytesWritten;
            }
          }
          remaining -= count; pending = pending.subarray(count);
          continue;
        }
        if (padding) { const count = Math.min(padding, pending.length); padding -= count; pending = pending.subarray(count); continue; }
        if (ended) { pending = Buffer.alloc(0); break; }
        if (pending.length < 512) break;
        const header = pending.subarray(0, 512); pending = pending.subarray(512);
        if (header.every(byte => byte === 0)) { ended = true; continue; }
        const rawSize = header.subarray(124, 136).toString('ascii').replace(/\0/g, '').trim();
        if (!/^[0-7]+$/.test(rawSize)) throw new Error('antigravity_archive_invalid');
        remaining = parseInt(rawSize, 8);
        if (!Number.isSafeInteger(remaining) || remaining > MAX_BYTES) throw new Error('antigravity_archive_invalid');
        padding = (512 - remaining % 512) % 512;
        const name = header.subarray(0, 100).toString('utf8').split('\0')[0]!.replace(/^\.\//, '');
        writing = ['antigravity', 'antigravity.exe', 'agy', 'agy.exe'].includes(name);
        if (writing) {
          if (found || ![0, 48].includes(header[156]!) || !remaining) throw new Error('antigravity_archive_invalid');
          found = true;
        }
      }
    }
    if (!found || remaining || padding || !ended) throw new Error('antigravity_archive_invalid');
  } finally { signal.removeEventListener('abort', abort); input.destroy(); unzip.destroy(); await file.close(); }
}

export interface AntigravityInstallOptions {
  fetch?: typeof fetch;
  probe(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ ok: boolean; output: string }>;
  now?: () => number;
}

/** Verify the official manifest's SHA-512 digest without executing the shell installer. */
export async function installAntigravity(layout: ManagedLayout, host: HostPlatform, version: string,
  progress: InstallProgress, signal: AbortSignal, options: AntigravityInstallOptions): Promise<void> {
  const get = options.fetch ?? fetch, now = options.now ?? Date.now;
  const platform = antigravityPlatform(host);
  const response = await get(`${ANTIGRAVITY_RELEASES}/manifests/${platform}.json`, { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]), redirect: 'error' });
  if (!response.ok) throw new Error(`antigravity_manifest_http_${response.status}`);
  const manifestText = await response.text();
  if (manifestText.length > 16_000) throw new Error('antigravity_manifest_invalid');
  const manifest = antigravityManifest(JSON.parse(manifestText), version);
  await mkdir(layout.root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(layout.root, '.antigravity-install-'));
  try {
    const archive = join(directory, 'payload'), staged = join(directory, host.platform === 'win32' ? 'agy.exe' : 'agy');
    progress.stage = 'downloading';
    progress.download = { package: `Antigravity CLI ${version}`, state: 'connecting', bytes: 0, bytesPerSecond: 0, attempt: 1, source: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/' };
    const download = await get(manifest.url, { signal, redirect: 'error' });
    if (!download.ok || !download.body) throw new Error(`antigravity_download_http_${download.status}`);
    const expectedSize = Number(download.headers.get('content-length'));
    if (expectedSize > MAX_BYTES) throw new Error('antigravity_archive_too_large');
    const digest = createHash('sha512'), file = await open(archive, 'wx', 0o600);
    let bytes = 0, lastAt = now(), lastBytes = 0;
    try {
      for await (const value of download.body) {
        signal.throwIfAborted();
        const chunk = Buffer.from(value); bytes += chunk.length;
        if (bytes > MAX_BYTES) throw new Error('antigravity_archive_too_large');
        digest.update(chunk);
        for (let offset = 0; offset < chunk.length;) {
          const result = await file.write(chunk.subarray(offset));
          if (!result.bytesWritten) throw new Error('antigravity_download_write_failed');
          offset += result.bytesWritten;
        }
        const at = now(), elapsed = Math.max(1, at - lastAt);
        if (elapsed >= 1000) {
          progress.download = { ...progress.download!, state: 'downloading', bytes, bytesPerSecond: (bytes - lastBytes) * 1000 / elapsed,
            ...(expectedSize > 0 ? { total: expectedSize } : {}) };
          progress.lastOutputAt = at; lastAt = at; lastBytes = bytes;
        }
      }
    } finally { await file.close(); }
    if (digest.digest('hex') !== manifest.sha512) throw new Error('antigravity_checksum_mismatch');
    progress.download = { ...progress.download!, state: 'verified', bytes, bytesPerSecond: 0 };
    progress.stage = 'verifying';
    if (manifest.url.endsWith('.tar.gz')) await extractAntigravity(archive, staged, signal);
    else await rename(archive, staged);
    await chmod(staged, 0o755);
    const result = await options.probe(staged, ['--version'], process.env);
    if (!result.ok || !new RegExp(`(?:^|\\s)v?${version.replaceAll('.', '\\.').replaceAll('-', '\\-')}(?:\\s|$)`).test(result.output.trim())) throw new Error('installed_version_mismatch');
    signal.throwIfAborted();
    const binary = antigravityBinary(layout, host);
    await mkdir(join(layout.root, 'antigravity-bin'), { recursive: true, mode: 0o700 });
    await rename(staged, binary);
  } finally { await rm(directory, { recursive: true, force: true }); }
}
