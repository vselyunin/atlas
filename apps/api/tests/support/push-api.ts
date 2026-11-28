import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ProjectCreateResponseSchema,
  TaskResponseSchema,
  VersionListResponseSchema,
} from '@atlas/contracts';
import type { RepositoryPush, Task } from '@atlas/contracts';
import { expect } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../../src/app.js';
import type { PullTimers } from '../../src/pulls/service.js';
import { BOARD_ORIGIN, WORKER_TOKEN } from './auth-app.js';
import { REPOSITORY, startCloneApi } from './clone-api.js';
import { ALL_CAPABILITIES, connectWorker } from './fake-worker.js';
import type { FakeWorker, FakeWorkerOptions } from './fake-worker.js';
import type { GithubStandIn } from './github-stand-in.js';

// The API as `startCloneApi` builds it, with a clock and the pull request timer driven by hand.

export const PUSH_CAPABILITIES = [...ALL_CAPABILITIES, 'repository.push'] as const;
export const START = Date.parse('2026-11-28T10:00:00.000Z');

export type PushApi = {
  // Replaced by `restart`.
  app: FastifyInstance;
  owner: string;
  dbPath: string;
  logLines: string[];
  create(repository: Record<string, unknown>, name?: string): Promise<LightMyRequestResponse>;
  now(): number;
  advance(ms: number): void;
  // Runs the pull request timer's callback once, as the interval would.
  tick(): void;
  // Closes the API and builds it again on the same database and App file.
  restart(): Promise<void>;
  close(): Promise<void>;
};

function manualTimers(callbacks: Array<{ callback: () => void; cleared: boolean }>): PullTimers {
  return {
    every(callback) {
      const entry = { callback, cleared: false };
      callbacks.push(entry);
      return { clear: () => (entry.cleared = true) };
    },
  };
}

export async function startPushApi(github: GithubStandIn): Promise<PushApi> {
  let clock = START;
  const now = () => new Date(clock);
  let callbacks: Array<{ callback: () => void; cleared: boolean }> = [];
  const cloned = await startCloneApi(github, { now, pullTimers: manualTimers(callbacks) });
  const dbPath = join(cloned.directory, 'atlas.sqlite');
  const api: PushApi = {
    app: cloned.app,
    owner: cloned.owner,
    dbPath,
    logLines: cloned.logLines,
    create: (repository, name = 'Cloned') =>
      api.app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers: { cookie: cloned.owner },
        payload: { name, repository },
      }),
    now: () => clock,
    advance(ms) {
      clock += ms;
    },
    tick() {
      for (const entry of callbacks) if (!entry.cleared) entry.callback();
    },
    async restart() {
      await api.app.close();
      callbacks = [];
      api.app = await buildApp({
        dbPath,
        workerToken: WORKER_TOKEN,
        allowedOrigin: BOARD_ORIGIN,
        now,
        logStream: { write: (line: string) => cloned.logLines.push(line) },
        pullTimers: manualTimers(callbacks),
        auth: {
          appFile: cloned.appFile,
          githubApiUrl: github.apiUrl,
          githubWebUrl: github.webUrl,
          ownerCodeSink: () => undefined,
        },
      });
    },
    async close() {
      await api.app.close();
      await rm(cloned.directory, { recursive: true, force: true });
    },
  };
  return api;
}

// A fake Worker that registers the push capability.
export function connectPushWorker(app: FastifyInstance, options: FakeWorkerOptions = {}) {
  return connectWorker(app, { capabilities: PUSH_CAPABILITIES, ...options });
}

export type LinkedTask = {
  projectId: string;
  relativePath: string;
  task: Task;
  // Adds another task in Working to the same project.
  addTask: (title?: string) => Promise<Task>;
};

// A ready project on the Worker, linked to REPOSITORY and cloned (the fake Worker answers the
// clone), or created empty and unlinked with `linked: false`, with one task in Working.
export async function linkedTask(
  api: PushApi,
  worker: FakeWorker,
  options: { relativePath?: string; linked?: boolean } = {},
): Promise<LinkedTask> {
  const relativePath = options.relativePath ?? 'repo';
  const response = await api.create({
    mode: 'local',
    workerId: worker.workerId,
    relativePath,
    ...(options.linked === false ? {} : { githubRepositoryId: REPOSITORY.id }),
  });
  expect(response.statusCode).toBe(202);
  const { project } = ProjectCreateResponseSchema.parse(response.json<unknown>());
  const dispatch = await worker.next('command.dispatch');
  worker.send({ type: 'command.accepted', commandId: dispatch.commandId, payload: {} });
  worker.send({
    type: 'command.result',
    commandId: dispatch.commandId,
    payload: { status: 'succeeded', localPath: `/tmp/atlas-test/${relativePath}` },
  });
  await worker.next('command.result_ack');
  const headers = { cookie: api.owner };
  const versions = VersionListResponseSchema.parse(
    (
      await api.app.inject({ url: `/api/v1/projects/${project.id}/versions`, headers })
    ).json<unknown>(),
  );
  const versionId = versions.items[0]?.id ?? '';
  const addTask = async (title = 'Fix the login bug') => {
    const created = await api.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.id}/versions/${versionId}/tasks`,
      headers,
      payload: { title, description: 'Details.', status: 'todo' },
    });
    const task = TaskResponseSchema.parse(created.json<unknown>()).task;
    const moved = await api.app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${task.id}/move`,
      headers,
      payload: { expectedRevision: task.revision, status: 'working', beforeTaskId: null },
    });
    expect(moved.statusCode).toBe(200);
    return TaskResponseSchema.parse(moved.json<unknown>()).task;
  };
  return { projectId: project.id, relativePath, task: await addTask(), addTask };
}

// Sends `session.work` for the task.
export function reportWork(worker: FakeWorker, taskId: string, head: string | null, ahead = 1) {
  worker.send({ type: 'session.work', payload: { sessionId: taskId, head, ahead } });
}

// Sends the push result for a command.
export function pushResult(
  worker: FakeWorker,
  commandId: string,
  payload: { status: 'succeeded'; head: string } | { status: 'failed'; code: string },
) {
  worker.send({ type: 'repository.push.result', commandId, payload });
}

// Takes the next push command.
export function nextPush(worker: FakeWorker): Promise<RepositoryPush> {
  return worker.next('repository.push', 3000);
}

// Fails unless no push command arrives within a short wait.
export async function expectNoPush(worker: FakeWorker, waitMs = 200) {
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  expect(worker.pending().filter((message) => message.type === 'repository.push')).toEqual([]);
}

// Resolves once the API has handled every message the Worker sent before: the API handles a
// connection's messages in order and answers this credential request with a refusal.
export async function handled(worker: FakeWorker) {
  const reply = await worker.requestCredential(`barrier-${String(Math.random()).slice(2)}`);
  expect(reply.type).toBe('credential.refusal');
}

// A commit ID made of one repeated hex digit.
export function commit(digit: string) {
  return digit.repeat(40);
}
