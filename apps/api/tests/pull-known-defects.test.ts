import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Task } from '@atlas/contracts';
import { resetStandIn } from './support/clone-api.js';
import type { FakeWorker } from './support/fake-worker.js';
import { startGithubWithPulls } from './support/github-pulls.js';
import {
  pause,
  pushAndOpen,
  pushCommit,
  query,
  readTask,
  until,
  workRow,
} from './support/pull-flow.js';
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
import { moveTask } from './support/work-api.js';

// Three defects of the task pull request work that were known and left open when it merged.

let github: Awaited<ReturnType<typeof startGithubWithPulls>>;
let api: PushApi;
let fake: FakeWorker | undefined;

beforeEach(async () => {
  github = await startGithubWithPulls();
  resetStandIn(github);
  api = await startPushApi(github);
}, 30_000);
afterEach(async () => {
  await fake?.close();
  fake = undefined;
  await api.close();
  await github.close();
});

async function current(task: Task): Promise<Task> {
  const found = await readTask(api, task);
  if (!found) throw new Error('The task is gone');
  return found;
}

const reportedHead = (taskId: string) =>
  query<{ reportedHead: string | null }>(
    api,
    'SELECT reportedHead FROM task_work WHERE taskId = ?',
    taskId,
  )[0]?.reportedHead;

const stepFailures = () =>
  api.logLines.filter((line) => line.includes('A task pull request step failed')).length;

describe('a merged task moved out of Done', { timeout: 30_000 }, () => {
  it('cannot go back to Done by hand once it has a newer commit', async () => {
    fake = await connectPushWorker(api.app);
    const { task } = await linkedTask(api, fake);
    const row = await pushAndOpen(api, fake, task.id, commit('a'));
    github.pulls.merge(row.prNumber ?? 0);
    api.tick();
    await until(async () => (await current(task)).status === 'done', 'The move to Done');
    expect((await moveTask(api, await current(task), 'todo')).statusCode).toBe(200);

    // A commit that is reported and being pushed.
    reportWork(fake, task.id, commit('b'));
    const push = await nextPush(fake);
    const whilePushing = await moveTask(api, await current(task), 'done');
    expect(whilePushing.statusCode).toBe(403);
    expect(whilePushing.json()).toMatchObject({ error: { code: 'task_locked' } });

    // Pushed, with its pull request not opened yet.
    github.pulls.failNext(500);
    pushResult(fake, push.commandId, { status: 'succeeded', head: commit('b') });
    await until(() => workRow(api, task.id)?.errorCode === 'github_unavailable', 'Step failure');
    expect(workRow(api, task.id)?.prState).toBe('merged');
    const beforePullRequest = await moveTask(api, await current(task), 'done');
    expect(beforePullRequest.statusCode).toBe(403);
    expect((await current(task)).status).toBe('todo');
  });
});

describe('a report without a readable commit', { timeout: 30_000 }, () => {
  it('leaves the reported commit and a stored push failure as they are', async () => {
    fake = await connectPushWorker(api.app);
    const { task } = await linkedTask(api, fake);
    reportWork(fake, task.id, commit('a'));
    const push = await nextPush(fake);
    pushResult(fake, push.commandId, { status: 'failed', code: 'remote_changed' });
    await handled(fake);
    expect(workRow(api, task.id)?.errorCode).toBe('remote_changed');
    const before = workRow(api, task.id);

    reportWork(fake, task.id, null, 0);
    await handled(fake);

    expect(workRow(api, task.id)).toMatchObject({
      errorCode: 'remote_changed',
      failures: before?.failures,
      nextAttemptAt: before?.nextAttemptAt,
    });
    expect(reportedHead(task.id)).toBe(commit('a'));
  });

  it('still resets the reported commit when no push failure is stored', async () => {
    fake = await connectPushWorker(api.app);
    const { task } = await linkedTask(api, fake);
    reportWork(fake, task.id, null, 0);
    await handled(fake);
    expect(workRow(api, task.id)).toMatchObject({ pushedHead: null, errorCode: null });
    expect(reportedHead(task.id)).toBeNull();

    await pushCommit(fake, task.id, commit('a'));
    reportWork(fake, task.id, null, 0);
    await handled(fake);
    expect(workRow(api, task.id)).toMatchObject({ pushedHead: commit('a'), errorCode: null });
    expect(reportedHead(task.id)).toBeNull();
  });
});

