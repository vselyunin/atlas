import { randomUUID } from 'node:crypto';
import {
  PROTOCOL_VERSION,
  REPOSITORY_PUSH_CAPABILITY,
  isBaseBranchName,
  taskBranchName,
} from '@atlas/contracts';
import type {
  RepositoryPushResult,
  SessionWork,
  Task,
  TaskStatus,
  TaskWorkErrorCode,
} from '@atlas/contracts';
import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { ApiContext } from '../db/client.js';
import { projects, tasks, workers } from '../db/schema.js';
import type { AppFile } from '../github/app-file.js';
import { GitHubError } from '../github/client.js';
import type { GitHubClient, PullRequest } from '../github/client.js';
import type { CredentialBroker } from '../github/credentials.js';
import { storedLink } from '../github/links.js';
import type { StoredLink } from '../github/links.js';
import { ApiError } from '../http/errors.js';
import type { WorkView } from '../sessions/status.js';
import { moveTaskToDone } from '../tasks/service.js';
import type { WorkerRegistry } from '../workers/registry.js';
import { createdBaseBranch, recordCreatedBaseBranch } from './store.js';
import type { TaskWorkRow, TaskWorkStore } from './store.js';

export type PullTimers = { every(callback: () => void, ms: number): { clear(): void } };

// One tick does retries, lost pushes, the pull request steps still due and the merge poll.
export const PULL_TICK_MS = 60_000;
// A push without a result after this long is treated as lost. The Worker's Git limit is 5 minutes
// and the broker holds a push token for 6 (PUSH_HOLD_MS in github/credentials.ts).
export const PUSH_DEADLINE_MS = 7 * 60_000;
// The wait after the 1st, 2nd, ... consecutive failure of the push or of the pull request step;
// the last value repeats.
export const PUSH_BACKOFF_MS = [60_000, 120_000, 300_000, 900_000, 1_800_000];
// Poll rounds in a row in which an open pull request cannot be reached before it is `unreachable`.
export const UNREACHABLE_ROUNDS = 5;
// The part of the task description a pull request body carries.
export const DESCRIPTION_LIMIT = 60_000;
const TITLE_LIMIT = 256;

// The error codes of the pull request step; every other code is the push's (R7).
const PULL_REQUEST_ERRORS: ReadonlySet<TaskWorkErrorCode> = new Set<TaskWorkErrorCode>([
  'github_unavailable',
  'repository_not_accessible',
  'no_base_branch',
  'pull_request_rejected',
]);

// Which step failed with this code.
export function errorStage(code: TaskWorkErrorCode | null): 'push' | 'pull_request' | null {
  if (code === null) return null;
  return PULL_REQUEST_ERRORS.has(code) ? 'pull_request' : 'push';
}

// The pull request's title and body, from the task row only (decision 8).
export function pullRequestText(task: Pick<Task, 'id' | 'title' | 'description'>): {
  title: string;
  body: string;
} {
  const title = cut(task.title, TITLE_LIMIT);
  const signature = `Opened by Atlas for task ${task.id}.`;
  if (task.description === '') return { title, body: signature };
  const description =
    task.description.length > DESCRIPTION_LIMIT
      ? `${cut(task.description, DESCRIPTION_LIMIT)}\n\n(Atlas cut this description.)`
      : task.description;
  return { title, body: `${description}\n\n${signature}` };
}

// The first `limit` UTF-16 units, without a lone half of a surrogate pair at the end.
function cut(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const end = text.charCodeAt(limit - 1);
  return text.slice(0, end >= 0xd800 && end <= 0xdbff ? limit - 1 : limit);
}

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
  // Used by the pull request step and the merge poll; absent while sign-in is off.
  github?: { appFile: AppFile; client: GitHubClient };
  timers?: PullTimers;
  // Called after every change of a task's row (R6), and after a merged task moved to Done.
  onChange?: (taskId: string) => void;
  // Whether the task has a session that has not exited; without it no session locks a task.
  hasLiveProcess?: (taskId: string) => boolean;
};

export type TaskLock = 'session_live' | 'pull_request_open';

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

const NO_ERROR = {
  failures: 0,
  nextAttemptAt: null,
  errorCode: null,
  errorAt: null,
} satisfies Partial<TaskWorkRow>;

