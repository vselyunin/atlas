import { SessionListResponseSchema, TaskResponseSchema } from '@atlas/contracts';
import type { SessionListResponse, Task, TaskStatus } from '@atlas/contracts';
import type { LightMyRequestResponse } from 'fastify';
import type WebSocket from 'ws';
import { BOARD_ORIGIN } from './auth-app.js';
import type { FakeWorker } from './fake-worker.js';
import type { PushApi } from './push-api.js';

// Sessions, moves and the session list on top of `push-api.ts`, for the lock and status tests.

// Takes the task's `session.start` and answers it as started; returns the run ID.
export async function startSession(fake: FakeWorker, task: Task): Promise<string> {
  const start = await fake.next('session.start');
  const { runId } = start.payload;
  fake.send({
    type: 'session.started',
    payload: {
      sessionId: task.id,
      runId,
      branch: `atlas/task-${task.id}`,
      worktreePath: `/tmp/atlas-test/worktrees/${task.id}`,
    },
  });
  return runId;
}

export function endSession(
  fake: FakeWorker,
  task: Task,
  runId: string,
  options: { stopped?: boolean } = {},
) {
  fake.send({
    type: 'session.exit',
    payload: {
      sessionId: task.id,
      runId,
      exitCode: options.stopped ? null : 0,
      message: null,
      ...(options.stopped ? { stopped: true } : {}),
    },
  });
}

export function moveTask(
  api: PushApi,
  task: Task,
  status: TaskStatus,
  beforeTaskId: string | null = null,
): Promise<LightMyRequestResponse> {
  return api.app.inject({
    method: 'POST',
    url: `/api/v1/tasks/${task.id}/move`,
    headers: { cookie: api.owner },
    payload: { expectedRevision: task.revision, status, beforeTaskId },
  });
}

// Creates a task in Backlog or To do of the task's project and version.
export async function createTask(
  api: PushApi,
  like: Task,
  fields: { title?: string; description?: string; status?: 'backlog' | 'todo' } = {},
): Promise<Task> {
  const response = await api.app.inject({
    method: 'POST',
    url: `/api/v1/projects/${like.projectId}/versions/${like.versionId}/tasks`,
    headers: { cookie: api.owner },
    payload: {
      title: fields.title ?? 'Another task',
      description: fields.description ?? '',
      status: fields.status ?? 'todo',
    },
  });
  return TaskResponseSchema.parse(response.json<unknown>()).task;
}

export async function sessionList(api: PushApi, task: Task): Promise<SessionListResponse> {
  const response = await api.app.inject({
    url: `/api/v1/projects/${task.projectId}/versions/${task.versionId}/sessions`,
    headers: { cookie: api.owner },
  });
  return SessionListResponseSchema.parse(response.json<unknown>());
}

// The task's session socket from the Board, signed in as the owner; frames are kept in `messages`.
export async function boardSocket(api: PushApi, task: Task) {
  type Frame = { type: string } & Record<string, unknown>;
  const messages: Frame[] = [];
  const socket: WebSocket = await api.app.injectWS(
    `/api/v1/tasks/${task.id}/session`,
    { headers: { host: 'localhost', origin: BOARD_ORIGIN, cookie: api.owner } },
    {
      onInit: (ws: WebSocket) =>
        ws.on('message', (data: Buffer) =>
          messages.push(JSON.parse(data.toString('utf8')) as Frame),
        ),
    },
  );
  return {
    messages,
    send: (message: unknown) => socket.send(JSON.stringify(message)),
    close: () => socket.terminate(),
  };
}
