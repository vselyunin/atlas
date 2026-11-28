import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import {
  WorkerToApiMessageSchema,
  makeRepositoryPushFixture,
  taskBranchName,
} from '@atlas/contracts';
import type { WorkerToApiMessage } from '@atlas/contracts';
import { startWorker } from '../src/main.js';
import { agentObjectEnvironment, importTaskObjects } from '../src/sessions/objects.js';
import { ensureWorktree } from '../src/sessions/worktree.js';
import { Journal } from '../src/state/journal.js';
import { startGitServer } from './support/git-server.js';
import type { GitServer } from './support/git-server.js';
import { cloneAs, remoteRef } from './support/push-remote.js';
import { startPayload } from './support/sessions.js';

const run = promisify(execFile);
const TOKEN = `ghs_${randomUUID().replaceAll('-', '')}`;

let directory: string;
let api: WebSocketServer;
let git: GitServer;
let messages: WorkerToApiMessage[];
let onMessage: (socket: WebSocket, message: WorkerToApiMessage) => void;

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'atlas-push-connection-')));
  git = await startGitServer({ token: TOKEN });
  await git.addRepository('team/project', { 'README.md': 'hello' });
  messages = [];
  onMessage = () => {};
  api = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(api, 'listening');
  api.on('connection', (socket) => {
    socket.on('message', (data: Buffer) => {
      const message = WorkerToApiMessageSchema.parse(JSON.parse(data.toString('utf8')));
      messages.push(message);
      if (message.type === 'worker.register') {
        socket.send(
          JSON.stringify({
            protocolVersion: 1,
            messageId: randomUUID(),
            type: 'worker.registered',
            payload: { workerId: message.payload.workerId, heartbeatIntervalMs: 10000 },
          }),
        );
      }
      onMessage(socket, message);
    });
  });
});

afterEach(async () => {
  for (const socket of api.clients) socket.terminate();
  await new Promise<void>((resolve) => api.close(() => resolve()));
  await git.close();
  await rm(directory, { recursive: true, force: true });
});

function worker() {
  const address = api.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  return startWorker({
    apiUrl: `ws://127.0.0.1:${address.port}`,
    token: 'worker-token',
    id: 'atlas:push',
    name: 'Push',
    root: join(directory, 'repos'),
    stateDir: join(directory, 'state'),
    gitHostUrl: git.url,
  });
}

// A cloned project with a task worktree whose branch has one commit in the project's store.
async function taskWithCommit(): Promise<{ key: string; head: string }> {
  const root = join(directory, 'repos');
  await mkdir(root, { recursive: true });
  const repo = join(root, 'project');
  await cloneAs(git, TOKEN, 'team/project', repo);
  const key = randomUUID();
  const worktree = await ensureWorktree(root, repo, startPayload(key, 'project'));
  const env = { ...process.env, ...agentObjectEnvironment(worktree) };
  const agentGit = async (...args: string[]) =>
    (
      await run('git', ['-c', 'user.name=Agent', '-c', 'user.email=agent@example.com', ...args], {
        cwd: worktree.path,
        env,
      })
    ).stdout.trim();
  await writeFile(join(worktree.path, 'one.txt'), 'one\n');
  await agentGit('add', '-A');
  await agentGit('commit', '--quiet', '-m', 'feat: one');
  await importTaskObjects(root, worktree);
  return { key, head: await agentGit('rev-parse', 'HEAD') };
}

const reply = (socket: WebSocket, message: object) =>
  socket.send(JSON.stringify({ protocolVersion: 1, messageId: randomUUID(), ...message }));

const pushResults = () => messages.filter((message) => message.type === 'repository.push.result');

it('registers the push capability', async () => {
  const running = worker();
  try {
    await expect
      .poll(() => messages.some((message) => message.type === 'worker.register'), {
        timeout: 10_000,
      })
      .toBe(true);
    const register = messages.find((message) => message.type === 'worker.register');
    const capabilities =
      register?.type === 'worker.register' ? register.payload.capabilities : undefined;
    expect(capabilities).toHaveLength(5);
    expect(capabilities?.at(-1)).toBe('repository.push');
  } finally {
    await running.stop();
  }
});

it('answers repository.push with a result and no journal entry', async () => {
  const { key, head } = await taskWithCommit();
  const branch = taskBranchName(key);
  const push = makeRepositoryPushFixture({
    commandId: randomUUID(),
    payload: {
      projectId: 'project-1',
      relativePath: 'project',
      branch,
      expectedHead: head,
      lastPushedHead: null,
    },
  });
  onMessage = (socket, message) => {
    if (message.type === 'worker.register') socket.send(JSON.stringify(push));
    if (message.type === 'credential.request' && message.commandId === push.commandId)
      reply(socket, {
        type: 'credential.grant',
        commandId: push.commandId,
        payload: {
          token: TOKEN,
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          repository: 'team/project',
        },
      });
  };
  const running = worker();
  try {
    await expect.poll(() => pushResults().length, { timeout: 10_000 }).toBe(1);
    expect(pushResults()[0]).toMatchObject({
      commandId: push.commandId,
      payload: { status: 'succeeded', head },
    });
    expect(await remoteRef(git, TOKEN, 'team/project', `refs/heads/${branch}`)).toBe(head);
    const forCommand = messages.filter(
      (message) =>
        'commandId' in message &&
        message.commandId === push.commandId &&
        message.type !== 'credential.request' &&
        message.type !== 'repository.push.result',
    );
    expect(forCommand).toEqual([]);
  } finally {
    await running.stop();
  }
  expect(new Journal(join(directory, 'state')).get(push.commandId)).toBeNull();
});
