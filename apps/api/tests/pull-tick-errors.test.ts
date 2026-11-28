import { expect, it, vi } from 'vitest';
import { TaskPullRequests } from '../src/pulls/service.js';
import type { TaskPullRequestsOptions } from '../src/pulls/service.js';

// An error thrown by the synchronous part of a tick reaches the timer's error handling instead of
// escaping the interval callback.

it('logs an error the push part of a tick throws', async () => {
  const callbacks: Array<() => void> = [];
  const error = vi.fn();
  const pulls = new TaskPullRequests({
    context: { now: () => '2026-11-28T10:00:00.000Z' },
    store: {
      pending: () => {
        throw new Error('The database is busy');
      },
    },
    log: { error },
    timers: {
      every(callback: () => void) {
        callbacks.push(callback);
        return { clear: () => undefined };
      },
    },
  } as unknown as TaskPullRequestsOptions);

  await expect(pulls.tick()).rejects.toThrow('The database is busy');

  pulls.start();
  expect(callbacks).toHaveLength(1);
  expect(() => callbacks[0]?.()).not.toThrow();
  await vi.waitFor(() => expect(error).toHaveBeenCalledWith('Unexpected task pull request error'));
  pulls.close();
});
