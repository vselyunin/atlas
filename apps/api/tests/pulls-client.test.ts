import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitHubClient, GitHubError } from '../src/github/client.js';
import { startGithubWithPulls } from './support/github-pulls.js';

const FULL_NAME = 'octo-org/repo-1';
const BRANCH = 'atlas/task-abc';

let github: Awaited<ReturnType<typeof startGithubWithPulls>>;
let client: GitHubClient;
beforeEach(async () => {
  github = await startGithubWithPulls();
  github.state.repositories = [
    { id: 1, fullName: FULL_NAME, private: true, defaultBranch: 'main', installationId: 1 },
    { id: 2, fullName: 'octo-org/repo-2', private: true, defaultBranch: 'main', installationId: 1 },
  ];
  client = new GitHubClient({ apiUrl: github.apiUrl, webUrl: github.webUrl });
});
afterEach(async () => {
  await github.close();
});

async function writeToken(repositoryId = 1) {
  const minted = await client.mintToken(github.secrets, {
    installationId: 1,
    repositoryId,
    permissions: { pull_requests: 'write' },
  });
  return minted.token;
}

const input = { title: 'A title', body: 'A body', head: BRANCH, base: 'main' };

describe('pull request calls', () => {
  it('mints a token limited to pull requests write', async () => {
    const token = await writeToken();
    const record = github.state.installationTokens.get(token);
    expect(record?.permissions).toEqual({ pull_requests: 'write' });
    expect(record?.repositoryIds).toEqual([1]);
  });

  it('still mints Contents read for a clone', async () => {
    const minted = await client.mintToken(github.secrets, {
      installationId: 1,
      repositoryId: 1,
      permissions: { contents: 'read' },
    });
    expect(github.state.installationTokens.get(minted.token)?.permissions).toEqual({
      contents: 'read',
    });
  });

  it('opens a pull request that is not a draft', async () => {
    const token = await writeToken();
    const result = await client.createPullRequest(token, FULL_NAME, input);
    expect(result).toEqual({
      created: {
        number: 1,
        url: expect.stringContaining(`/${FULL_NAME}/pull/1`) as string,
        state: 'open',
        merged: false,
      },
    });
    expect(github.pulls.requests).toEqual([
      { method: 'POST', path: `/repos/${FULL_NAME}/pulls`, body: { ...input, draft: false } },
    ]);
    expect(JSON.stringify(github.pulls.requests)).not.toContain(token);
  });

  it('reports an existing pull request and finds it', async () => {
    const token = await writeToken();
    await client.createPullRequest(token, FULL_NAME, input);
    expect(await client.createPullRequest(token, FULL_NAME, input)).toEqual({ exists: true });
    const found = await client.findOpenPullRequest(token, FULL_NAME, BRANCH);
    expect(found?.number).toBe(1);
    expect(await client.findOpenPullRequest(token, FULL_NAME, 'atlas/task-other')).toBeNull();
  });

  it('reads open, closed and merged', async () => {
    const token = await writeToken();
    await client.createPullRequest(token, FULL_NAME, input);
    await client.createPullRequest(token, FULL_NAME, { ...input, head: 'atlas/task-two' });
    expect(await client.getPullRequest(token, FULL_NAME, 1)).toMatchObject({
      state: 'open',
      merged: false,
    });
    github.pulls.close(1);
    expect(await client.getPullRequest(token, FULL_NAME, 1)).toMatchObject({
      state: 'closed',
      merged: false,
    });
    expect(await client.findOpenPullRequest(token, FULL_NAME, BRANCH)).toBeNull();
    github.pulls.merge(2);
    expect(await client.getPullRequest(token, FULL_NAME, 2)).toMatchObject({
      state: 'closed',
      merged: true,
    });
  });

  it('returns null for a pull request that is gone', async () => {
    const token = await writeToken();
    await client.createPullRequest(token, FULL_NAME, input);
    github.pulls.remove(1);
    expect(await client.getPullRequest(token, FULL_NAME, 1)).toBeNull();
    expect(await client.getPullRequest(token, FULL_NAME, 99)).toBeNull();
  });

  it('reports a missing base branch', async () => {
    const token = await writeToken();
    expect(await client.createPullRequest(token, FULL_NAME, { ...input, base: 'gone' })).toEqual({
      invalid: 'base',
    });
    expect(github.pulls.list()).toEqual([]);
  });

  it('refuses a token for another repository or without the right', async () => {
    const other = await writeToken(2);
    await expect(client.createPullRequest(other, FULL_NAME, input)).rejects.toMatchObject({
      code: 'unauthorized',
      status: 403,
    });
    const read = await client.mintToken(github.secrets, {
      installationId: 1,
      repositoryId: 1,
      permissions: { pull_requests: 'read' },
    });
    await expect(client.createPullRequest(read.token, FULL_NAME, input)).rejects.toMatchObject({
      status: 403,
    });
    await expect(client.getPullRequest(read.token, FULL_NAME, 1)).resolves.toBeNull();
    await expect(client.getPullRequest('ghs_unknown', FULL_NAME, 1)).rejects.toMatchObject({
      code: 'unauthorized',
      status: 401,
    });
  });

  it('fails the next call only and names no token in the error', async () => {
    const token = await writeToken();
    github.pulls.failNext(500);
    const error = await client
      .getPullRequest(token, FULL_NAME, 1)
      .catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(GitHubError);
    expect((error as GitHubError).message).not.toContain(token);
    expect(await client.getPullRequest(token, FULL_NAME, 1)).toBeNull();
  });
});
