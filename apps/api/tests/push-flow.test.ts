import SQLite from 'better-sqlite3';
import { taskBranchName } from '@atlas/contracts';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PUSH_BACKOFF_MS, PUSH_DEADLINE_MS } from '../src/pulls/service.js';
import { resetStandIn } from './support/clone-api.js';
import { ALL_CAPABILITIES } from './support/fake-worker.js';
import type { FakeWorker } from './support/fake-worker.js';
import { startGithubStandIn } from './support/github-stand-in.js';
import type { GithubStandIn } from './support/github-stand-in.js';
import {
  commit,
  connectPushWorker,
  expectNoPush,
  handled,
  linkedTask,
  nextPush,
  pushResult,
  reportWork,
  startPushApi,
} from './support/push-api.js';
import type { PushApi } from './support/push-api.js';

let github: GithubStandIn;
let api: PushApi;
const fakes: FakeWorker[] = [];

beforeAll(async () => {
  github = await startGithubStandIn();
});
afterAll(async () => {
  await github.close();
});
beforeEach(async () => {
  resetStandIn(github);
  api = await startPushApi(github);
}, 30_000);
afterEach(async () => {
  for (const fake of fakes.splice(0)) await fake.close();
  await api.close();
});

async function worker(options: Parameters<typeof connectPushWorker>[1] = {}) {
  const connected = await connectPushWorker(api.app, options);
  fakes.push(connected);
  return connected;
}

// Reads the database file the API writes, without going through the API.
function query<T>(sql: string, ...parameters: unknown[]): T[] {
  const database = new SQLite(api.dbPath, { readonly: true });
  try {
    return database.prepare(sql).all(...parameters) as T[];
  } finally {
    database.close();
  }
}

function workRow(taskId: string) {
  return query<Record<string, unknown>>('SELECT * FROM task_work WHERE taskId = ?', taskId)[0];
}

async function waitOffline(workerId: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await api.app.inject({
      url: '/api/v1/workers',
      headers: { cookie: api.owner },
    });
    const { items } = response.json<{ items: Array<{ id: string; availability: string }> }>();
    if (items.find((item) => item.id === workerId)?.availability === 'offline') return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('The Worker did not go offline');
}

