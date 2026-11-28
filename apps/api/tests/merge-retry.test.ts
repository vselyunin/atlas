import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { moveTaskToDone } from '../src/tasks/service.js';
import type * as TaskService from '../src/tasks/service.js';
import { resetStandIn } from './support/clone-api.js';
import type { FakeWorker } from './support/fake-worker.js';
import { startGithubWithPulls } from './support/github-pulls.js';
import { pushAndOpen, readTask, until, workRow } from './support/pull-flow.js';
import { commit, connectPushWorker, linkedTask, startPushApi } from './support/push-api.js';
import type { PushApi } from './support/push-api.js';

// The merge poll's move into Done, made to fail once.
vi.mock('../src/tasks/service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof TaskService>();
  return { ...actual, moveTaskToDone: vi.fn(actual.moveTaskToDone) };
});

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

it('moves a merged task on the next round when the move failed', { timeout: 30_000 }, async () => {
  fake = await connectPushWorker(api.app);
  const { task } = await linkedTask(api, fake);
  const row = await pushAndOpen(api, fake, task.id, commit('a'));
  github.pulls.merge(row.prNumber ?? 0);
  vi.mocked(moveTaskToDone).mockImplementationOnce(() => {
    throw new Error('The database is busy');
  });

  api.tick();
  await until(
    () => api.logLines.some((line) => line.includes('Unexpected task pull request error')),
    'The failed round',
  );
  expect(workRow(api, task.id)?.prState).toBe('open');
  expect((await readTask(api, task))?.status).toBe('working');

  api.tick();
  await until(async () => (await readTask(api, task))?.status === 'done', 'The move to Done');
  expect(workRow(api, task.id)?.prState).toBe('merged');
});
