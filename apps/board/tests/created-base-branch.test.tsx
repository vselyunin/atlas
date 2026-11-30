// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import type { SessionSummary } from '@atlas/contracts';
import { PullRequestNote } from '../src/features/sessions/PullRequestNote';

afterEach(cleanup);

const summary = (overrides: Partial<SessionSummary> = {}): SessionSummary => ({
  status: 'finished',
  reason: 'pull_request_open',
  message: null,
  exitCode: 0,
  since: null,
  ...overrides,
});

it('says that Atlas created the base branch', () => {
  const { container } = render(
    <PullRequestNote summary={summary({ createdBaseBranch: 'main' })} />,
  );
  expect(container.textContent).toContain('Atlas created the branch main on GitHub.');
});

it('says it also when the session has its own sentence', () => {
  const value = summary({ status: 'working', reason: 'working', createdBaseBranch: 'trunk' });
  const { container } = render(<PullRequestNote summary={value} />);
  expect(container.textContent).toBe('Atlas created the branch trunk on GitHub.');
});

it('says nothing about a base branch otherwise', () => {
  const { container } = render(<PullRequestNote summary={summary()} />);
  expect(container.textContent).not.toContain('created the branch');
});
