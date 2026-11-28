import { randomUUID } from 'node:crypto';
import { PROTOCOL_VERSION, REPOSITORY_PUSH_CAPABILITY, taskBranchName } from '@atlas/contracts';
import type { RepositoryPushResult, SessionWork, TaskWorkErrorCode } from '@atlas/contracts';
import { eq, isNotNull } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { ApiContext } from '../db/client.js';
import { projects, taskWork, tasks, workers } from '../db/schema.js';
import type { AppFile } from '../github/app-file.js';
import type { GitHubClient } from '../github/client.js';
import type { CredentialBroker } from '../github/credentials.js';
import { storedLink } from '../github/links.js';
import type { StoredLink } from '../github/links.js';
import type { WorkerRegistry } from '../workers/registry.js';
import type { TaskWorkRow, TaskWorkStore } from './store.js';

export type PullTimers = { every(callback: () => void, ms: number): { clear(): void } };

// One tick does retries and lost pushes (and, later, the pull request step and the merge poll).
export const PULL_TICK_MS = 60_000;
// A push without a result after this long is treated as lost. The Worker's Git limit is 5 minutes
// and the broker holds a push token for 6 (PUSH_HOLD_MS in github/credentials.ts).
export const PUSH_DEADLINE_MS = 7 * 60_000;
// The wait after the 1st, 2nd, ... consecutive failure; the last value repeats.
export const PUSH_BACKOFF_MS = [60_000, 120_000, 300_000, 900_000, 1_800_000];

const realTimers: PullTimers = {
  every(callback, ms) {
    const timer = setInterval(callback, ms);
    timer.unref();
    return { clear: () => clearInterval(timer) };
  },
};

export type TaskPullRequestsOptions = {
  context: ApiContext;
  store: TaskWorkStore;
  registry: WorkerRegistry;
  broker: CredentialBroker;
  log: FastifyBaseLogger;
  // Used by the pull request step.
  github?: { appFile: AppFile; client: GitHubClient };
  timers?: PullTimers;
};

export type EnabledProject = { link: StoredLink; workerId: string; relativePath: string };

// Every column back to its value for a task that has reported nothing (decision 15).
const RESET: Partial<TaskWorkRow> = {
  reportedHead: null,
  reportedAhead: 0,
  pushedHead: null,
  lostHead: null,
  pendingCommandId: null,
  pendingWorkerId: null,
  pendingHead: null,
  pendingDeadline: null,
  failures: 0,
  nextAttemptAt: null,
  errorCode: null,
  errorAt: null,
  prNumber: null,
  prUrl: null,
  prState: null,
  prHead: null,
  unreachableRounds: 0,
};

const NO_PENDING = {
  pendingCommandId: null,
  pendingWorkerId: null,
  pendingHead: null,
  pendingDeadline: null,
} satisfies Partial<TaskWorkRow>;

// Pushes the work each task reports, one push at a time per project, and retries failed and lost
// pushes on a timer. The push itself runs on the Worker; this class keeps the `task_work` rows and
// never touches the project's state or its operations.
export class TaskPullRequests {
  private readonly timers: PullTimers;
  private timer: { clear(): void } | undefined;
  private closed = false;

  constructor(private readonly options: TaskPullRequestsOptions) {
    this.timers = options.timers ?? realTimers;
  }

  // The project's link and Worker when the project is local, ready, linked and its Worker has
  // REPOSITORY_PUSH_CAPABILITY; otherwise null.
  enabledFor(projectId: string): EnabledProject | null {
    const { db } = this.options.context;
    const project = db
      .select({ state: projects.state, repository: projects.repository })
      .from(projects)
      .where(eq(projects.id, projectId))
      .get();
    if (!project || project.state !== 'ready' || project.repository.mode !== 'local') return null;
    const link = storedLink(db, projectId);
    if (!link) return null;
    const { workerId, relativePath } = project.repository;
    const worker = db
      .select({ capabilities: workers.capabilities })
      .from(workers)
      .where(eq(workers.id, workerId))
      .get();
    if (!worker?.capabilities.includes(REPOSITORY_PUSH_CAPABILITY)) return null;
    return { link, workerId, relativePath };
  }

