import type { SessionStatus, SessionSummary, TaskWorkErrorCode } from '@atlas/contracts';

type StatusFields = Pick<SessionSummary, 'status' | 'reason' | 'message' | 'exitCode' | 'since'>;

const LABELS: Record<Exclude<SessionStatus, 'none'>, string> = {
  working: 'Agent working',
  needs_input: 'Agent needs you',
  finished: 'Agent finished',
  problem: 'Agent problem',
  ended: 'Session ended',
};

const WORK_ERRORS: Record<TaskWorkErrorCode, string> = {
  invalid_branch: 'the task branch name is not valid',
  unknown_worktree: 'the task folder is not on the Worker',
  head_moved: 'the task branch moved while it was being pushed',
  credential_refused: 'GitHub did not give Atlas the right to push',
  credential_unavailable: 'Atlas could not get a push credential',
  invalid_credential: 'the push credential was not valid',
  invalid_repository: 'the project checkout is not a usable repository',
  remote_changed: 'someone else pushed to the task branch on GitHub',
  push_rejected: 'GitHub refused the push',
  push_timeout: 'the push took too long',
  push_interrupted: 'the push was interrupted',
  git_failed: 'Git failed',
  push_lost: 'the Worker did not answer the push in time',
  github_unavailable: 'GitHub could not be reached',
  repository_not_accessible: 'the repository is not accessible to Atlas',
  no_base_branch: 'the repository has no base branch yet',
  pull_request_rejected: 'GitHub refused the pull request',
};

function workError(message: string) {
  return Object.hasOwn(WORK_ERRORS, message)
    ? WORK_ERRORS[message as TaskWorkErrorCode]
    : 'unknown error';
}

const pad = (value: number) => String(value).padStart(2, '0');
function clock(since: string | null) {
  if (!since) return null;
  const date = new Date(since);
  if (Number.isNaN(date.getTime())) return null;
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function statusSentence(summary: StatusFields): string {
  const time = clock(summary.since);
  const message = summary.message?.trim() ?? '';
  switch (summary.reason) {
    case 'starting':
      return 'Starting…';
    case 'working':
      return time ? `Working since ${time}` : 'Working';
    case 'dialog':
      return 'Waiting for your answer';
    case 'asked_in_text':
      return 'The agent asked something in its last message (a guess from its last character)';
    case 'finished':
      return time
        ? `Finished at ${time}, waiting for your next message`
        : 'Finished, waiting for your next message';
    case 'resumed':
      return 'Resumed, waiting for your message';
    case 'not_started':
      return message ? `Session not started: ${message}` : 'Session not started';
    case 'start_failed':
      return message || 'The session could not start';
    case 'worker_lost':
      return message || 'The Worker restarted and the session was lost';
    case 'exit_error':
      return `Agent exited with code ${summary.exitCode ?? 'unknown'}`;
    case 'api_error':
      return message ? `Model API error: ${message.replaceAll('_', ' ')}` : 'Model API error';
    case 'worker_offline':
      return 'Worker offline';
    case 'exited': {
      const base = `${time ? `Ended at ${time}` : 'Ended'} (exit code ${summary.exitCode ?? 0})`;
      return message ? `${base} ${message}` : base;
    }
    case 'stopped':
      return time ? `Stopped at ${time}` : 'Stopped';
    case 'no_checkout':
      return 'This project has no checkout on a worker, so no session can run';
    case 'pushing':
      return 'Pushing the work to GitHub';
    case 'push_failed':
      return `Push failed: ${workError(message)}`;
    case 'pull_request_failed':
      return `Pull request failed: ${workError(message)}`;
    case 'pull_request_open':
      return 'Pull request open';
    case 'pull_request_merged':
      return 'Pull request merged; the card is in Done';
    case 'pull_request_closed':
      return 'Pull request closed without a merge; the card can leave Working';
    case 'pull_request_unreachable':
      return 'GitHub no longer shows the pull request; the card can leave Working';
    case 'nothing_committed':
      return 'Waiting for you; nothing committed yet';
    case 'none':
      return 'No session yet';
  }
}

// "<label>. <sentence>" for screen readers; null when there is no dot.
export function statusDescription(summary: StatusFields): string | null {
  if (summary.status === 'none') return null;
  return `${LABELS[summary.status]}. ${statusSentence(summary)}`;
}

export function StatusDot({ summary }: { summary: SessionSummary }) {
  if (summary.status === 'none') return null;
  return (
    <span
      className={`status-dot ${summary.status}`}
      role="img"
      aria-label={LABELS[summary.status]}
      title={statusSentence(summary)}
    />
  );
}
