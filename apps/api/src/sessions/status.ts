import type {
  PullRequestSummary,
  SessionActivity,
  SessionActivityDetail,
  SessionSummary,
  TaskWorkErrorCode,
} from '@atlas/contracts';

export const WORKER_LOST_MESSAGE = 'The Worker restarted and the session was lost';

// What a task of a project with pushes enabled has pushed and opened (`pulls/service.ts`).
export interface WorkView {
  // A push is pending, a reported commit waits for its push, or a pushed one for its pull request.
  pending: boolean;
  errorCode: TaskWorkErrorCode | null;
  // The step the error code belongs to; one column holds both, so only the latest failure shows.
  errorStage: 'push' | 'pull_request' | null;
  pullRequest: PullRequestSummary | null;
  // The task branch has commits of its own, reported or pushed.
  committed: boolean;
  // When the task's row last changed.
  since: string;
  // The task may not leave its column (`TaskPullRequests.lockOf`).
  locked: boolean;
  // The base branch a push of this task created on GitHub.
  createdBaseBranch?: string;
}

export interface StatusInput {
  session?: {
    state: 'starting' | 'running' | 'exited';
    activity: SessionActivity | null;
    detail: SessionActivityDetail | null;
    exitCode: number | null;
    message: string | null;
    stopped: boolean;
    lost: boolean;
    since: string;
  };
  failedStart?: { message: string; since: string };
  workerOnline: boolean;
  hasCheckout: boolean;
  // Present only for a task of a project with pushes enabled.
  work?: WorkView;
}

// Derives the one status the Board shows for a task. The first matching rule wins. Without
// `work` it is the session's status alone.
export function summarize(input: StatusInput): SessionSummary {
  const { work } = input;
  if (!work) return summarizeSession(input);
  const summary = summarizeWork(input, work);
  return {
    ...summary,
    ...(work.pullRequest ? { pullRequest: work.pullRequest } : {}),
    ...(work.locked ? { locked: true as const } : {}),
    ...(work.createdBaseBranch === undefined ? {} : { createdBaseBranch: work.createdBaseBranch }),
  };
}

// The session's status, overruled by the task's push and pull request while no session needs
// attention first.
function summarizeWork(input: StatusInput, work: WorkView): SessionSummary {
  const { session, workerOnline } = input;
  const today = summarizeSession(input);
  if (today.reason === 'not_started') return today;
  const live = session !== undefined && session.state !== 'exited';
  // A live session that is offline, starting, busy, asking or failed shows first; only one that
  // ended its turn gives way.
  const idle = live && workerOnline && session.state === 'running' && session.activity === 'idle';
  if (live && !idle) return today;
  const of = (
    status: SessionSummary['status'],
    reason: SessionSummary['reason'],
    message: string | null = null,
  ): SessionSummary => ({
    status,
    reason,
    message,
    exitCode: session?.exitCode ?? null,
    since: session?.since ?? work.since,
  });
  if (work.errorCode !== null) {
    return of(
      'problem',
      work.errorStage === 'pull_request' ? 'pull_request_failed' : 'push_failed',
      work.errorCode,
    );
  }
  if (work.pending) return of('working', 'pushing');
  switch (work.pullRequest?.state) {
    case 'merged':
      return of('finished', 'pull_request_merged');
    case 'open':
      return of('finished', 'pull_request_open');
    case 'closed':
      return of('needs_input', 'pull_request_closed');
    case 'unreachable':
      return of('needs_input', 'pull_request_unreachable');
  }
  if (live && !work.committed) return of('needs_input', 'nothing_committed');
  return today;
}

function summarizeSession({
  session,
  failedStart,
  workerOnline,
  hasCheckout,
}: StatusInput): SessionSummary {
  // A refusal is recorded only after the last start, so it is newer than an ended session.
  if (failedStart && (!session || session.state === 'exited')) {
    return {
      status: 'problem',
      reason: 'not_started',
      message: failedStart.message,
      exitCode: null,
      since: failedStart.since,
    };
  }
  if (!session) {
    return {
      status: 'none',
      reason: hasCheckout ? 'none' : 'no_checkout',
      message: null,
      exitCode: null,
      since: null,
    };
  }
  const { exitCode, since } = session;
  const of = (
    status: SessionSummary['status'],
    reason: SessionSummary['reason'],
    message: string | null = null,
  ): SessionSummary => ({ status, reason, message, exitCode, since });

  if (session.state === 'exited') {
    if (session.lost) return of('problem', 'worker_lost', WORKER_LOST_MESSAGE);
    if (session.stopped) return of('ended', 'stopped');
    if (exitCode === 0) return of('ended', 'exited', session.message);
    if (exitCode === null) return of('problem', 'start_failed', session.message);
    return of('problem', 'exit_error', session.message);
  }
  if (!workerOnline) return of('problem', 'worker_offline');
  if (session.state === 'starting') return of('working', 'starting');
  switch (session.activity) {
    case 'error':
      return of('problem', 'api_error', session.detail);
    case 'needs_input':
      return of('needs_input', session.detail === 'asked_in_text' ? 'asked_in_text' : 'dialog');
    case 'idle':
      return of('finished', session.detail === 'resumed' ? 'resumed' : 'finished');
    default:
      return of('working', 'working');
  }
}
