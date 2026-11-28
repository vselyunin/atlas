import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BOARD_ORIGIN, WORKER_TOKEN } from '../../apps/api/tests/support/auth-app.js';
import {
  REPOSITORY,
  errorCode,
  resetStandIn,
  startCloneApi,
} from '../../apps/api/tests/support/clone-api.js';
import type { CloneApi } from '../../apps/api/tests/support/clone-api.js';
import { startGithubWithPulls } from '../../apps/api/tests/support/github-pulls.js';
import type { StandInInstallationToken } from '../../apps/api/tests/support/github-stand-in.js';
import type { PullTimers } from '../../apps/api/src/pulls/service.js';
import { startWorker } from '../../apps/worker/src/main.js';
import {
  ApiToBoardSessionMessageSchema,
  ProjectCreateResponseSchema,
  ProjectResponseSchema,
  SessionListResponseSchema,
  TaskListResponseSchema,
  TaskResponseSchema,
  VersionListResponseSchema,
  WorkerListResponseSchema,
  taskBranchName,
  versionSessionsPath,
} from '../../packages/contracts/src/index.js';
import type { ApiToBoardSessionMessage, Task } from '../../packages/contracts/src/index.js';
import { startPushHost } from './support/github-push-host.js';
import type { PushHost } from './support/github-push-host.js';

const execute = promisify(execFile);
const agent = fileURLToPath(new URL('../../apps/worker/tests/fixtures/agent.mjs', import.meta.url));

// Real processes on a slow filesystem: every wait here is generous.
const WAIT = { timeout: 60_000, interval: 100 };
const TEST_TIMEOUT_MS = 180_000;
const WORKER_ID = 'atlas:task-pull-requests';

let github: Awaited<ReturnType<typeof startGithubWithPulls>>;
let host: PushHost;
let api: CloneApi;
let directory: string;
let address: string;
let worker: { stop(): Promise<void> } | undefined;
const sockets: { terminate(): void }[] = [];
// Every installation token the stand-in issued in this test, with what it was issued for.
const minted = new Map<string, StandInInstallationToken>();
// The pull request timer, run by hand.
const ticks: Array<{ callback: () => void; cleared: boolean }> = [];

const timers: PullTimers = {
  every(callback) {
    const entry = { callback, cleared: false };
    ticks.push(entry);
    return { clear: () => (entry.cleared = true) };
  },
};
const tick = () => {
  for (const entry of ticks) if (!entry.cleared) entry.callback();
};

const root = () => join(directory, 'repos');
const stateDir = () => join(directory, 'state');

const getJson = async (url: string) =>
  (await api.app.inject({ url, headers: { cookie: api.owner } })).json<unknown>();

const online = async () =>
  WorkerListResponseSchema.parse(await getJson('/api/v1/workers')).items.filter(
    (item) => item.availability === 'online',
  ).length;

const project = async (projectId: string) =>
  ProjectResponseSchema.parse(await getJson(`/api/v1/projects/${projectId}`)).project;

// Records every frame a Board socket receives, from the moment it opens.
class Board {
  readonly messages: ApiToBoardSessionMessage[] = [];
  constructor(readonly socket: { send(data: string): void }) {}
  get output() {
    return this.messages.flatMap((m) => (m.type === 'output' ? [m.data] : [])).join('');
  }
  get session() {
    return this.messages.filter((m) => m.type === 'session').at(-1);
  }
}

async function openBoard(taskId: string) {
  let board!: Board;
  const socket = await api.app.injectWS(
    `/api/v1/tasks/${taskId}/session`,
    { headers: { host: 'localhost', origin: BOARD_ORIGIN, cookie: api.owner } },
    {
      onInit: (ws) => {
        board = new Board(ws);
        ws.on('message', (data: Buffer) => {
          board.messages.push(
            ApiToBoardSessionMessageSchema.parse(JSON.parse(data.toString('utf8'))),
          );
        });
      },
    },
  );
  sockets.push(socket);
  return board;
}

// Counted, never printed: a failure message must not carry a token.
async function filesHolding(path: string, tokens: string[]) {
  let count = 0;
  for (const entry of await readdir(path, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const content = await readFile(join(entry.parentPath, entry.name)).catch(() => null);
    if (content && tokens.some((token) => content.includes(token))) count += 1;
  }
  return count;
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'atlas-task-pull-requests-'));
  github = await startGithubWithPulls();
  resetStandIn(github);
  const tokens = github.state.installationTokens;
  const set = tokens.set.bind(tokens);
  tokens.set = (token, record) => {
    minted.set(token, { ...record });
    return set(token, record);
  };
  host = await startPushHost(github);
  await host.addRepository(REPOSITORY.fullName, { 'README.md': '# Atlas pull requests\n' });
  api = await startCloneApi(github, { pullTimers: timers });
  address = await api.app.listen({ host: '127.0.0.1', port: 0 });
  worker = startWorker({
    apiUrl: `${address.replace('http:', 'ws:')}/api/v1/workers/connect`,
    token: WORKER_TOKEN,
    id: WORKER_ID,
    name: 'Task pull request worker',
    root: root(),
    stateDir: stateDir(),
    gitHostUrl: host.url,
    agent: { command: [process.execPath, agent], sandbox: 'off', allowedDomains: [] },
  });
}, 60_000);

afterAll(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  await worker?.stop();
  await api?.close();
  await host?.close();
  await github?.close();
  await rm(directory, { recursive: true, force: true });
}, 60_000);

