import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Session } from '@deepseek-ai/dsh-session';
import type { CoderBrief } from './brief.js';
import type { TaskRecord } from './types.js';
import type { TaskActionInput, TaskActionResult, TaskControlsView } from './controls.js';
import type { NativeGoalState } from './native-goal.js';

/** Backend-only access to authoritative tasks and the same directory checks used at dispatch. */
export interface CoderTasksService {
  list(): TaskRecord[];
  get(id: string): TaskRecord | undefined;
  scope(session: Session): Promise<{ workspace: string; roots: string[] }>;
  brief(task: TaskRecord): CoderBrief | undefined;
  controls(task: TaskRecord, goal: NativeGoalState): TaskControlsView;
  action(input: TaskActionInput): Promise<TaskActionResult>;
  withProject<T>(agent: Agent, cwd: string, signal: AbortSignal, run: () => Promise<T>): Promise<T>;
}