describe('pushing reported task work', { timeout: 30_000 }, () => {
  it('starts a push only when the reported commit changed', async () => {
    const fake = await worker();
    const { projectId, relativePath, task } = await linkedTask(api, fake);
    reportWork(fake, task.id, commit('a'));
    const push = await nextPush(fake);
    expect(push.payload).toEqual({
      projectId,
      relativePath,
      branch: taskBranchName(task.id),
      expectedHead: commit('a'),
      lastPushedHead: null,
      baseBranch: 'main',
    });

    reportWork(fake, task.id, commit('a'));
    await handled(fake);
    await expectNoPush(fake);

    pushResult(fake, push.commandId, { status: 'succeeded', head: commit('a') });
    reportWork(fake, task.id, commit('a'));
    await handled(fake);
    await expectNoPush(fake);

    reportWork(fake, task.id, commit('b'), 2);
    const next = await nextPush(fake);
    expect(next.commandId).not.toBe(push.commandId);
    expect(next.payload).toMatchObject({
      expectedHead: commit('b'),
      lastPushedHead: commit('a'),
    });
  });

  it('starts no push for work that is not ahead', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    reportWork(fake, task.id, commit('a'), 0);
    await handled(fake);
    api.tick();
    await expectNoPush(fake);
    expect(workRow(task.id)).toMatchObject({ reportedHead: commit('a'), reportedAhead: 0 });
  });

  it('starts no push for an unlinked project', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake, { linked: false });
    reportWork(fake, task.id, commit('a'));
    await handled(fake);
    api.tick();
    await expectNoPush(fake);
    expect(workRow(task.id)).toBeUndefined();
  });

  it('starts no push for a Worker without the push capability', async () => {
    const fake = await worker({ capabilities: ALL_CAPABILITIES });
    const { task } = await linkedTask(api, fake);
    reportWork(fake, task.id, commit('a'));
    await handled(fake);
    api.tick();
    await expectNoPush(fake);
    expect(workRow(task.id)).toBeUndefined();
  });

  it('starts no push for a task of another Worker', async () => {
    const owner = await worker();
    const other = await worker({ workerId: 'atlas:other' });
    const { task } = await linkedTask(api, owner);
    reportWork(other, task.id, commit('a'));
    await handled(other);
    api.tick();
    await expectNoPush(other);
    await expectNoPush(owner);
    expect(workRow(task.id)).toBeUndefined();
  });

  it('never runs two pushes at once in one project', async () => {
    const fake = await worker();
    const { task, addTask } = await linkedTask(api, fake);
    const second = await addTask('Second task');
    reportWork(fake, task.id, commit('a'));
    reportWork(fake, second.id, commit('b'));
    const first = await nextPush(fake);
    expect(first.payload.branch).toBe(taskBranchName(task.id));
    await handled(fake);
    api.tick();
    await expectNoPush(fake);

    pushResult(fake, first.commandId, { status: 'succeeded', head: commit('a') });
    const next = await nextPush(fake);
    expect(next.payload).toMatchObject({
      branch: taskBranchName(second.id),
      expectedHead: commit('b'),
    });
  });

  it('retries after a failure with a back-off', async () => {
    expect(PUSH_BACKOFF_MS).toEqual([60_000, 120_000, 300_000, 900_000, 1_800_000]);
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    reportWork(fake, task.id, commit('a'));
    const first = await nextPush(fake);
    pushResult(fake, first.commandId, { status: 'failed', code: 'git_failed' });
    await handled(fake);
    expect(workRow(task.id)).toMatchObject({
      pendingCommandId: null,
      errorCode: 'git_failed',
      failures: 1,
    });

    api.advance(59_999);
    api.tick();
    await expectNoPush(fake);
    api.advance(1);
    api.tick();
    const second = await nextPush(fake);
    expect(second.payload.expectedHead).toBe(commit('a'));

    pushResult(fake, second.commandId, { status: 'failed', code: 'git_failed' });
    await handled(fake);
    api.advance(119_999);
    api.tick();
    await expectNoPush(fake);
    api.advance(1);
    api.tick();
    const third = await nextPush(fake);
    expect(third.commandId).not.toBe(second.commandId);
  });

  it('starts a new push when the reply was lost', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    reportWork(fake, task.id, commit('a'));
    const lost = await nextPush(fake);

    api.advance(PUSH_DEADLINE_MS - 1);
    api.tick();
    await expectNoPush(fake);
    expect(workRow(task.id)).toMatchObject({ pendingCommandId: lost.commandId });

    api.advance(1);
    api.tick();
    await expectNoPush(fake);
    expect(workRow(task.id)).toMatchObject({
      pendingCommandId: null,
      lostHead: commit('a'),
      errorCode: 'push_lost',
    });

    api.advance(PUSH_BACKOFF_MS[0] ?? 0);
    api.tick();
    const again = await nextPush(fake);
    expect(again.commandId).not.toBe(lost.commandId);
    expect(again.payload).toMatchObject({ expectedHead: commit('a'), lastPushedHead: null });

    const before = workRow(task.id);
    pushResult(fake, lost.commandId, { status: 'succeeded', head: commit('a') });
    await handled(fake);
    expect(workRow(task.id)).toEqual(before);
  });

  it('leases on the lost commit after remote_changed', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    reportWork(fake, task.id, commit('a'));
    const first = await nextPush(fake);
    pushResult(fake, first.commandId, { status: 'succeeded', head: commit('a') });
    await handled(fake);

    // The agent amends: commit B is pushed, but the reply never comes.
    reportWork(fake, task.id, commit('b'));
    const lost = await nextPush(fake);
    expect(lost.payload.lastPushedHead).toBe(commit('a'));
    api.advance(PUSH_DEADLINE_MS);
    api.tick();
    await expectNoPush(fake);

    api.advance(PUSH_BACKOFF_MS[0] ?? 0);
    api.tick();
    const retry = await nextPush(fake);
    expect(retry.payload.lastPushedHead).toBe(commit('a'));
    pushResult(fake, retry.commandId, { status: 'failed', code: 'remote_changed' });
    await handled(fake);

    api.advance(PUSH_BACKOFF_MS[1] ?? 0);
    api.tick();
    const leased = await nextPush(fake);
    expect(leased.payload).toMatchObject({
      expectedHead: commit('b'),
      lastPushedHead: commit('b'),
    });
    expect(workRow(task.id)).toMatchObject({ lostHead: null });
    pushResult(fake, leased.commandId, { status: 'failed', code: 'remote_changed' });
    await handled(fake);

    api.advance(PUSH_BACKOFF_MS[2] ?? 0);
    api.tick();
    const after = await nextPush(fake);
    expect(after.payload.lastPushedHead).toBeNull();
  });

  it('continues after an API restart', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    reportWork(fake, task.id, commit('a'));
    const first = await nextPush(fake);
    pushResult(fake, first.commandId, { status: 'failed', code: 'git_failed' });
    await handled(fake);

    await api.restart();
    fakes.splice(0);
    const again = await worker();
    api.advance(PUSH_BACKOFF_MS[0] ?? 0);
    api.tick();
    const push = await nextPush(again);
    expect(push.commandId).not.toBe(first.commandId);
    expect(push.payload).toMatchObject({
      branch: taskBranchName(task.id),
      expectedHead: commit('a'),
      lastPushedHead: null,
    });
  });

  it('does not send a pending push again on reconnect', async () => {
    const first = await worker();
    const { task } = await linkedTask(api, first);
    reportWork(first, task.id, commit('a'));
    const pending = await nextPush(first);
    await first.close();
    await waitOffline(first.workerId);

    const second = await worker();
    reportWork(second, task.id, commit('a'));
    await handled(second);
    api.advance(PUSH_DEADLINE_MS - 1);
    api.tick();
    await expectNoPush(second);
    expect(workRow(task.id)).toMatchObject({ pendingCommandId: pending.commandId });

    api.advance(1);
    api.tick();
    api.advance(PUSH_BACKOFF_MS[0] ?? 0);
    api.tick();
    const push = await nextPush(second);
    expect(push.commandId).not.toBe(pending.commandId);
  });

  it('never touches the project state', async () => {
    const fake = await worker();
    const { projectId, task } = await linkedTask(api, fake);
    const operationsBefore = query('SELECT * FROM operations');
    const projectBefore = query('SELECT * FROM projects WHERE id = ?', projectId);

    reportWork(fake, task.id, commit('a'));
    const failed = await nextPush(fake);
    pushResult(fake, failed.commandId, { status: 'failed', code: 'push_rejected' });
    await handled(fake);
    api.advance(PUSH_BACKOFF_MS[0] ?? 0);
    api.tick();
    const succeeded = await nextPush(fake);
    pushResult(fake, succeeded.commandId, { status: 'succeeded', head: commit('a') });
    await handled(fake);

    expect(workRow(task.id)).toMatchObject({ pushedHead: commit('a'), failures: 0 });
    expect(query('SELECT * FROM operations')).toEqual(operationsBefore);
    expect(query('SELECT * FROM projects WHERE id = ?', projectId)).toEqual(projectBefore);
    const response = await api.app.inject({
      url: `/api/v1/projects/${projectId}`,
      headers: { cookie: api.owner },
    });
    expect(response.json<{ project: { state: string } }>().project.state).toBe('ready');
  });

  it('keeps the token out of the database and the log', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    reportWork(fake, task.id, commit('a'));
    const push = await nextPush(fake);
    const reply = await fake.requestCredential(push.commandId);
    expect(reply.type).toBe('credential.grant');
    if (reply.type !== 'credential.grant') return;
    const { token } = reply.payload;
    pushResult(fake, push.commandId, { status: 'failed', code: 'git_failed' });
    await handled(fake);
    api.advance(PUSH_BACKOFF_MS[0] ?? 0);
    api.tick();
    const next = await nextPush(fake);
    pushResult(fake, next.commandId, { status: 'succeeded', head: commit('a') });
    await handled(fake);

    const tables = query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    );
    const dump = JSON.stringify(
      tables.map(({ name }) => query(`SELECT * FROM "${name.replaceAll('"', '""')}"`)),
    );
    const log = api.logLines.join('\n');
    expect(log).toContain('"rights":"contents:write"');
    expect(log).toContain('A task push failed');
    for (const secret of [
      token,
      Buffer.from(token).toString('base64'),
      Buffer.from(`x-access-token:${token}`).toString('base64'),
    ]) {
      expect(dump).not.toContain(secret);
      expect(log).not.toContain(secret);
    }
    const failedLine = api.logLines.find((line) => line.includes('A task push failed')) ?? '';
    const failed = JSON.parse(failedLine) as Record<string, unknown>;
    expect(failed).toMatchObject({
      taskId: task.id,
      commandId: push.commandId,
      code: 'git_failed',
    });
  });
});
