import { and, eq, getTableColumns, inArray, isNotNull, sql } from 'drizzle-orm';
import type { ApiContext } from '../db/client.js';
import { taskBaseBranches, taskWork, tasks } from '../db/schema.js';

export type TaskWorkRow = typeof taskWork.$inferSelect;

// The `task_work` table (and, below the class, `task_base_branches`) and nothing else: no GitHub,
// no sockets.
export class TaskWorkStore {
  constructor(private readonly context: ApiContext) {}

  get(taskId: string): TaskWorkRow | undefined {
    return this.context.db.select().from(taskWork).where(eq(taskWork.taskId, taskId)).get();
  }

  byPendingCommand(commandId: string): TaskWorkRow | undefined {
    return this.context.db
      .select()
      .from(taskWork)
      .where(eq(taskWork.pendingCommandId, commandId))
      .get();
  }

  // Creates the row or changes the given columns; `repositoryId` is always written. Columns not
  // named in `changes` keep their value. `taskId` and `updatedAt` in `changes` are ignored.
  upsert(taskId: string, repositoryId: number, changes: Partial<TaskWorkRow>): TaskWorkRow {
    const values = {
      ...changes,
      taskId: undefined,
      repositoryId,
      updatedAt: this.context.now(),
    };
    return this.context.db
      .insert(taskWork)
      .values({ ...values, taskId })
      .onConflictDoUpdate({ target: taskWork.taskId, set: values })
      .returning()
      .get();
  }

  // Every row with a push pending, in any project.
  pending(): TaskWorkRow[] {
    return this.context.db
      .select()
      .from(taskWork)
      .where(isNotNull(taskWork.pendingCommandId))
      .all();
  }

  pendingInProject(projectId: string): TaskWorkRow[] {
    return this.context.db
      .select(rowFields)
      .from(taskWork)
      .innerJoin(tasks, eq(tasks.id, taskWork.taskId))
      .where(and(eq(tasks.projectId, projectId), isNotNull(taskWork.pendingCommandId)))
      .all();
  }

  openPullRequests(): TaskWorkRow[] {
    return this.context.db.select().from(taskWork).where(eq(taskWork.prState, 'open')).all();
  }

  // The rows the merge poll reads: open pull requests, and unreachable ones, which GitHub may
  // answer for again.
  polledPullRequests(): TaskWorkRow[] {
    return this.context.db
      .select()
      .from(taskWork)
      .where(inArray(taskWork.prState, ['open', 'unreachable']))
      .all();
  }

  // No pending push, and either a reported commit that is ahead and not yet pushed, or a pushed
  // commit the pull request step has not yet succeeded for.
  needingWork(): TaskWorkRow[] {
    return this.context.db
      .select()
      .from(taskWork)
      .where(
        sql`${taskWork.pendingCommandId} IS NULL AND (
          (${taskWork.reportedHead} IS NOT NULL
            AND ${taskWork.reportedHead} IS NOT ${taskWork.pushedHead}
            AND ${taskWork.reportedAhead} > 0)
          OR (${taskWork.pushedHead} IS NOT NULL
            AND ${taskWork.pushedHead} IS NOT ${taskWork.prHead})
        )`,
      )
      .orderBy(taskWork.updatedAt, taskWork.taskId)
      .all();
  }
}

const rowFields = getTableColumns(taskWork);

// The `task_base_branches` table: which task's push created a repository's base branch.
export function recordCreatedBaseBranch(
  context: ApiContext,
  taskId: string,
  repositoryId: number,
  branch: string,
): void {
  const values = { repositoryId, branch, createdAt: context.now() };
  context.db
    .insert(taskBaseBranches)
    .values({ taskId, ...values })
    .onConflictDoUpdate({ target: taskBaseBranches.taskId, set: values })
    .run();
}

export function createdBaseBranch(
  context: ApiContext,
  taskId: string,
  repositoryId: number,
): string | undefined {
  const row = context.db
    .select()
    .from(taskBaseBranches)
    .where(eq(taskBaseBranches.taskId, taskId))
    .get();
  return row?.repositoryId === repositoryId ? row.branch : undefined;
}
