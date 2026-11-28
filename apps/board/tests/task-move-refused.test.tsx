// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { makeTaskFixture } from '@atlas/contracts';
import type { SessionListResponse, TaskListResponse } from '@atlas/contracts';
import { useTaskMove } from '../src/features/board/useTaskMove';
import { useMergedRefresh } from '../src/features/board/useMergedRefresh';
import { taskKey } from '../src/lib/queries';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const projectId = 'project:example';
const versionId = 'version:example';
const key = taskKey(projectId, versionId);
const working = makeTaskFixture({ id: 'task:a', status: 'working', position: 0 });
const todo = makeTaskFixture({ id: 'task:b', status: 'todo', position: 0 });
const seeded = (...items: TaskListResponse['items']): TaskListResponse => ({ items });

function newClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
}
function wrapper(client: QueryClient) {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

it('rolls a refused move back', async () => {
  const list = seeded(working, todo);
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) =>
      Promise.resolve(
        url.endsWith('/move')
          ? new Response(
              JSON.stringify({
                error: { code: 'task_locked', message: 'Stop the session before moving this task' },
              }),
              { status: 403 },
            )
          : new Response(JSON.stringify(list), { status: 200 }),
      ),
    ),
  );
  const client = newClient();
  client.setQueryData(key, list);
  const { result } = renderHook(() => useTaskMove(projectId, versionId), {
    wrapper: wrapper(client),
  });
  await expect(
    result.current.mutateAsync({ task: working, status: 'todo', before: null }),
  ).rejects.toThrow('Stop the session before moving this task');
  await waitFor(() => expect(result.current.isPending).toBe(false));
  expect(client.getQueryData(key)).toEqual(list);
});

function mergedList(taskId: string): SessionListResponse {
  return {
    items: [
      {
        taskId,
        status: 'finished',
        reason: 'pull_request_merged',
        message: null,
        exitCode: 0,
        since: null,
        pullRequest: { number: 1, url: 'https://github.com/o/r/pull/1', state: 'merged' },
      },
    ],
    doneByMerge: true,
  };
}
// The query observer keeps the tasks query active, as the Board does.
function Probe({ sessions }: { sessions: SessionListResponse }) {
  useQuery({
    queryKey: key,
    queryFn: async () => (await fetch('/tasks')).json() as Promise<TaskListResponse>,
  });
  useMergedRefresh(projectId, versionId, sessions);
  return null;
}
async function tasksRequests(initial: TaskListResponse) {
  const fetchMock = vi.fn(() =>
    Promise.resolve(new Response(JSON.stringify(initial), { status: 200 })),
  );
  vi.stubGlobal('fetch', fetchMock);
  const client = newClient();
  client.setQueryData(key, initial);
  render(<Probe sessions={mergedList(initial.items[0]?.id ?? '')} />, {
    wrapper: wrapper(client),
  });
  // Give a refetch the hook asked for time to run.
  await new Promise((resolve) => setTimeout(resolve, 50));
  return fetchMock;
}

it('refetches tasks when a pull request is seen merged', async () => {
  const fetchMock = await tasksRequests(seeded(working));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
});

it('does not refetch tasks for a merged pull request whose task is in Done', async () => {
  const fetchMock = await tasksRequests(seeded({ ...working, status: 'done' }));
  expect(fetchMock).not.toHaveBeenCalled();
});
