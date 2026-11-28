import { createHash } from 'node:crypto';
import { relative } from 'node:path';
import { z } from 'zod';
import type { WorkTreeSnapshot } from './verify.js';

export const revisionSchema = z.object({ kind: z.enum(['git', 'walk']), cwd: z.string(), repositoryRoot: z.string().optional(),
  branch: z.string().optional(), head: z.string(), indexSha256: z.string().optional(), workingSha256: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/), capturedAt: z.number(), files: z.number().int().nonnegative(), dirtyPaths: z.array(z.string()).optional(),
});
export type RevisionEvidence = z.infer<typeof revisionSchema>;

/** Persist identity and paths, never file contents or a claim that every dirty file belongs to a task. */
export function revisionEvidence(snapshot: WorkTreeSnapshot, cwd: string): RevisionEvidence {
  const entries = [...snapshot.files].map(([path, value]) => [relative(snapshot.repositoryRoot ?? cwd, path), value]).sort(([a], [b]) => a!.localeCompare(b!));
  const workingSha256 = createHash('sha256').update(JSON.stringify(entries)).digest('hex');
  const identity = { kind: snapshot.kind, cwd, ...(snapshot.repositoryRoot ? { repositoryRoot: snapshot.repositoryRoot } : {}),
    ...(snapshot.branch !== undefined ? { branch: snapshot.branch } : {}), head: snapshot.head,
    ...(snapshot.indexSha256 ? { indexSha256: snapshot.indexSha256 } : {}), workingSha256 };
  return { ...identity, sha256: createHash('sha256').update(JSON.stringify(identity)).digest('hex'),
    capturedAt: Date.now(), files: snapshot.files.size, ...(snapshot.kind === 'git' ? { dirtyPaths: [...snapshot.files.keys()].sort() } : {}) };
}

export const sameRevision = (a: RevisionEvidence | undefined, b: RevisionEvidence | undefined) => !!a && !!b && a.sha256 === b.sha256;
