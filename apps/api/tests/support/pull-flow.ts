import SQLite from 'better-sqlite3';
import { TaskListResponseSchema } from '@atlas/contracts';
import type { Task } from '@atlas/contracts';
import type { FakeWorker } from './fake-worker.js';
import type { GithubStandIn } from './github-stand-in.js';
import { nextPush, pushResult, reportWork } from './push-api.js';
import type { PushApi } from './push-api.js';

// Helpers for the pull request step and the merge poll, on top of `push-api.ts`.

// Reads the database file the API writes, without going through the API.
export function query<T>(api: PushApi, sql: string, ...parameters: unknown[]): T[] {
  const database = new SQLite(api.dbPath, { readonly: true });
  try {
    return database.prepare(sql).all(...parameters) as T[];
  } finally {
    database.close();
  }
}

export type WorkRow = {
  taskId: string;
  repositoryId: number;
  pushedHead: string | null;
  failures: number;
  nextAttemptAt: string | null;
  errorCode: string | null;
  prNumber: number | null;
  prUrl: string | null;
  prState: string | null;
  prHead: string | null;
  unreachableRounds: number;
};

export function workRow(api: PushApi, taskId: string): WorkRow | undefined {
  return query<WorkRow>(api, 'SELECT * FROM task_work WHERE taskId = ?', taskId)[0];
}

// Waits until `check` holds; the work after a push result or a tick runs in the background.
export async function until(check: () => boolean | Promise<boolean>, what = 'Condition') {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`${what} not reached`);
}

export function pause(ms = 150) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Reports the commit, takes the push it starts and answers it as succeeded.
export async function pushCommit(fake: FakeWorker, taskId: string, head: string, ahead = 1) {
  reportWork(fake, taskId, head, ahead);
  const push = await nextPush(fake);
  pushResult(fake, push.commandId, { status: 'succeeded', head });
  return push;
}

// Pushes the commit and waits until the row names an open pull request for it.
export async function pushAndOpen(api: PushApi, fake: FakeWorker, taskId: string, head: string) {
  await pushCommit(fake, taskId, head);
  await until(() => {
    const row = workRow(api, taskId);
    return row?.prState === 'open' && row.prHead === head;
  }, 'An open pull request');
  return workRow(api, taskId) as WorkRow;
}

// The token requests that asked for Pull requests rights.
export function pullRequestMints(github: GithubStandIn) {
  return github.state.requests.filter(
    (request) =>
      request.method === 'POST' &&
      request.path.endsWith('/access_tokens') &&
      JSON.stringify(request.body).includes('"pull_requests"'),
  );
}

// Installation tokens with Pull requests rights that were not revoked.
export function pullRequestTokens(github: GithubStandIn) {
  return [...github.state.installationTokens.values()].filter(
    (token) => 'pull_requests' in token.permissions,
  );
}

export async function listTasks(api: PushApi, task: Task): Promise<Task[]> {
  const response = await api.app.inject({
    url: `/api/v1/projects/${task.projectId}/versions/${task.versionId}/tasks`,
    headers: { cookie: api.owner },
  });
  return TaskListResponseSchema.parse(response.json<unknown>()).items;
}

export async function readTask(api: PushApi, task: Task): Promise<Task | undefined> {
  return (await listTasks(api, task)).find((item) => item.id === task.id);
}