  // `sessionId` is the task ID. The same report may arrive again, and after the session's exit.
  onWork(workerId: string, payload: SessionWork['payload']): void {
    if (this.closed) return;
    const projectId = this.projectOf(payload.sessionId);
    if (projectId === null) return;
    const enabled = this.enabledFor(projectId);
    if (!enabled || enabled.workerId !== workerId) return;
    this.current(payload.sessionId, enabled.link.repositoryId);
    const row = this.options.store.upsert(payload.sessionId, enabled.link.repositoryId, {
      reportedHead: payload.head,
      reportedAhead: payload.ahead,
    });
    if (this.options.store.pendingInProject(projectId).length > 0) return;
    this.startIfDue(row, projectId, enabled);
  }

  // Accepted only from the Worker the push was sent to, for the push still pending.
  onPushResult(workerId: string, message: RepositoryPushResult): void {
    if (this.closed) return;
    const { commandId, payload } = message;
    const row = this.options.store.byPendingCommand(commandId);
    if (!row || row.pendingWorkerId !== workerId) return;
    void this.options.broker.release(commandId);
    const { store } = this.options;
    if (payload.status === 'succeeded') {
      store.upsert(row.taskId, row.repositoryId, {
        ...NO_PENDING,
        pushedHead: payload.head,
        failures: 0,
        nextAttemptAt: null,
        errorCode: null,
        errorAt: null,
        lostHead: null,
      });
    } else if (payload.code === 'head_moved') {
      // Not a failure: the next report carries the new commit.
      store.upsert(row.taskId, row.repositoryId, NO_PENDING);
    } else {
      this.options.log.info(
        { taskId: row.taskId, commandId, code: payload.code },
        'A task push failed',
      );
      store.upsert(row.taskId, row.repositoryId, {
        ...NO_PENDING,
        ...this.failure(row, payload.code),
      });
    }
    const projectId = this.projectOf(row.taskId);
    if (projectId !== null) this.startNextIn(projectId);
  }

  // Clears pushes past their deadline, then starts the pushes that are due, one per project.
  // The push part runs before anything is awaited.
  tick(): Promise<void> {
    if (this.closed) return Promise.resolve();
    const now = this.now();
    const { db } = this.options.context;
    const pending = db.select().from(taskWork).where(isNotNull(taskWork.pendingCommandId)).all();
    for (const row of pending) {
      if (row.pendingDeadline !== null && Date.parse(row.pendingDeadline) > now) continue;
      if (row.pendingCommandId) void this.options.broker.release(row.pendingCommandId);
      this.options.store.upsert(row.taskId, row.repositoryId, {
        ...NO_PENDING,
        lostHead: row.pendingHead,
        ...this.failure(row, 'push_lost'),
      });
    }
    const busy = new Set<string>();
    for (const row of this.options.store.needingWork()) {
      if (!wantsPush(row)) continue;
      const projectId = this.projectOf(row.taskId);
      if (projectId === null || busy.has(projectId)) continue;
      if (this.options.store.pendingInProject(projectId).length > 0) {
        busy.add(projectId);
        continue;
      }
      const enabled = this.enabledFor(projectId);
      if (!enabled) continue;
      const current = this.current(row.taskId, enabled.link.repositoryId) ?? row;
      if (this.startIfDue(current, projectId, enabled)) busy.add(projectId);
    }
    return Promise.resolve();
  }

  start(): void {
    if (this.closed || this.timer) return;
    this.timer = this.timers.every(() => {
      this.tick().catch(() => {
        // The error is not logged: it might quote a response.
        this.options.log.error('Unexpected task pull request error');
      });
    }, PULL_TICK_MS);
  }

  close(): void {
    this.closed = true;
    this.timer?.clear();
    this.timer = undefined;
  }

