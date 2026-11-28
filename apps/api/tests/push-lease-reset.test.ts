import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Task } from '@atlas/contracts';
import { PUSH_BACKOFF_MS } from '../src/pulls/service.js';
import { resetStandIn } from './support/clone-api.js';
import type { FakeWorker } from './support/fake-worker.js';
import { startGithubWithPulls } from './support/github-pulls.js';
import { pushAndOpen, readTask, until, workRow } from './support/pull-flow.js';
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

// GitHub may delete a task branch after a merge or a close; Git then refuses the lease on the
// commit Atlas pushed last as stale on every try. Without an open pull request the next push goes
// without a lease, which only creates the branch or moves it forward.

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

describe('a refused lease', { timeout: 30_000 }, () => {
  it('is dropped after a merge, and a diverged branch keeps failing with the back-off', async () => {
    fake = await connectPushWorker(api.app);
    const { task } = await linkedTask(api, fake);
    endSession(fake, task, await startSession(fake, task));
    const row = await pushAndOpen(api, fake, task.id, commit('a'));
    github.pulls.merge(row.prNumber ?? 0);
    api.tick();
    await until(async () => (await readTask(api, task))?.status === 'done', 'The move to Done');

    // The branch was deleted on GitHub after the merge: the lease is stale.
    reportWork(fake, task.id, commit('b'), 2);
    const leased = await nextPush(fake);
    expect(leased.payload.lastPushedHead).toBe(commit('a'));
    pushResult(fake, leased.commandId, { status: 'failed', code: 'remote_changed' });
    await handled(fake);
    api.tick();
    await expectNoPush(fake);

    api.advance(PUSH_BACKOFF_MS[0] ?? 0);
    api.tick();
    const plain = await nextPush(fake);
    expect(plain.payload).toMatchObject({ expectedHead: commit('b'), lastPushedHead: null });

    // A branch someone else moved is refused again: shown as a failure, waiting longer.
    pushResult(fake, plain.commandId, { status: 'failed', code: 'remote_changed' });
    await handled(fake);
    expect(workRow(api, task.id)).toMatchObject({ errorCode: 'remote_changed', failures: 2 });
    expect(await summaryOf(task)).toMatchObject({ status: 'problem', reason: 'push_failed' });
    api.advance(PUSH_BACKOFF_MS[0] ?? 0);
    api.tick();
    await expectNoPush(fake);
    api.advance((PUSH_BACKOFF_MS[1] ?? 0) - (PUSH_BACKOFF_MS[0] ?? 0));
    api.tick();
    const again = await nextPush(fake);
    expect(again.payload.lastPushedHead).toBeNull();

    // The plain push that succeeds opens a new pull request.
    pushResult(fake, again.commandId, { status: 'succeeded', head: commit('b') });
    await until(() => {
      const latest = workRow(api, task.id);
      return latest?.prState === 'open' && latest.prHead === commit('b');
    }, 'A new pull request');
    expect(workRow(api, task.id)).toMatchObject({ errorCode: null, pushedHead: commit('b') });
  });

  it('is kept while the pull request is open', async () => {
    fake = await connectPushWorker(api.app);
    const { task } = await linkedTask(api, fake);
    endSession(fake, task, await startSession(fake, task));
    await pushAndOpen(api, fake, task.id, commit('a'));

    reportWork(fake, task.id, commit('b'), 2);
    const leased = await nextPush(fake);
    expect(leased.payload.lastPushedHead).toBe(commit('a'));
    pushResult(fake, leased.commandId, { status: 'failed', code: 'remote_changed' });
    await handled(fake);

    api.advance(PUSH_BACKOFF_MS[0] ?? 0);
    api.tick();
    const retry = await nextPush(fake);
    expect(retry.payload.lastPushedHead).toBe(commit('a'));
  });
});
