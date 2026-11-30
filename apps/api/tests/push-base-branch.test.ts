import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SessionListResponseSchema, versionSessionsPath } from '@atlas/contracts';
import { REPOSITORY, resetStandIn } from './support/clone-api.js';
import type { FakeWorker } from './support/fake-worker.js';
import { startGithubWithPulls } from './support/github-pulls.js';
import { until, workRow } from './support/pull-flow.js';
import {
  commit,
  connectPushWorker,
  linkedTask,
  nextPush,
  pushResult,
  reportWork,
  startPushApi,
} from './support/push-api.js';
import type { PushApi } from './support/push-api.js';

// A repository that is empty on GitHub has no base branch. The API names the stored default
// branch to the Worker, which makes the first commit there and creates the branch on GitHub.

let github: Awaited<ReturnType<typeof startGithubWithPulls>>;
let api: PushApi;
const fakes: FakeWorker[] = [];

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

describe('naming the base branch to the Worker', { timeout: 30_000 }, () => {
  it('names it at the session start of a linked project', async () => {
    const fake = await worker();
    await linkedTask(api, fake);

    const start = await fake.next('session.start');

    expect(start.payload.baseBranch).toBe('main');
  });

  it('names none for a project without a repository link', async () => {
    const fake = await worker();
    await linkedTask(api, fake, { linked: false });

    const start = await fake.next('session.start');

    expect(start.payload).not.toHaveProperty('baseBranch');
  });

  it('names it in the first push of a task and not in later ones', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    reportWork(fake, task.id, commit('a'));
    const first = await nextPush(fake);
    expect(first.payload.baseBranch).toBe('main');

    pushResult(fake, first.commandId, { status: 'succeeded', head: commit('a') });
    await until(() => workRow(api, task.id)?.prNumber != null, 'The pull request');
    reportWork(fake, task.id, commit('b'), 2);
    const later = await nextPush(fake);

    expect(later.payload).not.toHaveProperty('baseBranch');
  });

  it('names it again after GitHub refused the base branch', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    // GitHub does not have the default branch stored at link time.
    const repository = github.state.repositories[0];
    if (repository) repository.defaultBranch = 'trunk';
    reportWork(fake, task.id, commit('a'));
    const first = await nextPush(fake);
    pushResult(fake, first.commandId, { status: 'succeeded', head: commit('a') });
    await until(() => workRow(api, task.id)?.errorCode === 'no_base_branch', 'The failure');

    reportWork(fake, task.id, commit('b'), 2);
    const later = await nextPush(fake);

    expect(later.payload.baseBranch).toBe('main');
  });

  it('tells the Board which task created the base branch', async () => {
    const fake = await worker();
    const { projectId, task, addTask } = await linkedTask(api, fake);
    const other = await addTask();
    reportWork(fake, task.id, commit('a'));
    const push = await nextPush(fake);

    fake.send({
      type: 'repository.push.result',
      commandId: push.commandId,
      payload: { status: 'succeeded', head: commit('a'), createdBaseBranch: 'main' },
    });
    await until(() => workRow(api, task.id)?.prNumber != null, 'The pull request');

    const response = await api.app.inject({
      url: versionSessionsPath(projectId, task.versionId),
      headers: { cookie: api.owner },
    });
    const { items } = SessionListResponseSchema.parse(response.json<unknown>());
    expect(items.find((item) => item.taskId === task.id)?.createdBaseBranch).toBe('main');
    expect(items.find((item) => item.taskId === other.id)).not.toHaveProperty('createdBaseBranch');
  });

  it('no longer says so once the project is linked to another repository', async () => {
    const other = { ...REPOSITORY, id: 502, fullName: 'octo-org/other' };
    github.state.repositories.push(other);
    const fake = await worker();
    const { projectId, task } = await linkedTask(api, fake);
    reportWork(fake, task.id, commit('a'));
    const push = await nextPush(fake);
    fake.send({
      type: 'repository.push.result',
      commandId: push.commandId,
      payload: { status: 'succeeded', head: commit('a'), createdBaseBranch: 'main' },
    });
    await until(() => workRow(api, task.id)?.prNumber != null, 'The pull request');

    const link = `/api/v1/projects/${projectId}/github-link`;
    const headers = { cookie: api.owner };
    await api.app.inject({ method: 'DELETE', url: link, headers, payload: {} });
    const relinked = await api.app.inject({
      method: 'POST',
      url: link,
      headers,
      payload: { repositoryId: other.id },
    });
    expect(relinked.statusCode).toBe(201);
    // A new report makes the task's row again, for the new repository.
    reportWork(fake, task.id, commit('b'), 2);
    await nextPush(fake);

    const response = await api.app.inject({
      url: versionSessionsPath(projectId, task.versionId),
      headers,
    });
    const { items } = SessionListResponseSchema.parse(response.json<unknown>());
    const item = items.find((entry) => entry.taskId === task.id);
    expect(item).toBeDefined();
    expect(item).not.toHaveProperty('createdBaseBranch');
  });

  it('names none when the default branch is not a plain name', async () => {
    const fake = await worker();
    const repository = github.state.repositories[0];
    if (repository) repository.defaultBranch = 'release candidate';
    const { task } = await linkedTask(api, fake);

    const start = await fake.next('session.start');
    reportWork(fake, task.id, commit('a'));
    const push = await nextPush(fake);

    expect(start.payload).not.toHaveProperty('baseBranch');
    expect(push.payload).not.toHaveProperty('baseBranch');
  });
});
