import { expect, it } from 'vitest';
import type { SessionReason, SessionSummary } from '@atlas/contracts';
import { statusSentence } from '../src/features/sessions/status';

const summary = (reason: SessionReason, message: string | null = null): SessionSummary => ({
  status: 'finished',
  reason,
  message,
  exitCode: null,
  since: null,
});

it.each<[SessionReason, string]>([
  ['pushing', 'Pushing the work to GitHub'],
  ['pull_request_open', 'Pull request open'],
  ['pull_request_merged', 'Pull request merged; the card is in Done'],
  ['pull_request_closed', 'Pull request closed without a merge; the card can leave Working'],
  [
    'pull_request_unreachable',
    'GitHub no longer shows the pull request; the card can leave Working',
  ],
  ['nothing_committed', 'Waiting for you; nothing committed yet'],
])('says the sentence for %s', (reason, sentence) => {
  expect(statusSentence(summary(reason))).toBe(sentence);
});

it('names the push error code', () => {
  expect(statusSentence(summary('push_failed', 'remote_changed'))).toBe(
    'Push failed: someone else pushed to the task branch on GitHub',
  );
  expect(statusSentence(summary('push_failed', 'push_rejected'))).toBe(
    'Push failed: GitHub refused the push',
  );
});

it('names the pull request error code', () => {
  expect(statusSentence(summary('pull_request_failed', 'no_base_branch'))).toBe(
    'Pull request failed: the repository has no base branch yet',
  );
});

it('says unknown error for a missing or unknown code', () => {
  expect(statusSentence(summary('push_failed', null))).toBe('Push failed: unknown error');
  expect(statusSentence(summary('push_failed', 'toString'))).toBe('Push failed: unknown error');
  expect(statusSentence(summary('pull_request_failed', 'nope'))).toBe(
    'Pull request failed: unknown error',
  );
});
