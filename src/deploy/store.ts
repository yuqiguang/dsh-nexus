import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain';
import { targetSchema, releaseSchema, onlineSchema, operationSchema, type DeploymentTarget, type DeploymentRelease,
  type DeploymentOnline, type DeploymentOperation } from './types.js';

export const deploymentDomain = defineDomain({ name: 'nexus_deployments', version: 1, layout: 'per-record', tables: {
  targets: domainTable<string, DeploymentTarget>(targetSchema), releases: domainTable<string, DeploymentRelease>(releaseSchema),
  online: domainTable<string, DeploymentOnline>(onlineSchema), operations: domainTable<string, DeploymentOperation>(operationSchema),
} });
export type DeploymentDomain = Domain<typeof deploymentDomain>;
export class DeploymentStore {
  constructor(private readonly domain: DeploymentDomain) {}
  static async open(opener: { open(spec: typeof deploymentDomain): Promise<DeploymentDomain> }) { return new DeploymentStore(await opener.open(deploymentDomain)); }
  targets(project: string) { return [...this.domain.table('targets').entries()].map(([, value]) => value).filter(value => value.project === project); }
  target(id: string) { return this.domain.table('targets').get(id); }
  putTarget(value: DeploymentTarget) { return this.domain.table('targets').put(value.id, value); }
  removeTarget(id: string) { return this.domain.table('targets').delete(id); }
  releases(project?: string) { return [...this.domain.table('releases').entries()].map(([, value]) => value).filter(value => !project || value.cwd === project).sort((a, b) => b.createdAt - a.createdAt); }
  release(id: string) { return this.domain.table('releases').get(id); }
  putRelease(value: DeploymentRelease) { return this.domain.table('releases').put(value.id, value); }
  update(id: string, change: (value: DeploymentRelease) => Partial<DeploymentRelease>) {
    return this.domain.table('releases').update(id, current => ({ ...current, ...change(current), revision: current.revision + 1, updatedAt: Date.now() }));
  }
  online(project: string) { const ids = new Set(this.targets(project).map(value => value.id)); return [...this.domain.table('online').entries()].map(([, value]) => value).filter(value => ids.has(value.targetId)); }
  putOnline(value: DeploymentOnline) { return this.domain.table('online').put(value.key, value); }
  operation(id: string) { return this.domain.table('operations').get(id); }
  operations(taskIds: ReadonlySet<string>) { return [...this.domain.table('operations').entries()].map(([, row]) => row)
    .filter(row => taskIds.has(row.sourceTaskId)).sort((a, b) => b.at - a.at).slice(0, 10); }
  putOperation(value: DeploymentOperation) { return this.domain.table('operations').put(value.requestId, value); }
  async markInterrupted() {
    for (const release of this.releases()) if (['preparing', 'publishing', 'rolling-back', 'reconciling'].includes(release.phase)) {
      await this.update(release.id, value => ({ phase: 'unconfirmed', message: 'DSH 已重启，上次操作未确认。先核对记录与线上状态，不自动重放。',
        steps: value.steps.map(step => step.state === 'running' ? { ...step, state: 'unknown', finishedAt: Date.now(), detail: '宿主已重启，未确认退出状态。' } : step) }));
    }
  }
  close() { return this.domain.close(); }
}
