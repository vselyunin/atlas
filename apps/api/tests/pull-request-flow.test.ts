import { taskBranchName } from '@atlas/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DESCRIPTION_LIMIT, PUSH_BACKOFF_MS, pullRequestText } from '../src/pulls/service.js';
import { REPOSITORY, resetStandIn } from './support/clone-api.js';
import type { FakeWorker } from './support/fake-worker.js';
import { startGithubWithPulls } from './support/github-pulls.js';
import {
  pause,
  pullRequestMints,
  pullRequestTokens,
  pushAndOpen,
  pushCommit,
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

const posts = () => github.pulls.requests.filter((request) => request.method === 'POST');

describe('the pull request step', { timeout: 30_000 }, () => {
  it('opens one pull request after a push', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    const row = await pushAndOpen(api, fake, task.id, commit('a'));

    const pulls = github.pulls.list();
    expect(pulls).toHaveLength(1);
    const [pull] = pulls;
    expect(pull).toMatchObject({
      head: taskBranchName(task.id),
      base: 'main',
      title: task.title,
      state: 'open',
    });
    expect(pull?.body.endsWith(`Opened by Atlas for task ${task.id}.`)).toBe(true);
    expect(posts()).toHaveLength(1);
    expect(posts()[0]?.body).toMatchObject({ draft: false });
    expect(row).toMatchObject({
      prNumber: pull?.number,
      prUrl: pull?.url,
      prState: 'open',
      prHead: commit('a'),
      errorCode: null,
    });
  });

  it('opens no second pull request for a second push', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    const first = await pushAndOpen(api, fake, task.id, commit('a'));
    const postsBefore = posts().length;

    await pushCommit(fake, task.id, commit('b'), 2);
    await until(() => workRow(api, task.id)?.prHead === commit('b'), 'The second commit');
    expect(github.pulls.list()).toHaveLength(1);
    expect(posts()).toHaveLength(postsBefore);
    expect(workRow(api, task.id)).toMatchObject({ prNumber: first.prNumber, prState: 'open' });
  });

  it('adopts a pull request that already exists', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    const token = 'ghs_made-by-hand';
    github.state.installationTokens.set(token, {
      token,
      installationId: REPOSITORY.installationId,
      repositoryIds: null,
      permissions: { pull_requests: 'write' },
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const made = await fetch(`${github.apiUrl}/repos/${REPOSITORY.fullName}/pulls`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'By hand', head: taskBranchName(task.id), base: 'main' }),
    });
    expect(made.status).toBe(201);
    github.state.installationTokens.delete(token);
    const [existing] = github.pulls.list();

    const row = await pushAndOpen(api, fake, task.id, commit('a'));
    expect(row.prNumber).toBe(existing?.number);
    expect(row.prUrl).toBe(existing?.url);
    expect(github.pulls.list()).toHaveLength(1);
  });

  it('opens a new one after a close', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    const first = await pushAndOpen(api, fake, task.id, commit('a'));
    github.pulls.close(first.prNumber ?? 0);
    api.tick();
    await until(() => workRow(api, task.id)?.prState === 'closed', 'The closed pull request');

    const second = await pushAndOpen(api, fake, task.id, commit('b'));
    expect(github.pulls.list()).toHaveLength(2);
    expect(second.prNumber).not.toBe(first.prNumber);
    expect(second.prNumber).toBe(github.pulls.list()[1]?.number);
  });

  it('opens a new one after a merge seen late', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    const first = await pushAndOpen(api, fake, task.id, commit('a'));
    github.pulls.merge(first.prNumber ?? 0);

    const second = await pushAndOpen(api, fake, task.id, commit('b'));
    expect(github.pulls.list()).toHaveLength(2);
    expect(second.prNumber).toBe(github.pulls.list()[1]?.number);
    expect(second.prNumber).not.toBe(first.prNumber);
    // No tick ran: the merge was never seen, so the card stays where it was.
    expect((await readTask(api, task))?.status).toBe('working');
  });

  it('uses a token limited to pull requests write and revokes it', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    await pushAndOpen(api, fake, task.id, commit('a'));

    const mints = pullRequestMints(github);
    expect(mints).toHaveLength(1);
    expect(mints[0]?.body).toMatchObject({
      repository_ids: [REPOSITORY.id],
      permissions: { pull_requests: 'write' },
    });
    expect((mints[0]?.body as { permissions: unknown }).permissions).toEqual({
      pull_requests: 'write',
    });
    await until(() => pullRequestTokens(github).length === 0, 'The revocation');
  });

  it('retries a failed pull request step by the timer', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    github.pulls.failNext(500);
    await pushCommit(fake, task.id, commit('a'));
    await until(() => workRow(api, task.id)?.errorCode === 'github_unavailable', 'The failure');
    expect(workRow(api, task.id)).toMatchObject({ prNumber: null, prState: null, failures: 1 });
    expect(api.logLines.join('\n')).toContain('A task pull request step failed');

    api.advance((PUSH_BACKOFF_MS[0] ?? 0) - 1);
    api.tick();
    await pause();
    expect(github.pulls.list()).toHaveLength(0);

    api.advance(1);
    api.tick();
    await until(() => workRow(api, task.id)?.prState === 'open', 'The retried pull request');
    expect(github.pulls.list()).toHaveLength(1);
    expect(workRow(api, task.id)).toMatchObject({
      errorCode: null,
      failures: 0,
      nextAttemptAt: null,
      prHead: commit('a'),
    });
  });

  it('reports a missing base branch', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    // GitHub no longer has the default branch stored at link time.
    const repository = github.state.repositories[0];
    if (repository) repository.defaultBranch = 'trunk';
    await pushCommit(fake, task.id, commit('a'));
    await until(() => workRow(api, task.id)?.errorCode === 'no_base_branch', 'The failure');
    expect(workRow(api, task.id)).toMatchObject({ prNumber: null, pushedHead: commit('a') });
    expect(github.pulls.list()).toHaveLength(0);
  });

  it('builds the text from the task only', () => {
    expect(DESCRIPTION_LIMIT).toBe(60_000);
    const id = 'task-1';
    expect(pullRequestText({ id, title: 'Fix it', description: '' })).toEqual({
      title: 'Fix it',
      body: `Opened by Atlas for task ${id}.`,
    });
    expect(pullRequestText({ id, title: 'Fix it', description: 'Details.' }).body).toBe(
      `Details.\n\nOpened by Atlas for task ${id}.`,
    );

    const long = 'x'.repeat(60_000) + 'y'.repeat(10_000);
    const { body } = pullRequestText({ id, title: 'Fix it', description: long });
    expect(body.startsWith('x'.repeat(60_000))).toBe(true);
    expect(body).not.toContain('xy');
    expect(body).toContain('(Atlas cut this description.)');
    expect(body.endsWith(`\n\nOpened by Atlas for task ${id}.`)).toBe(true);

    const title = pullRequestText({ id, title: 't'.repeat(300), description: '' }).title;
    expect(title).toBe('t'.repeat(256));
  });
});
