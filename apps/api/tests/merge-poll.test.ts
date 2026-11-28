import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UNREACHABLE_ROUNDS } from '../src/pulls/service.js';
import { resetStandIn } from './support/clone-api.js';
import type { FakeWorker } from './support/fake-worker.js';
import { startGithubWithPulls } from './support/github-pulls.js';
import {
  listTasks,
  pause,
  pullRequestMints,
  pushAndOpen,
  readTask,
  until,
  workRow,
} from './support/pull-flow.js';
import { commit, connectPushWorker, linkedTask, startPushApi } from './support/push-api.js';
import type { PushApi } from './support/push-api.js';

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

async function worker() {
  const connected = await connectPushWorker(api.app);
  fakes.push(connected);
  return connected;
}

// The poll's reads of single pull requests.
const reads = () =>
  github.pulls.requests.filter(
    (request) => request.method === 'GET' && /\/pulls\/\d+$/.test(request.path),
  );

describe('the merge poll', { timeout: 30_000 }, () => {
  it('moves a merged task to the end of Done', async () => {
    const fake = await worker();
    const { task, addTask } = await linkedTask(api, fake);
    const start = await fake.next('session.start');
    fake.send({
      type: 'session.started',
      payload: {
        sessionId: task.id,
        runId: start.payload.runId,
        branch: `atlas/task-${task.id}`,
        worktreePath: '/wt',
      },
    });
    const other = await addTask('Merged first');
    await fake.next('session.start');

    const otherRow = await pushAndOpen(api, fake, other.id, commit('b'));
    github.pulls.merge(otherRow.prNumber ?? 0);
    api.tick();
    await until(async () => (await readTask(api, other))?.status === 'done', 'The first merge');

    const row = await pushAndOpen(api, fake, task.id, commit('a'));
    github.pulls.merge(row.prNumber ?? 0);
    api.tick();
    await until(async () => (await readTask(api, task))?.status === 'done', 'The move to Done');

    const done = (await listTasks(api, task)).filter((item) => item.status === 'done');
    expect(done.map((item) => item.id)).toEqual([other.id, task.id]);
    expect((await readTask(api, task))?.position).toBe(1);
    expect(workRow(api, task.id)).toMatchObject({ prState: 'merged' });
    await pause();
    expect(fake.pending().filter((message) => message.type === 'session.stop')).toEqual([]);
  });

  it('marks a closed pull request and leaves the card in Working', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    const row = await pushAndOpen(api, fake, task.id, commit('a'));
    github.pulls.close(row.prNumber ?? 0);
    api.tick();
    await until(() => workRow(api, task.id)?.prState === 'closed', 'The closed pull request');
    expect((await readTask(api, task))?.status).toBe('working');
  });

  it('gives up on an unreachable pull request after five rounds', async () => {
    expect(UNREACHABLE_ROUNDS).toBe(5);
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    const row = await pushAndOpen(api, fake, task.id, commit('a'));
    github.pulls.remove(row.prNumber ?? 0);

    for (let round = 1; round < UNREACHABLE_ROUNDS; round += 1) {
      api.tick();
      await until(() => workRow(api, task.id)?.unreachableRounds === round, `Round ${round}`);
      expect(workRow(api, task.id)?.prState).toBe('open');
    }
    api.tick();
    await until(() => workRow(api, task.id)?.prState === 'unreachable', 'The last round');
    expect(workRow(api, task.id)?.unreachableRounds).toBe(UNREACHABLE_ROUNDS);
    expect((await readTask(api, task))?.status).toBe('working');

    const again = await pushAndOpen(api, fake, task.id, commit('b'));
    expect(again.prNumber).not.toBe(row.prNumber);
    expect(again).toMatchObject({ prState: 'open', unreachableRounds: 0 });
  });

  it('keeps trying after another error', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    const row = await pushAndOpen(api, fake, task.id, commit('a'));
    github.pulls.failNext(500);
    api.tick();
    const failed = () =>
      api.logLines.find((line) => line.includes('A task pull request could not be read'));
    await until(() => failed() !== undefined, 'The log line');
    expect(JSON.parse(failed() ?? '{}')).toMatchObject({ taskId: task.id, code: 'failed' });
    expect(workRow(api, task.id)).toMatchObject({ prState: 'open', unreachableRounds: 0 });
    // Installation tokens of the stand-in start with ghs_.
    expect(api.logLines.join('\n')).not.toContain('ghs_');

    github.pulls.merge(row.prNumber ?? 0);
    api.tick();
    await until(() => workRow(api, task.id)?.prState === 'merged', 'The next round');
  });

  it('continues from the table after a restart', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    const row = await pushAndOpen(api, fake, task.id, commit('a'));

    await api.restart();
    fakes.splice(0);
    github.pulls.merge(row.prNumber ?? 0);
    api.tick();
    await until(async () => (await readTask(api, task))?.status === 'done', 'The move to Done');
    expect(workRow(api, task.id)).toMatchObject({ prState: 'merged' });
  });

  it('reads each open pull request once per round', async () => {
    const fake = await worker();
    const { task, addTask } = await linkedTask(api, fake);
    const second = await addTask('Second task');
    const first = await pushAndOpen(api, fake, task.id, commit('a'));
    const other = await pushAndOpen(api, fake, second.id, commit('b'));
    const readsBefore = reads().length;
    const mintsBefore = pullRequestMints(github).length;

    api.tick();
    await until(() => reads().length - readsBefore >= 2, 'Two reads');
    await pause();
    const round = reads().slice(readsBefore);
    expect(round.map((request) => request.path).sort()).toEqual(
      [first.prNumber, other.prNumber]
        .map((number) => `/repos/octo-org/atlas/pulls/${number}`)
        .sort(),
    );
    const mints = pullRequestMints(github).slice(mintsBefore);
    expect(mints).toHaveLength(1);
    expect((mints[0]?.body as { permissions: unknown }).permissions).toEqual({
      pull_requests: 'read',
    });
  });
});
