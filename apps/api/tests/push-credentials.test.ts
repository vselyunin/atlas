import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import WebSocket from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/client.js';
import { githubLinks, projects, tasks, versions, workers } from '../src/db/schema.js';
import { AppFile } from '../src/github/app-file.js';
import { GitHubClient } from '../src/github/client.js';
import { CredentialBroker, PUSH_HOLD_MS } from '../src/github/credentials.js';
import type { BrokerTimers } from '../src/github/credentials.js';
import { PUSH_DEADLINE_MS } from '../src/pulls/service.js';
import { TaskWorkStore } from '../src/pulls/store.js';
import { REPOSITORY, resetStandIn } from './support/clone-api.js';
import type { FakeWorker } from './support/fake-worker.js';
import { startGithubStandIn } from './support/github-stand-in.js';
import type { GithubStandIn } from './support/github-stand-in.js';
import {
  START,
  commit,
  connectPushWorker,
  handled,
  linkedTask,
  nextPush,
  pushResult,
  reportWork,
  startPushApi,
} from './support/push-api.js';
import type { PushApi } from './support/push-api.js';

let github: GithubStandIn;

beforeAll(async () => {
  github = await startGithubStandIn();
});
afterAll(async () => {
  await github.close();
});

function contentsTokens() {
  return [...github.state.installationTokens.values()].filter(
    (token) => 'contents' in token.permissions,
  );
}

function contentsMints() {
  return github.state.requests.filter(
    (request) =>
      request.method === 'POST' &&
      request.path.endsWith('/access_tokens') &&
      JSON.stringify(request.body).includes('"contents"'),
  );
}

async function until(check: () => boolean) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Condition not reached');
}

describe('push credentials over the Worker socket', { timeout: 30_000 }, () => {
  let api: PushApi;
  const fakes: FakeWorker[] = [];

  async function worker(options: Parameters<typeof connectPushWorker>[1] = {}) {
    const connected = await connectPushWorker(api.app, options);
    fakes.push(connected);
    return connected;
  }

  // A linked task with one push pending.
  async function pendingPush(fake: FakeWorker) {
    const { task } = await linkedTask(api, fake);
    reportWork(fake, task.id, commit('a'));
    return { task, push: await nextPush(fake) };
  }

  beforeEach(async () => {
    resetStandIn(github);
    api = await startPushApi(github);
  }, 30_000);
  afterEach(async () => {
    for (const fake of fakes.splice(0)) await fake.close();
    await api.close();
  });

  it('refuses a push credential without its pending row', async () => {
    const fake = await worker();
    const unknown = await fake.requestCredential('no-such-push');
    expect(unknown).toMatchObject({
      type: 'credential.refusal',
      payload: { code: 'unknown_command' },
    });

    const { push: finished } = await pendingPush(fake);
    pushResult(fake, finished.commandId, { status: 'failed', code: 'git_failed' });
    await handled(fake);
    expect(await fake.requestCredential(finished.commandId)).toMatchObject({
      type: 'credential.refusal',
      payload: { code: 'unknown_command' },
    });

    const second = await linkedTask(api, fake, { relativePath: 'second' });
    reportWork(fake, second.task.id, commit('b'));
    const late = await nextPush(fake);
    api.advance(PUSH_DEADLINE_MS + 1);
    expect(await fake.requestCredential(late.commandId)).toMatchObject({
      type: 'credential.refusal',
      payload: { code: 'command_finished' },
    });
    expect(contentsMints()).toEqual([]);
    expect(contentsTokens()).toEqual([]);
  });

  it('refuses a push credential on another connection', async () => {
    const fake = await worker();
    const other = await worker({ workerId: 'atlas:other' });
    const { push } = await pendingPush(fake);
    expect(await other.requestCredential(push.commandId)).toMatchObject({
      type: 'credential.refusal',
      payload: { code: 'wrong_connection' },
    });
    expect(contentsMints()).toEqual([]);
  });

  it('refuses a second request', async () => {
    const fake = await worker();
    const { push } = await pendingPush(fake);
    expect((await fake.requestCredential(push.commandId)).type).toBe('credential.grant');
    expect(await fake.requestCredential(push.commandId)).toMatchObject({
      type: 'credential.refusal',
      payload: { code: 'already_granted' },
    });
    expect(contentsMints()).toHaveLength(1);
  });

  it('grants Contents write for a push and Contents read for a clone', async () => {
    const fake = await worker();
    const { push } = await pendingPush(fake);
    const pushReply = await fake.requestCredential(push.commandId);
    if (pushReply.type !== 'credential.grant') throw new Error('No push grant');
    expect(pushReply.payload.repository).toBe(REPOSITORY.fullName);
    const pushToken = github.state.installationTokens.get(pushReply.payload.token);
    expect(pushToken?.permissions).toEqual({ contents: 'write' });
    expect(pushToken?.repositoryIds).toEqual([REPOSITORY.id]);

    const created = await api.create({
      mode: 'local',
      workerId: fake.workerId,
      relativePath: 'clone',
      githubRepositoryId: REPOSITORY.id,
    });
    expect(created.statusCode).toBe(202);
    const clone = await fake.next('command.dispatch');
    const cloneReply = await fake.requestCredential(clone.commandId);
    if (cloneReply.type !== 'credential.grant') throw new Error('No clone grant');
    const cloneToken = github.state.installationTokens.get(cloneReply.payload.token);
    expect(cloneToken?.permissions).toEqual({ contents: 'read' });
    expect(cloneToken?.repositoryIds).toEqual([REPOSITORY.id]);
    expect(api.logLines.join('\n')).toContain('"rights":"contents:read"');
    expect(api.logLines.join('\n')).toContain('"rights":"contents:write"');
  });

  it('revokes the push token on the result', async () => {
    const fake = await worker();
    const { push } = await pendingPush(fake);
    const reply = await fake.requestCredential(push.commandId);
    if (reply.type !== 'credential.grant') throw new Error('No push grant');
    expect(github.state.installationTokens.has(reply.payload.token)).toBe(true);
    pushResult(fake, push.commandId, { status: 'succeeded', head: commit('a') });
    await until(() => !github.state.installationTokens.has(reply.payload.token));
  });
});