describe('a pull request step that fails beside a stored push failure', { timeout: 30_000 }, () => {
  it('waits longer after each failure instead of running on every tick', async () => {
    fake = await connectPushWorker(api.app);
    const { task } = await linkedTask(api, fake);
    const row = await pushAndOpen(api, fake, task.id, commit('a'));
    github.pulls.close(row.prNumber ?? 0);
    api.tick();
    await until(() => workRow(api, task.id)?.prState === 'closed', 'The closed pull request');
    // The push of b succeeds and its pull request step fails; the push of c is then refused.
    github.pulls.failNext(500);
    await pushCommit(fake, task.id, commit('b'));
    await until(() => workRow(api, task.id)?.errorCode === 'github_unavailable', 'Step failure');
    reportWork(fake, task.id, commit('c'));
    const refused = await nextPush(fake);
    pushResult(fake, refused.commandId, { status: 'failed', code: 'remote_changed' });
    await handled(fake);
    const worker = fake;
    api.advance(30_000);
    github.pulls.failNext(500);
    api.tick();
    await until(() => stepFailures() === 2, 'The second step failure');

    // Ticks inside the step's own wait of one minute do not run it: a step that ran now would
    // open the pull request.
    api.tick();
    api.advance(20_000);
    api.tick();
    await pause();
    expect(stepFailures()).toBe(2);
    expect(workRow(api, task.id)?.prState).toBe('closed');

    // The push is tried again at the same times and refused again; the step runs once no push
    // is under way.
    const refuseRetry = async () => {
      api.tick();
      const retry = await nextPush(worker);
      pushResult(worker, retry.commandId, { status: 'failed', code: 'remote_changed' });
      await handled(worker);
    };

    // After the minute it runs and fails again; the next wait is two minutes.
    api.advance(40_000);
    await refuseRetry();
    github.pulls.failNext(500);
    api.tick();
    await until(() => stepFailures() === 3, 'The third step failure');
    api.advance(110_000);
    api.tick();
    await pause();
    expect(stepFailures()).toBe(3);
    expect(workRow(api, task.id)?.prState).toBe('closed');
    api.advance(10_000);
    await refuseRetry();
    github.pulls.failNext(500);
    api.tick();
    await until(() => stepFailures() === 4, 'The fourth step failure');
    expect(workRow(api, task.id)).toMatchObject({
      errorCode: 'remote_changed',
      prState: 'closed',
      pushedHead: commit('b'),
    });

    // The wait belongs to the push failure: once the agent's branch is back at the pushed commit
    // the failure is cleared, and the step runs on the next tick, long before its wait ends.
    reportWork(worker, task.id, commit('b'));
    await handled(worker);
    expect(workRow(api, task.id)?.errorCode).toBeNull();
    api.tick();
    await until(() => workRow(api, task.id)?.prState === 'open', 'The pull request, at once');
    github.pulls.close(workRow(api, task.id)?.prNumber ?? 0);
  });

  it('ends its wait with a step that works', async () => {
    fake = await connectPushWorker(api.app);
    const worker = fake;
    const { task } = await linkedTask(api, fake);
    const row = await pushAndOpen(api, fake, task.id, commit('a'));
    github.pulls.close(row.prNumber ?? 0);
    api.tick();
    await until(() => workRow(api, task.id)?.prState === 'closed', 'The closed pull request');
    github.pulls.failNext(500);
    await pushCommit(fake, task.id, commit('b'));
    await until(() => workRow(api, task.id)?.errorCode === 'github_unavailable', 'Step failure');
    reportWork(fake, task.id, commit('c'));
    const refused = await nextPush(fake);
    pushResult(fake, refused.commandId, { status: 'failed', code: 'remote_changed' });
    await handled(fake);
    api.advance(30_000);
    github.pulls.failNext(500);
    api.tick();
    await until(() => stepFailures() === 2, 'The second step failure');
    const refuseRetry = async () => {
      api.tick();
      const retry = await nextPush(worker);
      pushResult(worker, retry.commandId, { status: 'failed', code: 'remote_changed' });
      await handled(worker);
    };

    // A step that works ends the wait.
    api.advance(60_000);
    await refuseRetry();
    api.tick();
    await until(() => workRow(api, task.id)?.prState === 'open', 'The opened pull request');
  });
});