describe('a task pull request through a real API and a real Worker', () => {
  it(
    'pushes a commit, opens a pull request, locks the card and moves it to Done on merge',
    async () => {
      await expect.poll(online, WAIT).toBe(1);

      // 1. A linked project is cloned, and a task in Working gets a session whose agent commits.
      const response = await api.create(
        {
          mode: 'local',
          workerId: WORKER_ID,
          relativePath: 'linked',
          githubRepositoryId: REPOSITORY.id,
        },
        'Linked',
      );
      expect(response.statusCode).toBe(202);
      const created = ProjectCreateResponseSchema.parse(response.json<unknown>());
      await expect.poll(async () => (await project(created.project.id)).state, WAIT).toBe('ready');
      const [version] = VersionListResponseSchema.parse(
        await getJson(`/api/v1/projects/${created.project.id}/versions`),
      ).items;
      const versionId = version?.id ?? '';
      const headers = { cookie: api.owner };
      const added = await api.app.inject({
        method: 'POST',
        url: `/api/v1/projects/${created.project.id}/versions/${versionId}/tasks`,
        headers,
        payload: { title: 'Add the agent file', description: 'Write agent.txt.', status: 'todo' },
      });
      expect(added.statusCode).toBeLessThan(300);
      const todo = TaskResponseSchema.parse(added.json<unknown>()).task;
      const move = (task: Task, status: Task['status']) =>
        api.app.inject({
          method: 'POST',
          url: `/api/v1/tasks/${task.id}/move`,
          headers,
          payload: { expectedRevision: task.revision, status, beforeTaskId: null },
        });
      const moved = await move(todo, 'working');
      expect(moved.statusCode).toBe(200);
      const task = TaskResponseSchema.parse(moved.json<unknown>()).task;
      const branch = taskBranchName(task.id);

      // The move into Working starts the session.
      const board = await openBoard(task.id);
      await expect.poll(() => board.session?.state, WAIT).toBe('running');
      await expect.poll(() => board.output, WAIT).toContain('READY');
      const worktree = board.session?.worktreePath ?? '';
      board.socket.send(JSON.stringify({ type: 'input', data: 'commit\r' }));
      await expect.poll(() => board.output, WAIT).toContain('COMMITTED');
      board.socket.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }));
      await expect.poll(() => board.session?.state, WAIT).toBe('exited');
      const { stdout } = await execute('git', [
        '-c',
        'safe.directory=*',
        '-C',
        worktree,
        'rev-parse',
        'HEAD',
      ]);
      const head = stdout.trim();

      // 2. The Worker reported the commit at exit, pushed it, and the API opened a pull request.
      await expect.poll(() => github.pulls.list().map((pull) => pull.head), WAIT).toEqual([branch]);
      const [pull] = github.pulls.list();
      expect(pull).toMatchObject({ state: 'open', base: 'main', title: 'Add the agent file' });

      // 3. The push was accepted with a token for this one repository with Contents write, and
      // the branch on the host is the worktree's commit.
      const pushes = host.requests.filter(
        (request) =>
          request.repository === REPOSITORY.fullName && request.service === 'git-receive-pack',
      );
      expect(
        pushes.some((request) => request.method === 'POST' && request.credentials === 'accepted'),
      ).toBe(true);
      const pushTokens = host.acceptedTokens('git-receive-pack');
      expect(pushTokens.length).toBeGreaterThan(0);
      for (const token of pushTokens) {
        expect(minted.get(token)?.permissions).toEqual({ contents: 'write' });
        expect(minted.get(token)?.repositoryIds).toEqual([REPOSITORY.id]);
      }
      expect(await host.branchHead(REPOSITORY.fullName, branch)).toBe(head);

      // 4. The card shows the open pull request and is locked: it can go neither back nor to Done.
      const sessions = async () =>
        SessionListResponseSchema.parse(
          await getJson(versionSessionsPath(created.project.id, versionId)),
        );
      await expect
        .poll(
          async () => (await sessions()).items.find((item) => item.taskId === task.id)?.reason,
          WAIT,
        )
        .toBe('pull_request_open');
      const item = (await sessions()).items.find((entry) => entry.taskId === task.id);
      expect(item).toMatchObject({
        reason: 'pull_request_open',
        locked: true,
        pullRequest: { number: pull?.number, url: pull?.url, state: 'open' },
      });
      const back = await move(task, 'todo');
      expect(back.statusCode).toBe(403);
      expect(errorCode(back)).toBe('task_locked');
      const done = await move(task, 'done');
      expect(done.statusCode).toBe(403);
      expect(errorCode(done)).toBe('task_locked');

      // 5. Once the pull request is merged, the next tick moves the task to Done.
      github.pulls.merge(pull?.number ?? 0);
      tick();
      const status = async () =>
        TaskListResponseSchema.parse(
          await getJson(`/api/v1/projects/${created.project.id}/versions/${versionId}/tasks`),
        ).items.find((entry) => entry.id === task.id)?.status;
      await expect.poll(status, WAIT).toBe('done');
      const merged = await sessions();
      expect(merged.items.find((entry) => entry.taskId === task.id)).toMatchObject({
        reason: 'pull_request_merged',
        pullRequest: { state: 'merged' },
      });
      expect(merged.items.find((entry) => entry.taskId === task.id)?.locked).toBeUndefined();

      // 6. No token the stand-in issued is in the Worker's state, the clone or the API log.
      const tokens = [...minted.keys()];
      expect(tokens.length).toBeGreaterThan(0);
      expect(await filesHolding(stateDir(), tokens)).toBe(0);
      expect(await filesHolding(root(), tokens)).toBe(0);
      expect(
        api.logLines.filter((line) => tokens.some((token) => line.includes(token))).length,
      ).toBe(0);

      // 7. Every token the stand-in issued was revoked.
      await expect
        .poll(
          () => tokens.filter((token) => github.state.installationTokens.has(token)).length,
          WAIT,
        )
        .toBe(0);
    },
    TEST_TIMEOUT_MS,
  );
});