describe('the push token without a result', () => {
  type Pending = { callback: () => void; due: number; cleared: boolean; fired: boolean };
  let clock: number;
  let timers: Pending[];
  let directory: string;
  let database: ReturnType<typeof openDatabase>;
  const log = {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  } as unknown as FastifyBaseLogger;
  const fakeTimers: BrokerTimers = {
    set(callback, ms) {
      const pending = { callback, due: clock + ms, cleared: false, fired: false };
      timers.push(pending);
      return { clear: () => (pending.cleared = true) };
    },
  };

  function advance(ms: number) {
    clock += ms;
    for (const timer of [...timers]) {
      if (!timer.cleared && !timer.fired && timer.due <= clock) {
        timer.fired = true;
        timer.callback();
      }
    }
  }

  beforeEach(() => {
    resetStandIn(github);
    clock = START;
    timers = [];
    directory = mkdtempSync(join(tmpdir(), 'atlas-push-broker-'));
    writeFileSync(join(directory, 'github-app.json'), JSON.stringify(github.secrets));
    const stamp = new Date(START).toISOString();
    database = openDatabase(':memory:', () => new Date(clock).toISOString());
    const { db } = database;
    db.insert(workers)
      .values({
        id: 'atlas:test',
        name: 'Test',
        kind: 'atlas',
        availability: 'online',
        lastSeenAt: stamp,
        workspaceRoot: '/tmp/atlas-test',
        capabilities: [
          'repository.init',
          'agent.session',
          'repository.clone',
          'agent.session.status',
          'repository.push',
        ],
      })
      .run();
    db.insert(projects)
      .values({
        id: 'project-1',
        name: 'Cloned',
        repository: {
          mode: 'local',
          workerId: 'atlas:test',
          relativePath: 'repo',
          localPath: '/tmp/atlas-test/repo',
        },
        state: 'ready',
        operationId: null,
        createdAt: stamp,
        updatedAt: stamp,
      })
      .run();
    db.insert(versions)
      .values({ id: 'version-1', projectId: 'project-1', name: 'v1', createdAt: stamp })
      .run();
    db.insert(tasks)
      .values({
        id: 'task-1',
        projectId: 'project-1',
        versionId: 'version-1',
        title: 'Task',
        description: '',
        status: 'working',
        type: 'task',
        priority: 'medium',
        assigneeId: null,
        position: 0,
        revision: 1,
        createdAt: stamp,
        updatedAt: stamp,
      })
      .run();
    db.insert(githubLinks)
      .values({
        projectId: 'project-1',
        repositoryId: REPOSITORY.id,
        fullName: REPOSITORY.fullName,
        defaultBranch: 'main',
        createdAt: stamp,
      })
      .run();
  });
  afterEach(() => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it('revokes the push token after the hold time', async () => {
    expect(PUSH_HOLD_MS).toBe(6 * 60_000);
    const context = { db: database.db, now: () => new Date(clock).toISOString() };
    const store = new TaskWorkStore(context);
    store.upsert('task-1', REPOSITORY.id, {
      reportedHead: commit('a'),
      reportedAhead: 1,
      pendingCommandId: 'push-1',
      pendingWorkerId: 'atlas:test',
      pendingHead: commit('a'),
      pendingDeadline: new Date(START + PUSH_DEADLINE_MS).toISOString(),
    });
    const broker = new CredentialBroker({
      context,
      log,
      github: {
        appFile: new AppFile(join(directory, 'github-app.json')),
        client: new GitHubClient({ apiUrl: github.apiUrl, webUrl: github.webUrl }),
      },
      timers: fakeTimers,
      pushes: store,
    });
    const socket = { readyState: WebSocket.OPEN } as WebSocket;
    broker.noteDispatch('push-1', socket);
    const { token } = await broker.request('push-1', 'atlas:test', socket);
    expect(github.state.installationTokens.get(token)?.permissions).toEqual({
      contents: 'write',
    });
    advance(PUSH_HOLD_MS - 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(github.state.installationTokens.has(token)).toBe(true);
    advance(1);
    await until(() => !github.state.installationTokens.has(token));
    await broker.close();
  });
});