// A failed pull request step, with the code it stores.
class StepError extends Error {
  constructor(readonly code: TaskWorkErrorCode) {
    super(code);
  }
}

type GitHubAccess = NonNullable<TaskPullRequestsOptions['github']>;
type Outcome = { pull: PullRequest } | { code: TaskWorkErrorCode };

// Pushes the work each task reports, one push at a time per project, and retries failed and lost
// pushes on a timer. After each successful push it opens or adopts the task's pull request with
// the API's own token, and the timer polls open pull requests for a merge. The push itself runs on
// the Worker; this class keeps the `task_work` rows and never touches the project's state or its
// operations. The only task change it makes is the move of a merged task into Done.
export class TaskPullRequests {
  private readonly timers: PullTimers;
  private timer: { clear(): void } | undefined;
  private closed = false;
  // Pull request steps in flight, one per task, and the tasks asked for again meanwhile.
  private readonly steps = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();
  // The wait of a pull request step that failed while a push failure is stored: the row's
  // back-off columns belong to that push, so this one is kept in memory, per task.
  private readonly stepWaits = new Map<string, { failures: number; nextAttemptAt: number }>();
  // The merge poll round running, and at most one waiting behind it.
  private round: Promise<void> | undefined;
  private queuedRound: Promise<void> | undefined;

  constructor(private readonly options: TaskPullRequestsOptions) {
    this.timers = options.timers ?? realTimers;
  }

