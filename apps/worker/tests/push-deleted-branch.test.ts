import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { makeRepositoryPushFixture, taskBranchName } from '@atlas/contracts';
import type { RepositoryPush } from '@atlas/contracts';
import { pushTaskBranch } from '../src/repositories/push.js';
import type { PushContext } from '../src/repositories/push.js';
import { agentObjectEnvironment, importTaskObjects } from '../src/sessions/objects.js';
import { ensureWorktree } from '../src/sessions/worktree.js';
import type { Worktree } from '../src/sessions/worktree.js';
import { startGitServer } from './support/git-server.js';
import type { GitServer } from './support/git-server.js';
import { cloneAs, remoteRef } from './support/push-remote.js';
import { startPayload } from './support/sessions.js';

// What GitHub does to a task branch after a merge with auto-delete, or "Delete branch" after a
// close: the branch is gone. The API relies on Git refusing a leased push there and accepting a
// plain one (decision of the final review, F1).

const run = promisify(execFile);
const TOKEN = `ghs_${randomUUID().replaceAll('-', '')}`;
const FULL_NAME = 'team/project';
const identity = ['-c', 'user.name=Agent', '-c', 'user.email=agent@example.com'];

let directory: string;
let root: string;
let stateDir: string;
let repo: string;
let server: GitServer;

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'atlas-push-deleted-')));
  root = join(directory, 'repos');
  stateDir = join(directory, 'state');
  await mkdir(root);
  await mkdir(stateDir);
  server = await startGitServer({ token: TOKEN });
  await server.addRepository(FULL_NAME, { 'README.md': 'hello' });
  repo = join(root, 'project');
  await cloneAs(server, TOKEN, FULL_NAME, repo);
});

afterEach(async () => {
  await server.close();
  await rm(directory, { recursive: true, force: true });
});

async function agentCommit(worktree: Worktree, file: string): Promise<string> {
  const env = { ...process.env, ...agentObjectEnvironment(worktree) };
  const git = async (...args: string[]) =>
    (await run('git', [...identity, ...args], { cwd: worktree.path, env })).stdout.trim();
  await writeFile(join(worktree.path, file), `${file}\n`);
  await git('add', '-A');
  await git('commit', '--quiet', '-m', `feat: ${file}`);
  await importTaskObjects(root, worktree);
  return git('rev-parse', 'HEAD');
}

// Deletes the branch on the stand-in server, as GitHub does; the token goes in a header.
async function deleteRemoteBranch(branch: string): Promise<void> {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith('GIT_') && !name.startsWith('ATLAS_')) env[name] = value;
  }
  const basic = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
  await run('git', ['push', '--quiet', `${server.url}/${FULL_NAME}`, `:refs/heads/${branch}`], {
    cwd: repo,
    env: {
      ...env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.extraHeader',
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    },
    timeout: 30_000,
  });
}

function command(key: string, head: string, lastPushedHead: string | null): RepositoryPush {
  return makeRepositoryPushFixture({
    commandId: randomUUID(),
    payload: {
      projectId: 'project-1',
      relativePath: 'project',
      branch: taskBranchName(key),
      expectedHead: head,
      lastPushedHead,
    },
  });
}

function context(): PushContext {
  return {
    root,
    stateDir,
    gitHostUrl: server.url,
    requestCredential: () =>
      Promise.resolve({
        token: TOKEN,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        repository: FULL_NAME,
      }),
    signal: new AbortController().signal,
  };
}

describe('a push to a task branch deleted on the remote', () => {
  it('is refused with the lease and accepted without it', async () => {
    const key = randomUUID();
    const branch = taskBranchName(key);
    const worktree = await ensureWorktree(root, repo, startPayload(key, 'project'));
    const first = await agentCommit(worktree, 'one.txt');
    expect(await pushTaskBranch(command(key, first, null), context())).toEqual({
      status: 'succeeded',
      head: first,
    });
    await deleteRemoteBranch(branch);
    expect(await remoteRef(server, TOKEN, FULL_NAME, `refs/heads/${branch}`)).toBeNull();
    const second = await agentCommit(worktree, 'two.txt');

    // Git compares the lease with a ref that no longer exists: "stale info".
    expect(await pushTaskBranch(command(key, second, first), context())).toEqual({
      status: 'failed',
      code: 'remote_changed',
    });
    expect(await remoteRef(server, TOKEN, FULL_NAME, `refs/heads/${branch}`)).toBeNull();

    // A plain push only creates the branch again.
    expect(await pushTaskBranch(command(key, second, null), context())).toEqual({
      status: 'succeeded',
      head: second,
    });
    expect(await remoteRef(server, TOKEN, FULL_NAME, `refs/heads/${branch}`)).toBe(second);
  });
});
