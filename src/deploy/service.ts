import type { DeploymentActionResult, DeploymentRelease, DeploymentView } from './types.js';

/** Public service shape avoids exposing the implementation and recursive host Context. */
export interface DeploymentsService {
  active(): DeploymentRelease[];
  view(sourceTaskId: string, ownerSession: string): Promise<DeploymentView>;
  handle(method: string, payload: unknown): Promise<unknown>;
  action(payload: unknown): Promise<DeploymentActionResult>;
  receipt(payload: unknown): DeploymentActionResult;
}
