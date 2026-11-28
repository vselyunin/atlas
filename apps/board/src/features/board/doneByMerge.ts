import type { SessionSummary, Task } from '@atlas/contracts';

/**
 * Whether a project whose tasks reach Done only by a merge lets this task into Done: a task
 * already there may be reordered, and a task whose pull request was merged may go back.
 */
export function mayEnterDone(task: Task, summary: SessionSummary | undefined): boolean {
  return task.status === 'done' || summary?.pullRequest?.state === 'merged';
}
