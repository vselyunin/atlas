import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Task, TaskStatus } from '@atlas/contracts';
import { UNREACHABLE_ROUNDS } from '../src/pulls/service.js';
import { resetStandIn } from './support/clone-api.js';
import { connectWorker } from './support/fake-worker.js';
import type { FakeWorker } from './support/fake-worker.js';
import { startGithubWithPulls } from './support/github-pulls.js';
import { pushAndOpen, readTask, until, workRow } from './support/pull-flow.js';
import {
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
import {
  boardSocket,
  createTask,
  endSession,
  moveTask,
  sessionList,
  startSession,
} from './support/work-api.js';

let github: Awaited<ReturnType<typeof startGithubWithPulls>>;
let api: PushApi;
const fakes: FakeWorker[] = [];
const closers: Array<() => void> = [];

// A fresh stand-in per test: its pull requests cannot be reset.
beforeEach(async () => {
  github = await startGithubWithPulls();
  resetStandIn(github);
  api = await startPushApi(github);
}, 30_000);
afterEach(async () => {
  for (const close of closers.splice(0)) close();
  for (const fake of fakes.splice(0)) await fake.close();
  await api.close();
  await github.close();
});

async function worker(push = true) {
  const connected = push ? await connectPushWorker(api.app) : await connectWorker(api.app);
  fakes.push(connected);
  return connected;
}

function expectLocked(response: { statusCode: number; json(): unknown }, message: string): void {
  expect(response.statusCode).toBe(403);
  expect(response.json()).toEqual({ error: { code: 'task_locked', message } });
}

const SESSION_LIVE = 'Stop the session before moving this task';
const PULL_REQUEST_OPEN = 'Close or merge the pull request before moving this task';
const DONE_BY_MERGE = 'This task reaches Done when its pull request is merged';

// A linked task in Working whose session ended after its pull request was opened.
async function openAndEnded(fake: FakeWorker) {
  const linked = await linkedTask(api, fake);
  const runId = await startSession(fake, linked.task);
  const row = await pushAndOpen(api, fake, linked.task.id, commit('a'));
  endSession(fake, linked.task, runId);
  await handled(fake);
  return { ...linked, runId, row };
}

async function current(task: Task): Promise<Task> {
  const found = await readTask(api, task);
  if (!found) throw new Error('The task is gone');
  return found;
}

describe('the task lock', { timeout: 30_000 }, () => {
  it('refuses a move out of Working while the session is live', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    await startSession(fake, task);
    await handled(fake);

    expectLocked(await moveTask(api, task, 'todo'), SESSION_LIVE);
    const after = await current(task);
    expect(after.status).toBe('working');
    expect(after.revision).toBe(task.revision);
    const { items } = await sessionList(api, task);
    expect(items.find((item) => item.taskId === task.id)?.locked).toBe(true);
  });

  it('refuses a move out of Working while the pull request is open', async () => {
    const fake = await worker();
    const { task } = await openAndEnded(fake);
    expectLocked(await moveTask(api, await current(task), 'todo'), PULL_REQUEST_OPEN);
    expect((await current(task)).status).toBe('working');
  });

  it.each<[TaskStatus]>([['backlog'], ['todo'], ['working']])(
    'refuses a move into Done by hand from every column (%s)',
    async (column) => {
      const fake = await worker();
      const linked = await linkedTask(api, fake);
      const task =
        column === 'working'
          ? linked.task
          : await createTask(api, linked.task, { status: column as 'backlog' | 'todo' });
      expectLocked(await moveTask(api, task, 'done'), DONE_BY_MERGE);
      const after = await current(task);
      expect(after.status).toBe(column);
      expect(after.revision).toBe(task.revision);
    },
  );

  it('allows a move out of Working once the pull request is closed', async () => {
    const fake = await worker();
    const { task, row } = await openAndEnded(fake);
    github.pulls.close(row.prNumber ?? 0);
    api.tick();
    await until(() => workRow(api, task.id)?.prState === 'closed', 'The closed pull request');
    expect((await moveTask(api, await current(task), 'todo')).statusCode).toBe(200);
  });

  it('allows a move out of Working once it is unreachable', async () => {
    const fake = await worker();
    const { task, row } = await openAndEnded(fake);
    github.pulls.remove(row.prNumber ?? 0);
    for (let round = 1; round <= UNREACHABLE_ROUNDS; round += 1) {
      api.tick();
      await until(() => workRow(api, task.id)?.unreachableRounds === round, `Round ${round}`);
    }
    expect(workRow(api, task.id)?.prState).toBe('unreachable');
    expect((await moveTask(api, await current(task), 'todo')).statusCode).toBe(200);
  });

  it('allows a move out of Working with no pull request after the session stopped', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    const runId = await startSession(fake, task);
    endSession(fake, task, runId, { stopped: true });
    await handled(fake);
    expect((await moveTask(api, task, 'todo')).statusCode).toBe(200);
  });

  it('allows a reorder inside Working while locked', async () => {
    const fake = await worker();
    const { task, addTask } = await linkedTask(api, fake);
    await startSession(fake, task);
    const other = await addTask('Second task');
    await handled(fake);
    const response = await moveTask(api, await current(task), 'working', null);
    expect(response.statusCode).toBe(200);
    const moved = await current(task);
    expect(moved.position).toBe(1);
    expect((await current(other)).position).toBe(0);
  });

  it('keeps the lock when a push failed', async () => {
    const fake = await worker();
    const { task, addTask } = await openAndEnded(fake);
    reportWork(fake, task.id, commit('b'));
    pushResult(fake, (await nextPush(fake)).commandId, {
      status: 'failed',
      code: 'push_rejected',
    });
    await handled(fake);
    expect(workRow(api, task.id)).toMatchObject({ prState: 'open', errorCode: 'push_rejected' });
    expectLocked(await moveTask(api, await current(task), 'todo'), PULL_REQUEST_OPEN);

    const second = await addTask('No pull request');
    const runId = await startSession(fake, second);
    reportWork(fake, second.id, commit('c'));
    pushResult(fake, (await nextPush(fake)).commandId, { status: 'failed', code: 'git_failed' });
    endSession(fake, second, runId, { stopped: true });
    await handled(fake);
    expect(workRow(api, second.id)).toMatchObject({ prState: null, errorCode: 'git_failed' });
    expect((await moveTask(api, await current(second), 'todo')).statusCode).toBe(200);
  });

  it('stops a locked task’s session', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    const runId = await startSession(fake, task);
    await handled(fake);
    const board = await boardSocket(api, task);
    closers.push(board.close);
    await until(() => board.messages.length > 0, 'The first snapshot');
    board.send({ type: 'stop' });
    const stop = await fake.next('session.stop');
    expect(stop.payload).toEqual({ sessionId: task.id, runId });
    expect(board.messages.filter((message) => message.type === 'error')).toEqual([]);
  });

  it('applies no lock to an unlinked project', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake, { linked: false, relativePath: 'plain' });
    await startSession(fake, task);
    await handled(fake);
    expect((await moveTask(api, task, 'done')).statusCode).toBe(200);
  });

  it('applies no lock to a Worker without the push capability', async () => {
    const fake = await worker(false);
    const { task } = await linkedTask(api, fake);
    await startSession(fake, task);
    await handled(fake);
    expect((await moveTask(api, task, 'done')).statusCode).toBe(200);
  });

  it('lets Atlas move a merged task although the lock holds', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    await startSession(fake, task);
    const row = await pushAndOpen(api, fake, task.id, commit('a'));
    github.pulls.merge(row.prNumber ?? 0);
    api.tick();
    await until(async () => (await readTask(api, task))?.status === 'done', 'The move to Done');
    expect(workRow(api, task.id)?.prState).toBe('merged');
    const { items } = await sessionList(api, task);
    expect(items.find((item) => item.taskId === task.id)).toMatchObject({
      reason: 'working',
      pullRequest: { number: row.prNumber, state: 'merged' },
    });
    expect(items.find((item) => item.taskId === task.id)?.locked).toBeUndefined();
  });
});
