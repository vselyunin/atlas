import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UNREACHABLE_ROUNDS } from '../src/pulls/service.js';
import { resetStandIn } from './support/clone-api.js';
import type { FakeWorker } from './support/fake-worker.js';
import { startGithubWithPulls } from './support/github-pulls.js';
import { pause, pushAndOpen, readTask, until, workRow } from './support/pull-flow.js';
import { commit, connectPushWorker, linkedTask, startPushApi } from './support/push-api.js';
import type { PushApi } from './support/push-api.js';

// An unreachable pull request is read again by every merge poll round, and takes the state GitHub
// reports once it answers again.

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

const reads = () =>
  github.pulls.requests.filter(
    (request) => request.method === 'GET' && /\/pulls\/\d+$/.test(request.path),
  ).length;

// A linked task whose open pull request GitHub answered 404 for in five rounds in a row.
async function unreachableTask() {
  const fake = await connectPushWorker(api.app);
  fakes.push(fake);
  const { task } = await linkedTask(api, fake);
  const row = await pushAndOpen(api, fake, task.id, commit('a'));
  for (let round = 1; round <= UNREACHABLE_ROUNDS; round += 1) {
    github.pulls.failNext(404);
    api.tick();
    await until(() => workRow(api, task.id)?.unreachableRounds === round, `Round ${round}`);
  }
  expect(workRow(api, task.id)?.prState).toBe('unreachable');
  return { task, row };
}

describe('the merge poll after an unreachable pull request', { timeout: 30_000 }, () => {
  it('keeps reading it while GitHub still cannot reach it', async () => {
    const { task } = await unreachableTask();
    const before = reads();
    github.pulls.failNext(404);
    api.tick();
    await until(() => reads() > before, 'Another read');
    await pause();
    expect(workRow(api, task.id)).toMatchObject({
      prState: 'unreachable',
      unreachableRounds: UNREACHABLE_ROUNDS,
    });
  });

  it('moves the task to Done once GitHub answers merged', async () => {
    const { task, row } = await unreachableTask();
    github.pulls.merge(row.prNumber ?? 0);
    api.tick();
    await until(async () => (await readTask(api, task))?.status === 'done', 'The move to Done');
    expect(workRow(api, task.id)).toMatchObject({ prState: 'merged', unreachableRounds: 0 });
  });

  it('marks it open again once GitHub answers open', async () => {
    const { task, row } = await unreachableTask();
    api.tick();
    await until(() => workRow(api, task.id)?.prState === 'open', 'The open pull request');
    expect(workRow(api, task.id)).toMatchObject({
      prNumber: row.prNumber,
      unreachableRounds: 0,
    });
    expect((await readTask(api, task))?.status).toBe('working');
  });

  it('marks it closed once GitHub answers closed', async () => {
    const { task, row } = await unreachableTask();
    github.pulls.close(row.prNumber ?? 0);
    api.tick();
    await until(() => workRow(api, task.id)?.prState === 'closed', 'The closed pull request');
    expect((await readTask(api, task))?.status).toBe('working');
  });
});
