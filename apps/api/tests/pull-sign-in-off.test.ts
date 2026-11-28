import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PullTimers } from '../src/pulls/service.js';
import { buildApp } from '../src/app.js';
import { BOARD_ORIGIN, WORKER_TOKEN } from './support/auth-app.js';
import { resetStandIn } from './support/clone-api.js';
import type { FakeWorker } from './support/fake-worker.js';
import { startGithubWithPulls } from './support/github-pulls.js';
import { pushAndOpen, readTask, workRow } from './support/pull-flow.js';
import {
  commit,
  connectPushWorker,
  expectNoPush,
  handled,
  linkedTask,
  reportWork,
  startPushApi,
} from './support/push-api.js';
import type { PushApi } from './support/push-api.js';
import { moveTask, sessionList } from './support/work-api.js';

// A project linked while sign-in was on has no GitHub features once the API runs with it off.

let github: Awaited<ReturnType<typeof startGithubWithPulls>>;
let api: PushApi;
const fakes: FakeWorker[] = [];
const ticks: Array<() => void> = [];

const timers: PullTimers = {
  every(callback) {
    ticks.push(callback);
    return { clear: () => undefined };
  },
};

beforeEach(async () => {
  github = await startGithubWithPulls();
  resetStandIn(github);
  api = await startPushApi(github);
}, 30_000);
afterEach(async () => {
  for (const fake of fakes.splice(0)) await fake.close();
  ticks.splice(0);
  await api.close();
  await github.close();
});

describe('a linked project with sign-in off', { timeout: 30_000 }, () => {
  it('neither locks nor pushes and lets the card reach Done by hand', async () => {
    const fake = await connectPushWorker(api.app);
    fakes.push(fake);
    const { task } = await linkedTask(api, fake);
    await pushAndOpen(api, fake, task.id, commit('a'));
    await fake.close();
    fakes.splice(0);

    // The same database, built again without the `auth` option.
    await api.app.close();
    api.app = await buildApp({
      dbPath: api.dbPath,
      workerToken: WORKER_TOKEN,
      allowedOrigin: BOARD_ORIGIN,
      now: () => new Date(api.now()),
      logStream: { write: (line: string) => api.logLines.push(line) },
      pullTimers: timers,
    });
    const again = await connectPushWorker(api.app);
    fakes.push(again);
    expect(workRow(api, task.id)?.prState).toBe('open');

    reportWork(again, task.id, commit('b'));
    await handled(again);
    for (const tick of ticks) tick();
    await expectNoPush(again);

    const list = await sessionList(api, task);
    expect(list.doneByMerge).toBeUndefined();
    expect(list.items.find((item) => item.taskId === task.id)?.locked).toBeUndefined();

    const current = await readTask(api, task);
    if (!current) throw new Error('The task is gone');
    const moved = await moveTask(api, current, 'todo');
    expect(moved.statusCode).toBe(200);
    const todo = await readTask(api, task);
    if (!todo) throw new Error('The task is gone');
    expect((await moveTask(api, todo, 'done')).statusCode).toBe(200);
    expect((await readTask(api, task))?.status).toBe('done');
    await expectNoPush(again);
  });
});
