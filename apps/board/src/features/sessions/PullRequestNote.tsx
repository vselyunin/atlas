import type { SessionReason, SessionSummary } from '@atlas/contracts';
import { statusSentence } from './status';

// The reasons that tell the push and the pull request story; the session's own sentence for
// the others is shown by the session section.
const WORK_REASONS: ReadonlySet<SessionReason> = new Set<SessionReason>([
  'pushing',
  'push_failed',
  'pull_request_failed',
  'pull_request_open',
  'pull_request_merged',
  'pull_request_closed',
  'pull_request_unreachable',
  'nothing_committed',
]);

function lockReason(summary: SessionSummary | undefined): string | null {
  if (!summary?.locked) return null;
  return summary.pullRequest?.state === 'open'
    ? 'Merge or close the pull request on GitHub to move this card.'
    : 'Stop the session to move this card.';
}

export function PullRequestNote({
  summary,
  doneByMerge,
}: {
  summary?: SessionSummary;
  doneByMerge?: boolean;
}) {
  const sentence = summary && WORK_REASONS.has(summary.reason) ? statusSentence(summary) : null;
  const pullRequest = summary?.pullRequest;
  const lock = lockReason(summary);
  const mergeNote =
    doneByMerge && !summary?.locked && pullRequest?.state !== 'merged'
      ? 'This card moves to Done when its pull request is merged.'
      : null;
  const createdBase = summary?.createdBaseBranch;
  if (!sentence && !pullRequest && !lock && !mergeNote && !createdBase) return null;
  return (
    <div className="pull-request-note">
      {sentence && <p className="pull-request-sentence">{sentence}</p>}
      {pullRequest && (
        <p className="pull-request-link">
          <a href={pullRequest.url} target="_blank" rel="noreferrer">
            Pull request #{pullRequest.number}
          </a>
        </p>
      )}
      {createdBase && (
        <p className="field-note">
          Atlas created the branch <code>{createdBase}</code> on GitHub.
        </p>
      )}
      {lock && <p className="field-note">{lock}</p>}
      {mergeNote && <p className="field-note">{mergeNote}</p>}
    </div>
  );
}
