import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { SessionListResponse, TaskListResponse } from '@atlas/contracts';
import { taskKey } from '../../lib/queries';

// When the sessions poll shows a merged pull request for a task the Board still shows outside
// Done, the API has moved the task: fetch the tasks again instead of waiting for a reload.
export function useMergedRefresh(
  projectId: string,
  versionId: string,
  sessions: SessionListResponse | undefined,
): void {
  const client = useQueryClient();
  useEffect(() => {
    if (!sessions) return;
    const key = taskKey(projectId, versionId);
    const cached = client.getQueryData<TaskListResponse>(key);
    if (!cached) return;
    const stale = sessions.items.some(
      (item) =>
        item.pullRequest?.state === 'merged' &&
        cached.items.some((task) => task.id === item.taskId && task.status !== 'done'),
    );
    if (stale) void client.invalidateQueries({ queryKey: key });
  }, [client, projectId, versionId, sessions]);
}
