// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { makeTaskFixture } from '@atlas/contracts';
import type { SessionListResponse, TaskListResponse } from '@atlas/contracts';
import { useMergedRefresh } from '../src/features/board/useMergedRefresh';
import { taskKey } from '../src/lib/queries';

// A merged task moved out of Done by hand is not fetched again on every sessions poll.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const projectId = 'project:example';
const versionId = 'version:example';
const key = taskKey(projectId, versionId);
// The card was moved back to Working by hand after the merge.
const list: TaskListResponse = {
  items: [makeTaskFixture({ id: 'task:a', status: 'working', position: 0 })],
};

function sessions(state: 'open' | 'merged'): SessionListResponse {
  return {
    items: [
      {
        taskId: 'task:a',
        status: 'finished',
        reason: state === 'merged' ? 'pull_request_merged' : 'pull_request_open',
        message: null,
        exitCode: 0,
        since: null,
        pullRequest: { number: 1, url: 'https://github.com/o/r/pull/1', state },
      },
    ],
    doneByMerge: true,
  };
}

function Probe({ list: sessionList }: { list: SessionListResponse }) {
  useQuery({
    queryKey: key,
    queryFn: async () => (await fetch('/tasks')).json() as Promise<TaskListResponse>,
  });
  useMergedRefresh(projectId, versionId, sessionList);
  return null;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

it('refetches the tasks once per merge, not on every poll', async () => {
  const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify(list))));
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(key, list);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const view = render(<Probe list={sessions('merged')} />, { wrapper });
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

  // Later polls still show the merge while the card stays out of Done.
  for (let poll = 0; poll < 3; poll += 1) {
    view.rerender(<Probe list={sessions('merged')} />);
    await settle();
  }
  expect(fetchMock).toHaveBeenCalledTimes(1);

  // A new pull request is opened and merged: that merge is seen again.
  view.rerender(<Probe list={sessions('open')} />);
  await settle();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  view.rerender(<Probe list={sessions('merged')} />);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
});
