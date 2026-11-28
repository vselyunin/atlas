import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Task } from '@atlas/contracts';
import { PUSH_BACKOFF_MS } from '../src/pulls/service.js';
import { resetStandIn } from './support/clone-api.js';
import type { FakeWorker } from './support/fake-worker.js';
import { startGithubWithPulls } from './support/github-pulls.js';
import { workRow } from './support/pull-flow.js';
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
import { endSession, sessionList, startSession } from './support/work-api.js';

// A `head_moved` push waits out the back-off without showing a failure, and a report that wants
// no push any more clears a push failure.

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

async function summaryOf(task: Task) {
  const { items } = await sessionList(api, task);
  return items.find((item) => item.taskId === task.id);
}

describe('a push whose branch moved', { timeout: 30_000 }, () => {
  it('waits out the back-off without a new report and shows no failure', async () => {
    fake = await connectPushWorker(api.app);
    const { task } = await linkedTask(api, fake);
    endSession(fake, task, await startSession(fake, task));
    reportWork(fake, task.id, commit('a'));
    pushResult(fake, (await nextPush(fake)).commandId, { status: 'failed', code: 'head_moved' });
    await handled(fake);
    expect(workRow(api, task.id)).toMatchObject({ errorCode: null, failures: 1 });
    expect(await summaryOf(task)).toMatchObject({ status: 'working', reason: 'pushing' });

    api.tick();
    await expectNoPush(fake);
    api.advance((PUSH_BACKOFF_MS[0] ?? 0) - 1);
    api.tick();
    await expectNoPush(fake);

    api.advance(1);
    api.tick();
    const retry = await nextPush(fake);
    expect(retry.payload.expectedHead).toBe(commit('a'));
    pushResult(fake, retry.commandId, { status: 'failed', code: 'head_moved' });
    await handled(fake);
    // The wait grows as after a failure.
    expect(workRow(api, task.id)).toMatchObject({ errorCode: null, failures: 2 });
    api.advance(PUSH_BACKOFF_MS[0] ?? 0);
    api.tick();
    await expectNoPush(fake);
  });

  it('pushes the new commit of the next report at once', async () => {
    fake = await connectPushWorker(api.app);
    const { task } = await linkedTask(api, fake);
    endSession(fake, task, await startSession(fake, task));
    reportWork(fake, task.id, commit('a'));
    pushResult(fake, (await nextPush(fake)).commandId, { status: 'failed', code: 'head_moved' });
    await handled(fake);

    reportWork(fake, task.id, commit('b'), 2);
    const next = await nextPush(fake);
    expect(next.payload.expectedHead).toBe(commit('b'));
  });
});

describe('a commit reported while a refused push was pending', { timeout: 30_000 }, () => {
  it('is pushed at once when the push answers head_moved', async () => {
    fake = await connectPushWorker(api.app);
    const { task } = await linkedTask(api, fake);
    endSession(fake, task, await startSession(fake, task));
    reportWork(fake, task.id, commit('a'));
    const first = await nextPush(fake);
    reportWork(fake, task.id, commit('b'), 2);
    await handled(fake);
    pushResult(fake, first.commandId, { status: 'failed', code: 'head_moved' });

    const next = await nextPush(fake);
    expect(next.payload.expectedHead).toBe(commit('b'));
    expect(workRow(api, task.id)).toMatchObject({ errorCode: null, nextAttemptAt: null });
  });

  it('is pushed at once also after an earlier head_moved wait', async () => {
    fake = await connectPushWorker(api.app);
    const { task } = await linkedTask(api, fake);
    endSession(fake, task, await startSession(fake, task));
    reportWork(fake, task.id, commit('a'));
    pushResult(fake, (await nextPush(fake)).commandId, { status: 'failed', code: 'head_moved' });
    await handled(fake);
    api.advance(PUSH_BACKOFF_MS[0] ?? 0);
    api.tick();
    const retry = await nextPush(fake);
    reportWork(fake, task.id, commit('b'), 2);
    await handled(fake);
    pushResult(fake, retry.commandId, { status: 'failed', code: 'head_moved' });

    const next = await nextPush(fake);
    expect(next.payload.expectedHead).toBe(commit('b'));
  });
});

describe('a report that wants no push after a failed one', { timeout: 30_000 }, () => {
  it('clears the failure when the branch has nothing ahead', async () => {
    fake = await connectPushWorker(api.app);
    const { task } = await linkedTask(api, fake);
    endSession(fake, task, await startSession(fake, task));
    reportWork(fake, task.id, commit('a'));
    pushResult(fake, (await nextPush(fake)).commandId, { status: 'failed', code: 'git_failed' });
    await handled(fake);
    expect(await summaryOf(task)).toMatchObject({ status: 'problem', reason: 'push_failed' });

    reportWork(fake, task.id, commit('a'), 0);
    await handled(fake);
    expect(workRow(api, task.id)).toMatchObject({
      errorCode: null,
      failures: 0,
      nextAttemptAt: null,
    });
    expect((await summaryOf(task))?.status).not.toBe('problem');
  });

  it('clears the failure when the branch is back at the pushed commit', async () => {
    fake = await connectPushWorker(api.app);
    const { task } = await linkedTask(api, fake);
    endSession(fake, task, await startSession(fake, task));
    reportWork(fake, task.id, commit('a'));
    pushResult(fake, (await nextPush(fake)).commandId, { status: 'succeeded', head: commit('a') });
    await handled(fake);
    reportWork(fake, task.id, commit('b'), 2);
    pushResult(fake, (await nextPush(fake)).commandId, {
      status: 'failed',
      code: 'push_rejected',
    });
    await handled(fake);
    expect(workRow(api, task.id)).toMatchObject({ errorCode: 'push_rejected' });

    reportWork(fake, task.id, commit('a'));
    await handled(fake);
    expect(workRow(api, task.id)).toMatchObject({ errorCode: null, failures: 0 });
    expect((await summaryOf(task))?.reason).not.toBe('push_failed');
    api.tick();
    await expectNoPush(fake);
  });
});
