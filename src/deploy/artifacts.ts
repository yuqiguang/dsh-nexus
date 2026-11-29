import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath, readdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { isInside, isProtectedPath } from '../coders/rules.js';
import { relativeArtifactPath, type ReleaseArtifact } from './types.js';

export const ARTIFACT_LIMITS = { files: 1000, bytes: 100 * 1024 * 1024 };
export const manifestHash = (files: readonly ReleaseArtifact[]) => createHash('sha256').update(JSON.stringify(files)).digest('hex');

/** Explicit paths only: no links, credential files, VCS state or implicit whole-project upload. */
export async function releaseArtifacts(project: string, selected: readonly string[], signal: AbortSignal): Promise<ReleaseArtifact[]> {
  const root = await realpath(project); const files = new Map<string, ReleaseArtifact>(); let bytes = 0, visited = 0;
  const walk = async (path: string): Promise<void> => {
    signal.throwIfAborted();
    const name = relative(root, path).replaceAll('\\', '/');
    if (++visited > 5000 || name.split('/').length > 30) throw new Error('产物目录层级或条目过多，请缩小产物清单。');
    if (!relativeArtifactPath.safeParse(name).success || name.split('/').some(part => /^(?:\.git|\.nexus.*|\.ssh|node_modules)$/.test(part))
      || isProtectedPath(path) || name.split('/').some(part => /^\.env(?:\.|$)/.test(part))) throw new Error(`部署产物不能包含配置、凭据、依赖或保留路径：${name}`);
    const before = await lstat(path);
    const real = await realpath(path);
    if (before.isSymbolicLink() || real !== path || !isInside(root, real)) throw new Error(`部署产物包含链接或越出项目：${name}`);
    if (before.isDirectory()) {
      for (const entry of (await readdir(path)).sort()) await walk(join(path, entry));
      return;
    }
    if (!before.isFile() || before.nlink !== 1) throw new Error(`部署产物须为普通文件，不能为硬链接或特殊文件：${name}`);
    if (files.has(name)) return;
    bytes += before.size;
    if (files.size >= ARTIFACT_LIMITS.files || bytes > ARTIFACT_LIMITS.bytes) throw new Error('产物超过第一版的 1000 文件或 100 MiB 上限，请缩小产物清单。');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
    const after = await lstat(path);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs
      || before.ctimeMs !== after.ctimeMs || after.isSymbolicLink() || after.nlink !== 1 || await realpath(path) !== real) throw new Error(`扫描时产物发生变化，请停止写入后重新准备：${name}`);
    files.set(name, { path: name, size: before.size, sha256: hash.digest('hex'), mode: before.mode & 0o100 ? '0755' : '0644' });
  };
  for (const selectedPath of selected) {
    const parsed = relativeArtifactPath.safeParse(selectedPath); if (!parsed.success) throw new Error('产物清单须为明确的项目相对路径。');
    const path = resolve(root, parsed.data); if (!isInside(root, path)) throw new Error('产物不能越出项目目录。');
    await walk(path);
  }
  if (!files.size) throw new Error('没有找到待发布产物，请先完成项目构建。');
  return [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
}
