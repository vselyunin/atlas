import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetStandIn } from './support/clone-api.js';
import type { FakeWorker } from './support/fake-worker.js';
import { startGithubWithPulls } from './support/github-pulls.js';
import { pause, pushAndOpen, pushCommit, until, workRow } from './support/pull-flow.js';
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

// A failed pull request step leaves a stored push failure in place while that push is still
// wanted, so a refused lease still decides the next push.

let github: Awaited<ReturnType<typeof startGithubWithPulls>>;
let api: PushApi;
const fakes: FakeWorker[] = [];

// A fresh stand-in per test: its pull requests cannot be reset.
beforeEach(async () => {
  github = await startGithubWithPulls();
  resetStandIn(github);
  api = await startPushApi(github);
}, 30_000);
afterEach(async () => {
  for (const fake of fakes.splice(0)) await fake.close();
  await api.close();
  await github.close();
});

const stepFailures = () =>
  api.logLines.filter((line) => line.includes('A task pull request step failed')).length;

describe('a pull request step failure after a refused lease', { timeout: 30_000 }, () => {
  it('keeps remote_changed, and the retry pushes without a lease', async () => {
    const fake = await connectPushWorker(api.app);
    fakes.push(fake);
    const { task } = await linkedTask(api, fake);
    const row = await pushAndOpen(api, fake, task.id, commit('a'));
    github.pulls.close(row.prNumber ?? 0);
    api.tick();
    await until(() => workRow(api, task.id)?.prState === 'closed', 'The closed pull request');

    // The push of b succeeds; its pull request step fails.
    github.pulls.failNext(500);
    await pushCommit(fake, task.id, commit('b'));
    await until(() => workRow(api, task.id)?.errorCode === 'github_unavailable', 'Step failure');

    // The push of c is refused as a stale lease.
    reportWork(fake, task.id, commit('c'));
    const refused = await nextPush(fake);
    pushResult(fake, refused.commandId, { status: 'failed', code: 'remote_changed' });
    await handled(fake);
    expect(workRow(api, task.id)?.errorCode).toBe('remote_changed');

    // Before the push's back-off ends, the pull request step runs and fails again.
    api.advance(30_000);
    github.pulls.failNext(500);
    api.tick();
    await until(() => stepFailures() === 2, 'The second step failure');
    await pause();
    expect(workRow(api, task.id)).toMatchObject({
      errorCode: 'remote_changed',
      pushedHead: commit('b'),
    });

    api.advance(30_000);
    api.tick();
    const retry = await nextPush(fake);
    expect(retry.payload).toMatchObject({ expectedHead: commit('c'), lastPushedHead: null });
  });
});
