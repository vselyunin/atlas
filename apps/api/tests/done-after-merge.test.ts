import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Task } from '@atlas/contracts';
import { resetStandIn } from './support/clone-api.js';
import type { FakeWorker } from './support/fake-worker.js';
import { startGithubWithPulls } from './support/github-pulls.js';
import { pushAndOpen, readTask, until, workRow } from './support/pull-flow.js';
import { commit, connectPushWorker, linkedTask, startPushApi } from './support/push-api.js';
import type { PushApi } from './support/push-api.js';
import { moveTask } from './support/work-api.js';

// A merged task that was dragged out of Done by mistake may go back by hand.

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

describe('a merged task moved out of Done', { timeout: 30_000 }, () => {
  it('may be moved back into Done by hand', async () => {
    fake = await connectPushWorker(api.app);
    const { task, addTask } = await linkedTask(api, fake);
    const row = await pushAndOpen(api, fake, task.id, commit('a'));
    github.pulls.merge(row.prNumber ?? 0);
    api.tick();
    await until(async () => (await current(task)).status === 'done', 'The move to Done');
    expect(workRow(api, task.id)?.prState).toBe('merged');

    expect((await moveTask(api, await current(task), 'todo')).statusCode).toBe(200);
    expect((await current(task)).status).toBe('todo');
    const back = await moveTask(api, await current(task), 'done');
    expect(back.statusCode).toBe(200);
    expect((await current(task)).status).toBe('done');

    // A task without a merged pull request is still refused.
    const other = await addTask('Not merged');
    const refused = await moveTask(api, other, 'done');
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ error: { code: 'task_locked' } });
  });
});