  // Starts the first waiting push of the project, if none is pending there.
  private startNextIn(projectId: string) {
    if (this.options.store.pendingInProject(projectId).length > 0) return;
    const enabled = this.enabledFor(projectId);
    if (!enabled) return;
    for (const row of this.options.store.needingWork()) {
      if (!wantsPush(row) || this.projectOf(row.taskId) !== projectId) continue;
      const current = this.current(row.taskId, enabled.link.repositoryId) ?? row;
      if (this.startIfDue(current, projectId, enabled)) return;
    }
  }

  // Sends the push when the row's reported commit is due one. The caller has checked that no push
  // is pending in the project.
  private startIfDue(row: TaskWorkRow, projectId: string, enabled: EnabledProject): boolean {
    if (!wantsPush(row) || row.pendingCommandId !== null || row.reportedHead === null) return false;
    if (row.nextAttemptAt !== null && Date.parse(row.nextAttemptAt) > this.now()) return false;
    const { registry, broker, store } = this.options;
    const socket = registry.socketOf(enabled.workerId);
    if (!socket || !registry.isOnline(enabled.workerId)) return false;
    const commandId = randomUUID();
    // The lease is the commit this API last pushed; once, after a lost push was followed by a
    // refused lease, the lost commit (decision 10), which is then cleared (R5).
    const useLost = row.errorCode === 'remote_changed' && row.lostHead !== null;
    const lastPushedHead = useLost ? row.lostHead : row.pushedHead;
    store.upsert(row.taskId, row.repositoryId, {
      pendingCommandId: commandId,
      pendingWorkerId: enabled.workerId,
      pendingHead: row.reportedHead,
      pendingDeadline: new Date(this.now() + PUSH_DEADLINE_MS).toISOString(),
      ...(useLost ? { lostHead: null } : {}),
    });
    broker.noteDispatch(commandId, socket);
    const sent = registry.send(enabled.workerId, {
      protocolVersion: PROTOCOL_VERSION,
      messageId: randomUUID(),
      type: 'repository.push',
      commandId,
      payload: {
        projectId,
        relativePath: enabled.relativePath,
        branch: taskBranchName(row.taskId),
        expectedHead: row.reportedHead,
        lastPushedHead,
      },
    });
    if (sent) return true;
    // The connection closed in between: nothing was sent, so nothing is pending.
    void broker.release(commandId);
    store.upsert(row.taskId, row.repositoryId, {
      ...NO_PENDING,
      ...(useLost ? { lostHead: row.lostHead } : {}),
    });
    return false;
  }

  // The columns a failed push writes: the code, its time and the back-off.
  private failure(row: TaskWorkRow, code: TaskWorkErrorCode): Partial<TaskWorkRow> {
    const now = this.now();
    const wait = PUSH_BACKOFF_MS[Math.min(row.failures, PUSH_BACKOFF_MS.length - 1)] ?? 0;
    return {
      errorCode: code,
      errorAt: new Date(now).toISOString(),
      failures: row.failures + 1,
      nextAttemptAt: new Date(now + wait).toISOString(),
    };
  }

  // The task's row, reset first when the project was linked to another repository since.
  private current(taskId: string, repositoryId: number): TaskWorkRow | undefined {
    const row = this.options.store.get(taskId);
    if (!row || row.repositoryId === repositoryId) return row;
    if (row.pendingCommandId) void this.options.broker.release(row.pendingCommandId);
    return this.options.store.upsert(taskId, repositoryId, RESET);
  }

  private projectOf(taskId: string): string | null {
    const task = this.options.context.db
      .select({ projectId: tasks.projectId })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .get();
    return task?.projectId ?? null;
  }

  private now() {
    return Date.parse(this.options.context.now());
  }
}

// A reported commit that is ahead and not yet pushed (R4: rows that only need the pull request
// step are not pushed).
function wantsPush(row: TaskWorkRow): boolean {
  return row.reportedHead !== null && row.reportedHead !== row.pushedHead && row.reportedAhead > 0;
}
