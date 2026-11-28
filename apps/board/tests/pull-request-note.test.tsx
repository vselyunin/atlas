// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { SessionReason, SessionSummary } from '@atlas/contracts';
import { PullRequestNote } from '../src/features/sessions/PullRequestNote';
import { statusSentence } from '../src/features/sessions/status';

afterEach(cleanup);

const summary = (overrides: Partial<SessionSummary> = {}): SessionSummary => ({
  status: 'finished',
  reason: 'pull_request_open',
  message: null,
  exitCode: 0,
  since: null,
  ...overrides,
});
const pullRequest = {
  number: 7,
  url: 'https://github.com/o/r/pull/7',
  state: 'open',
} as const;

it('links to the pull request', () => {
  render(<PullRequestNote summary={summary({ pullRequest })} />);
  const link = screen.getByRole('link', { name: 'Pull request #7' });
  expect(link.getAttribute('href')).toBe(pullRequest.url);
  expect(link.getAttribute('target')).toBe('_blank');
  expect(link.getAttribute('rel')).toBe('noreferrer');
});

it('shows no link when there is no pull request', () => {
  render(<PullRequestNote summary={summary({ reason: 'pushing', status: 'working' })} />);
  expect(screen.queryByRole('link')).toBeNull();
});

it.each<[SessionReason, string | null, string]>([
  ['pushing', null, 'Pushing the work to GitHub'],
  ['push_failed', 'remote_changed', 'Push failed: someone else pushed'],
  ['pull_request_failed', 'no_base_branch', 'Pull request failed: the repository has no base'],
  ['pull_request_open', null, 'Pull request open'],
  ['pull_request_merged', null, 'Pull request merged; the card is in Done'],
  ['pull_request_closed', null, 'Pull request closed without a merge'],
  ['pull_request_unreachable', null, 'GitHub no longer shows the pull request'],
  ['nothing_committed', null, 'Waiting for you; nothing committed yet'],
])('says the status sentence for %s', (reason, message, start) => {
  const value = summary({ reason, message });
  const { container } = render(<PullRequestNote summary={value} />);
  expect(container.textContent).toContain(statusSentence(value));
  expect(container.textContent).toContain(start);
});

describe('says why a card is locked', () => {
  it('for a live session', () => {
    render(<PullRequestNote summary={summary({ reason: 'working', locked: true })} />);
    expect(screen.getByText('Stop the session to move this card.')).toBeTruthy();
  });

  it('for an open pull request', () => {
    render(<PullRequestNote summary={summary({ pullRequest, locked: true })} />);
    expect(
      screen.getByText('Merge or close the pull request on GitHub to move this card.'),
    ).toBeTruthy();
  });
});

describe('a project where only a merge reaches Done', () => {
  const note = 'This card moves to Done when its pull request is merged.';

  it('says so when the card is not locked', () => {
    render(<PullRequestNote doneByMerge />);
    expect(screen.getByText(note)).toBeTruthy();
  });

  it('gives the lock reason instead of that line when the card is locked', () => {
    render(<PullRequestNote doneByMerge summary={summary({ pullRequest, locked: true })} />);
    expect(screen.queryByText(note)).toBeNull();
  });

  it('does not say so for a merged pull request', () => {
    render(
      <PullRequestNote
        doneByMerge
        summary={summary({
          reason: 'pull_request_merged',
          pullRequest: { ...pullRequest, state: 'merged' },
        })}
      />,
    );
    expect(screen.queryByText(note)).toBeNull();
  });
});

it('renders nothing without a summary in a project without the lock', () => {
  const { container } = render(<PullRequestNote />);
  expect(container.innerHTML).toBe('');
});

it('renders nothing for a session sentence the session section already shows', () => {
  const { container } = render(
    <PullRequestNote summary={summary({ reason: 'working', status: 'working' })} />,
  );
  expect(container.innerHTML).toBe('');
});
