import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { moveTaskToDone } from '../src/tasks/service.js';
import type * as TaskService from '../src/tasks/service.js';
import { resetStandIn } from './support/clone-api.js';
import type { FakeWorker } from './support/fake-worker.js';
import { startGithubWithPulls } from './support/github-pulls.js';
import { pushAndOpen, readTask, until, workRow } from './support/pull-flow.js';
import { commit, connectPushWorker, linkedTask, startPushApi } from './support/push-api.js';
import type { PushApi } from './support/push-api.js';

// A failed move into Done skips only that task in the merge poll round.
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

it(
  'moves the other merged tasks of the round when one move fails',
  { timeout: 30_000 },
  async () => {
    fake = await connectPushWorker(api.app);
    const { task, addTask } = await linkedTask(api, fake);
    const second = await addTask('Second task');
    const first = await pushAndOpen(api, fake, task.id, commit('a'));
    const other = await pushAndOpen(api, fake, second.id, commit('b'));
    github.pulls.merge(first.prNumber ?? 0);
    github.pulls.merge(other.prNumber ?? 0);
    const error = Object.assign(new Error('The database is busy: secret detail'), {
      code: 'SQLITE_BUSY',
    });
    vi.mocked(moveTaskToDone).mockImplementationOnce(() => {
      throw error;
    });

    api.tick();
    await until(async () => {
      const statuses = [(await readTask(api, task))?.status, (await readTask(api, second))?.status];
      return statuses.filter((status) => status === 'done').length === 1;
    }, 'One move to Done');
    const states = [workRow(api, task.id)?.prState, workRow(api, second.id)?.prState].sort();
    expect(states).toEqual(['merged', 'open']);
    const logged = api.logLines.filter((line) =>
      line.includes('Unexpected task pull request error'),
    );
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('"code":"SQLITE_BUSY"');
    expect(api.logLines.join('\n')).not.toContain('secret detail');

    api.tick();
    await until(
      async () =>
        (await readTask(api, task))?.status === 'done' &&
        (await readTask(api, second))?.status === 'done',
      'Both moves to Done',
    );
    expect(workRow(api, task.id)?.prState).toBe('merged');
    expect(workRow(api, second.id)?.prState).toBe('merged');
  },
);