  // The project's link and Worker when the project is local, ready, linked and its Worker has
  // REPOSITORY_PUSH_CAPABILITY; otherwise null. Always null while sign-in is off: without GitHub
  // there are no pushes, no lock and no move into Done by a merge.
  enabledFor(projectId: string): EnabledProject | null {
    if (!this.options.github) return null;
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

  // What the task has pushed and opened, for its status; undefined unless its project is
  // `enabledFor`. A task that has reported nothing gets an empty view.
  view(taskId: string): WorkView | undefined {
    const task = this.options.context.db
      .select({ projectId: tasks.projectId, status: tasks.status, updatedAt: tasks.updatedAt })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .get();
    if (!task) return undefined;
    const enabled = this.enabledFor(task.projectId);
    if (!enabled) return undefined;
    const row = this.rowFor(taskId, enabled);
    const locked = task.status === 'working' && this.lockIn(taskId, row) !== null;
    if (!row) {
      return {
        pending: false,
        errorCode: null,
        errorStage: null,
        pullRequest: null,
        committed: false,
        since: task.updatedAt,
        locked,
      };
    }
    const { prNumber, prUrl, prState } = row;
    const created = createdBaseBranch(this.options.context, taskId, row.repositoryId);
    return {
      ...(created === undefined ? {} : { createdBaseBranch: created }),
      pending: row.pendingCommandId !== null || wantsPush(row) || needsPullRequest(row),
      errorCode: row.errorCode,
      errorStage: errorStage(row.errorCode),
      pullRequest:
        prNumber !== null && prUrl !== null && prState !== null
          ? { number: prNumber, url: prUrl, state: prState }
          : null,
      committed: row.reportedAhead > 0 || row.pushedHead !== null,
      since: row.updatedAt,
      locked,
    };
  }

  // Why a task in Working of an enabled project may not leave it, or null.
  lockOf(task: Pick<Task, 'id' | 'projectId' | 'status'>): TaskLock | null {
    if (task.status !== 'working') return null;
    const enabled = this.enabledFor(task.projectId);
    if (!enabled) return null;
    return this.lockIn(task.id, this.rowFor(task.id, enabled));
  }

  // Refuses a change of column the lock forbids; only Atlas moves a task into Done, after its
  // pull request was merged, except that a task with a merged pull request that was moved out of
  // Done may be moved back while it has no commit newer than that pull request. Called by
  // `moveTask` inside its transaction.
  guardMove(task: Pick<Task, 'id' | 'projectId' | 'status'>, status: TaskStatus): void {
    if (status === task.status) return;
    const enabled = this.enabledFor(task.projectId);
    if (!enabled) return;
    if (status === 'done' && !mergedAndCurrent(this.rowFor(task.id, enabled))) {
      throw new ApiError(
        403,
        'task_locked',
        'This task reaches Done when its pull request is merged',
      );
    }
    if (task.status !== 'working') return;
    const lock = this.lockIn(task.id, this.rowFor(task.id, enabled));
    if (lock === 'session_live') {
      throw new ApiError(403, 'task_locked', 'Stop the session before moving this task');
    }
    if (lock === 'pull_request_open') {
      throw new ApiError(
        403,
        'task_locked',
        'Close or merge the pull request before moving this task',
      );
    }
  }

  private lockIn(taskId: string, row: TaskWorkRow | undefined): TaskLock | null {
    if (this.options.hasLiveProcess?.(taskId)) return 'session_live';
    if (row?.prState === 'open') return 'pull_request_open';
    return null;
  }

  // The task's row for the project's current link; a row of an earlier link counts as none.
  private rowFor(taskId: string, enabled: EnabledProject): TaskWorkRow | undefined {
    const row = this.options.store.get(taskId);
    return row?.repositoryId === enabled.link.repositoryId ? row : undefined;
  }

  // `sessionId` is the task ID. The same report may arrive again, and after the session's exit.
  onWork(workerId: string, payload: SessionWork['payload']): void {
    if (this.closed) return;
    const taskId = payload.sessionId;
    const projectId = this.projectOf(taskId);
    if (projectId === null) return;
    const enabled = this.enabledFor(projectId);
    if (!enabled || enabled.workerId !== workerId) return;
    const before = this.current(taskId, enabled.link.repositoryId);
    // The Worker could not read the branch's commit this time, for example because its copy
    // into the project's store failed. That does not say the push is no longer wanted: a stored
    // push failure stays, with the commit it is for, until a report names a commit.
    if (
      payload.head === null &&
      before !== undefined &&
      before.reportedHead !== null &&
      errorStage(before.errorCode) === 'push'
    ) {
      return;
    }
    let row = this.options.store.upsert(taskId, enabled.link.repositoryId, {
      reportedHead: payload.head,
      reportedAhead: payload.ahead,
    });
    if (row.pendingCommandId === null && heldStage(row) === 'push') {
      if (!wantsPush(row)) {
        // Nothing to push any more: a failed or held push no longer applies.
        row = this.options.store.upsert(taskId, row.repositoryId, NO_ERROR);
      } else if (row.errorCode === null && before?.reportedHead !== payload.head) {
        // The new commit a `head_moved` push waited for: it goes out without the wait.
        row = this.options.store.upsert(taskId, row.repositoryId, NO_ERROR);
      }
    }
    const started =
      this.options.store.pendingInProject(projectId).length === 0 &&
      this.startIfDue(row, projectId, enabled);
    // A started push has told the Board already.
    if (!started) this.changed(taskId);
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
      if (payload.createdBaseBranch !== undefined) {
        recordCreatedBaseBranch(
          this.options.context,
          row.taskId,
          row.repositoryId,
          payload.createdBaseBranch,
        );
      }
      store.upsert(row.taskId, row.repositoryId, {
        ...NO_PENDING,
        pushedHead: payload.head,
        ...NO_ERROR,
        lostHead: null,
      });
      // A new commit is on GitHub: its pull request step does not wait for an older one's.
      this.stepWaits.delete(row.taskId);
      this.requestPullRequest(row.taskId);
    } else if (payload.code === 'head_moved') {
      // Not shown as a failure: the next report carries the new commit and is pushed at once. Until
      // it comes, the push waits as after a failure instead of going out again on every tick.
      // A newer commit reported while the push was pending goes out at once, also past an
      // earlier `head_moved` wait; a stored failure keeps its own back-off.
      const newer = row.reportedHead !== row.pendingHead && wantsPush(row);
      const wait = newer ? (row.errorCode === null ? NO_ERROR : {}) : this.pushWait(row);
      store.upsert(row.taskId, row.repositoryId, { ...NO_PENDING, ...wait });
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
    this.changed(row.taskId);
    const projectId = this.projectOf(row.taskId);
    if (projectId !== null) this.startNextIn(projectId);
  }

  // Clears pushes past their deadline, then starts the pushes that are due, one per project, and
  // the pull request steps still due. The push part runs before anything is awaited. The returned
  // promise settles when this tick's merge poll round has run; an error rejects it.
  async tick(): Promise<void> {
    if (this.closed) return;
    const now = this.now();
    for (const row of this.options.store.pending()) {
      if (row.pendingDeadline !== null && Date.parse(row.pendingDeadline) > now) continue;
      if (row.pendingCommandId) void this.options.broker.release(row.pendingCommandId);
      this.options.store.upsert(row.taskId, row.repositoryId, {
        ...NO_PENDING,
        lostHead: row.pendingHead,
        ...this.failure(row, 'push_lost'),
      });
      this.changed(row.taskId);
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
    for (const row of this.options.store.needingWork()) {
      if (needsPullRequest(row)) this.requestPullRequest(row.taskId);
    }
    await this.poll();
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
    if (!this.due(row, 'push')) return false;
    const { registry, broker, store } = this.options;
    const socket = registry.socketOf(enabled.workerId);
    if (!socket || !registry.isOnline(enabled.workerId)) return false;
    const commandId = randomUUID();
    // The lease is the commit this API last pushed; once, after a lost push was followed by a
    // refused lease, the lost commit (decision 10), which is then cleared (R5).
    const useLost = row.errorCode === 'remote_changed' && row.lostHead !== null;
    // Without an open pull request a refused lease is not offered again: GitHub may have deleted
    // the branch after a merge or a close, which Git refuses as a stale lease on every try. A push
    // without a lease only creates the branch or moves it forward, so it overwrites nothing; a
    // diverged branch is refused again as `remote_changed`, with the growing back-off.
    const plain = !useLost && row.errorCode === 'remote_changed' && row.prState !== 'open';
    const lastPushedHead = useLost ? row.lostHead : plain ? null : row.pushedHead;
    // The host may have no base branch yet when nothing was pushed for the task, or when it just
    // refused the pull request's base: the Worker then creates it if it is missing.
    const { defaultBranch } = enabled.link;
    const baseBranch =
      (row.pushedHead === null || row.errorCode === 'no_base_branch') &&
      isBaseBranchName(defaultBranch)
        ? defaultBranch
        : undefined;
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
        ...(baseBranch === undefined ? {} : { baseBranch }),
      },
    });
    if (sent) {
      this.changed(row.taskId);
      return true;
    }
    // The connection closed in between: nothing was sent, so nothing is pending.
    void broker.release(commandId);
    store.upsert(row.taskId, row.repositoryId, {
      ...NO_PENDING,
      ...(useLost ? { lostHead: row.lostHead } : {}),
    });
    this.changed(row.taskId);
    return false;
  }

  // The columns a failed push or pull request step writes: the code, its time and the back-off.
  // Failures are counted in a row per step: a failure of the other step starts the count again.
  private failure(row: TaskWorkRow, code: TaskWorkErrorCode): Partial<TaskWorkRow> {
    const now = this.now();
    return {
      errorCode: code,
      errorAt: new Date(now).toISOString(),
      ...this.backOff(row, errorStage(code), now),
    };
  }

  // The wait after a `head_moved` push, which is not shown as a failure: the error columns stay
  // as they are. While the pull request step's failure is stored, that wait is left alone.
  private pushWait(row: TaskWorkRow): Partial<TaskWorkRow> {
    if (errorStage(row.errorCode) === 'pull_request') return {};
    return this.backOff(row, 'push', this.now());
  }

  private backOff(
    row: TaskWorkRow,
    stage: 'push' | 'pull_request' | null,
    now: number,
  ): Pick<TaskWorkRow, 'failures' | 'nextAttemptAt'> {
    const failures = heldStage(row) === stage ? row.failures : 0;
    const wait = PUSH_BACKOFF_MS[Math.min(failures, PUSH_BACKOFF_MS.length - 1)] ?? 0;
    return { failures: failures + 1, nextAttemptAt: new Date(now + wait).toISOString() };
  }

  // Whether the step may run now: only a failure or wait of the same step holds it back.
  private due(row: TaskWorkRow, stage: 'push' | 'pull_request'): boolean {
    if (row.nextAttemptAt === null || heldStage(row) !== stage) return true;
    return Date.parse(row.nextAttemptAt) <= this.now();
  }

  // Runs the pull request step for the task, unless one is already running for it; then that one
  // runs once more when it ends.
  private requestPullRequest(taskId: string): void {
    if (this.closed || !this.options.github) return;
    if (this.steps.has(taskId)) {
      this.again.add(taskId);
      return;
    }
    const run = async () => {
      do {
        this.again.delete(taskId);
        await this.pullRequestStep(taskId);
      } while (this.again.has(taskId) && !this.closed);
    };
    this.steps.set(
      taskId,
      run()
        .catch(() => this.unexpected())
        .finally(() => this.steps.delete(taskId)),
    );
  }

  // Opens or adopts the pull request for the task's pushed commit. Nothing from the agent is
  // sent: the text comes from the task row.
  private async pullRequestStep(taskId: string): Promise<void> {
    const { github } = this.options;
    if (this.closed || !github) return;
    const projectId = this.projectOf(taskId);
    const enabled = projectId === null ? null : this.enabledFor(projectId);
    const row = enabled ? this.current(taskId, enabled.link.repositoryId) : undefined;
    // The step's own wait holds only beside the push failure it was started for.
    if (!row || !needsPullRequest(row) || errorStage(row.errorCode) !== 'push' || !wantsPush(row)) {
      this.stepWaits.delete(taskId);
    }
    if (!enabled || !row || !needsPullRequest(row)) return;
    if (!this.due(row, 'pull_request')) return;
    const held = this.stepWaits.get(taskId);
    if (held && held.nextAttemptAt > this.now()) return;
    const task = this.options.context.db
      .select({ id: tasks.id, title: tasks.title, description: tasks.description })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .get();
    if (!task) return;

    let outcome: Outcome;
    try {
      outcome = await this.openOrAdopt(github, enabled.link, task, row.prNumber);
    } catch (error) {
      outcome = { code: this.stepCode(error) };
    }
    if (this.closed) return;
    const { store } = this.options;
    const latest = store.get(taskId);
    // Relinked meanwhile: the row was reset and this result is for the old repository.
    if (!latest || latest.repositoryId !== row.repositoryId) {
      this.stepWaits.delete(taskId);
      return;
    }
    if ('pull' in outcome) {
      this.stepWaits.delete(taskId);
      store.upsert(taskId, latest.repositoryId, {
        prNumber: outcome.pull.number,
        prUrl: outcome.pull.url,
        prState: 'open',
        prHead: row.pushedHead,
        unreachableRounds: 0,
        // A push failure or wait written meanwhile stays.
        ...(heldStage(latest) === 'push' ? {} : NO_ERROR),
      });
    } else {
      this.options.log.info({ taskId, code: outcome.code }, 'A task pull request step failed');
      // A stored push failure stays while that push is still wanted: its code decides the next
      // push's lease (`remote_changed`). The step runs again after its own growing wait.
      if (errorStage(latest.errorCode) === 'push' && wantsPush(latest)) {
        const failures = this.stepWaits.get(taskId)?.failures ?? 0;
        const wait = PUSH_BACKOFF_MS[Math.min(failures, PUSH_BACKOFF_MS.length - 1)] ?? 0;
        this.stepWaits.set(taskId, {
          failures: failures + 1,
          nextAttemptAt: this.now() + wait,
        });
        return;
      }
      this.stepWaits.delete(taskId);
      store.upsert(taskId, latest.repositoryId, this.failure(latest, outcome.code));
    }
    this.changed(taskId);
  }

  // Reads the row's pull request, if any; when there is none, or it is closed or merged, opens
  // one, or adopts the open one GitHub names for the branch.
  private openOrAdopt(
    github: GitHubAccess,
    link: StoredLink,
    task: Pick<Task, 'id' | 'title' | 'description'>,
    prNumber: number | null,
  ): Promise<Outcome> {
    return this.withToken(github, link.repositoryId, 'write', async (token, fullName) => {
      const { client } = github;
      if (prNumber !== null) {
        const known = await client.getPullRequest(token, fullName, prNumber);
        if (known?.state === 'open') return { pull: known };
      }
      const head = taskBranchName(task.id);
      const created = await client.createPullRequest(token, fullName, {
        ...pullRequestText(task),
        head,
        base: link.defaultBranch,
      });
      if ('created' in created) return { pull: created.created };
      if ('exists' in created) {
        const found = await client.findOpenPullRequest(token, fullName, head);
        return found ? { pull: found } : { code: 'pull_request_rejected' };
      }
      return { code: created.invalid === 'base' ? 'no_base_branch' : 'pull_request_rejected' };
    });
  }

  // Runs `use` with an installation token limited to the repository and to Pull requests at the
  // given level, and the repository's current name. The token is revoked afterwards.
  private async withToken<T>(
    github: GitHubAccess,
    repositoryId: number,
    level: 'read' | 'write',
    use: (token: string, fullName: string) => Promise<T>,
  ): Promise<T> {
    let secrets: ReturnType<AppFile['read']>;
    try {
      secrets = github.appFile.read();
    } catch {
      throw new StepError('github_unavailable');
    }
    if (!secrets) throw new StepError('github_unavailable');
    const found = await github.client.getRepositoryById(secrets, repositoryId);
    if (!found) throw new StepError('repository_not_accessible');
    const minted = await github.client.mintToken(secrets, {
      installationId: found.installationId,
      repositoryId,
      permissions: { pull_requests: level },
    });
    try {
      return await use(minted.token, found.repository.fullName);
    } finally {
      // revokeToken never throws; a token it cannot revoke expires within an hour.
      if (!(await github.client.revokeToken(minted.token))) {
        this.options.log.warn('GitHub did not confirm a pull request token revocation');
      }
    }
  }

  // The stored code for a failed pull request step.
  private stepCode(error: unknown): TaskWorkErrorCode {
    if (error instanceof StepError) return error.code;
    if (error instanceof GitHubError) {
      return cannotReach(error) ? 'repository_not_accessible' : 'github_unavailable';
    }
    this.unexpected();
    return 'github_unavailable';
  }

  // Runs a merge poll round now, or once after the running one; a tick while one is already
  // waiting adds none.
  private poll(): Promise<void> {
    if (!this.options.github) return Promise.resolve();
    if (this.queuedRound) return this.queuedRound;
    if (!this.round) {
      this.round = this.pollRound().finally(() => (this.round = undefined));
      return this.round;
    }
    this.queuedRound = this.round.then(() => {
      this.queuedRound = undefined;
      return this.poll();
    });
    return this.queuedRound;
  }

  // Reads every open and unreachable pull request once, with one Pull requests read token per
  // repository.
  private async pollRound(): Promise<void> {
    const { github } = this.options;
    if (this.closed || !github) return;
    try {
      const byRepository = new Map<number, TaskWorkRow[]>();
      for (const row of this.options.store.polledPullRequests()) {
        const projectId = this.projectOf(row.taskId);
        const link = projectId === null ? null : storedLink(this.options.context.db, projectId);
        if (!link) continue;
        if (link.repositoryId !== row.repositoryId) {
          // Resets the row and tells the Board.
          this.current(row.taskId, link.repositoryId);
          continue;
        }
        const rows = byRepository.get(row.repositoryId) ?? [];
        rows.push(row);
        byRepository.set(row.repositoryId, rows);
      }
      for (const [repositoryId, rows] of byRepository) {
        if (this.closed) return;
        await this.pollRepository(github, repositoryId, rows);
      }
    } catch {
      if (!this.closed) this.unexpected();
    }
  }

  private async pollRepository(github: GitHubAccess, repositoryId: number, rows: TaskWorkRow[]) {
    try {
      await this.withToken(github, repositoryId, 'read', async (token, fullName) => {
        for (const row of rows) {
          if (this.closed) return;
          if (row.prNumber === null) continue;
          let pull: PullRequest | null;
          try {
            pull = await github.client.getPullRequest(token, fullName, row.prNumber);
          } catch (error) {
            this.pollFailed(row, error);
            continue;
          }
          if (pull) this.seen(row, pull);
          else this.unreachable(row);
        }
      });
    } catch (error) {
      for (const row of rows) this.pollFailed(row, error);
    }
  }

  // Not found, unauthorised or not accessible counts as a round without reaching it; any other
  // error is logged and the next round tries again.
  private pollFailed(row: TaskWorkRow, error: unknown) {
    if (this.closed) return;
    if (
      (error instanceof StepError && error.code === 'repository_not_accessible') ||
      (error instanceof GitHubError && cannotReach(error))
    ) {
      this.unreachable(row);
      return;
    }
    if (!(error instanceof GitHubError) && !(error instanceof StepError)) {
      this.unexpected();
      return;
    }
    // The error itself is not logged: only its code.
    this.options.log.info(
      { taskId: row.taskId, code: error.code },
      'A task pull request could not be read',
    );
  }

  // The row as it is now, if it still names the open or unreachable pull request that was read.
  private stillPolled(row: TaskWorkRow): TaskWorkRow | null {
    if (this.closed) return null;
    const latest = this.options.store.get(row.taskId);
    if (
      !latest ||
      latest.repositoryId !== row.repositoryId ||
      latest.prNumber !== row.prNumber ||
      (latest.prState !== 'open' && latest.prState !== 'unreachable')
    ) {
      return null;
    }
    return latest;
  }

  // An unreachable pull request that GitHub answers for again takes the state GitHub reports.
  private seen(row: TaskWorkRow, pull: PullRequest) {
    const latest = this.stillPolled(row);
    if (!latest) return;
    const { store } = this.options;
    if (pull.merged) {
      // The move comes first: if it fails, the row still names an open pull request and the next
      // round tries again, and the round goes on with the other rows. A task already in Done is
      // left where it is.
      try {
        moveTaskToDone(this.options.context, row.taskId);
        store.upsert(row.taskId, latest.repositoryId, { prState: 'merged', unreachableRounds: 0 });
      } catch (error) {
        // Only the task and the error's code, if it has one: its message might quote data.
        const code = (error as { code?: unknown } | null)?.code;
        this.options.log.error(
          { taskId: row.taskId, ...(typeof code === 'string' ? { code } : {}) },
          'Unexpected task pull request error',
        );
        return;
      }
    } else if (pull.state === 'closed') {
      store.upsert(row.taskId, latest.repositoryId, { prState: 'closed', unreachableRounds: 0 });
    } else if (latest.prState === 'unreachable' || latest.unreachableRounds !== 0) {
      store.upsert(row.taskId, latest.repositoryId, { prState: 'open', unreachableRounds: 0 });
    } else {
      return;
    }
    this.changed(row.taskId);
  }

  // An unreachable pull request stays as it is until GitHub answers for it again.
  private unreachable(row: TaskWorkRow) {
    const latest = this.stillPolled(row);
    if (!latest || latest.prState === 'unreachable') return;
    const rounds = latest.unreachableRounds + 1;
    this.options.store.upsert(row.taskId, latest.repositoryId, {
      unreachableRounds: rounds,
      ...(rounds >= UNREACHABLE_ROUNDS ? { prState: 'unreachable' as const } : {}),
    });
    this.changed(row.taskId);
  }

  // Tells the Board; a failure there never undoes or stops the write before it.
  private changed(taskId: string) {
    try {
      this.options.onChange?.(taskId);
    } catch {
      this.options.log.error({ taskId }, 'Unexpected error showing a task status');
    }
  }

  private unexpected() {
    // The error is not logged: it might quote a response.
    this.options.log.error('Unexpected task pull request error');
  }

  // The task's row, reset first when the project was linked to another repository since.
  private current(taskId: string, repositoryId: number): TaskWorkRow | undefined {
    const row = this.options.store.get(taskId);
    if (!row || row.repositoryId === repositoryId) return row;
    if (row.pendingCommandId) void this.options.broker.release(row.pendingCommandId);
    const reset = this.options.store.upsert(taskId, repositoryId, RESET);
    this.changed(taskId);
    return reset;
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

// The step the row's back-off holds: the stored error's, or the push for a `head_moved` wait,
// which stores no error.
function heldStage(row: TaskWorkRow): 'push' | 'pull_request' | null {
  if (row.errorCode !== null) return errorStage(row.errorCode);
  return row.nextAttemptAt === null ? null : 'push';
}

// A pushed commit the pull request step has not yet succeeded for.
function needsPullRequest(row: TaskWorkRow): boolean {
  return row.pushedHead !== null && row.pushedHead !== row.prHead;
}

// The task's pull request is merged and nothing newer is reported, being pushed or waiting for
// its own pull request.
function mergedAndCurrent(row: TaskWorkRow | undefined): boolean {
  return (
    row?.prState === 'merged' &&
    row.pendingCommandId === null &&
    !wantsPush(row) &&
    !needsPullRequest(row)
  );
}

// GitHub says the repository or the pull request cannot be reached with the App: not found, no
// access or a token it refuses (a rate limit is not this).
function cannotReach(error: GitHubError): boolean {
  return error.code === 'not_found' || error.code === 'unauthorized';
}
