import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { SessionListResponse, TaskListResponse } from '@atlas/contracts';
import { taskKey } from '../../lib/queries';

// When the sessions poll first shows a merged pull request for a task the Board still shows
// outside Done, the API has moved the task: fetch the tasks again instead of waiting for a reload.
// A merged task moved out of Done by hand later is not fetched again on every poll.
export function useMergedRefresh(
  projectId: string,
  versionId: string,
  sessions: SessionListResponse | undefined,
): void {
  const client = useQueryClient();
  // The tasks whose pull request was already seen merged.
  const seenMerged = useRef(new Set<string>());
  useEffect(() => {
    if (!sessions) return;
    const key = taskKey(projectId, versionId);
    const cached = client.getQueryData<TaskListResponse>(key);
    if (!cached) return;
    const seen = seenMerged.current;
    let stale = false;
    for (const item of sessions.items) {
      if (item.pullRequest?.state !== 'merged') {
        seen.delete(item.taskId);
        continue;
      }
      if (seen.has(item.taskId)) continue;
      seen.add(item.taskId);
      if (cached.items.some((task) => task.id === item.taskId && task.status !== 'done')) {
        stale = true;
      }
    }
    if (stale) void client.invalidateQueries({ queryKey: key });
  }, [client, projectId, versionId, sessions]);
}
