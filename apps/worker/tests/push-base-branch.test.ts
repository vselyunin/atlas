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
import { cloneAs, remoteRefs } from './support/push-remote.js';
import { startPayload } from './support/sessions.js';

// A repository that is empty on the host has no base branch for a pull request. The first push of
// a task creates it there, at the checkout's first commit.

const run = promisify(execFile);
const TOKEN = `ghs_${randomUUID().replaceAll('-', '')}`;
const EMPTY = 'team/empty';
const FILLED = 'team/filled';
const identity = ['-c', 'user.name=Agent', '-c', 'user.email=agent@example.com'];

let directory: string;
let root: string;
let stateDir: string;
let server: GitServer;

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'atlas-push-base-')));
  root = join(directory, 'repos');
  stateDir = join(directory, 'state');
  await mkdir(root);
  await mkdir(stateDir);
  server = await startGitServer({ token: TOKEN });
  await server.addRepository(EMPTY);
  await server.addRepository(FILLED, { 'README.md': 'hello' });
});

afterEach(async () => {
  await server.close();
  await rm(directory, { recursive: true, force: true });
});

const git = async (cwd: string, ...args: string[]) =>
  (await run('git', [...identity, ...args], { cwd })).stdout.trim();

// A checkout with no commit, as an empty clone leaves it: Git picked the branch name.
async function emptyCheckout(name: string): Promise<string> {
  const repo = join(root, name);
  await run('git', ['init', '--quiet', '--initial-branch=master', repo]);
  return repo;
}

async function startTask(repo: string, name: string, baseBranch?: string) {
  const key = randomUUID();
  const worktree = await ensureWorktree(
    root,
    repo,
    startPayload(key, name, baseBranch === undefined ? {} : { baseBranch }),
  );
  return { key, worktree };
}

async function agentCommit(worktree: Worktree, file: string): Promise<string> {
  const env = { ...process.env, ...agentObjectEnvironment(worktree) };
  const agentGit = async (...args: string[]) =>
    (await run('git', [...identity, ...args], { cwd: worktree.path, env })).stdout.trim();
  await writeFile(join(worktree.path, file), `${file}\n`);
  await agentGit('add', '-A');
  await agentGit('commit', '--quiet', '-m', `feat: ${file}`);
  await importTaskObjects(root, worktree);
  return agentGit('rev-parse', 'HEAD');
}

function command(name: string, key: string, head: string, baseBranch?: string): RepositoryPush {
  return makeRepositoryPushFixture({
    commandId: randomUUID(),
    payload: {
      projectId: 'project-1',
      relativePath: name,
      branch: taskBranchName(key),
      expectedHead: head,
      lastPushedHead: null,
      ...(baseBranch === undefined ? {} : { baseBranch }),
    },
  });
}

function context(repository: string): PushContext {
  return {
    root,
    stateDir,
    gitHostUrl: server.url,
    requestCredential: () =>
      Promise.resolve({
        token: TOKEN,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        repository,
      }),
    signal: new AbortController().signal,
  };
}

const receivePacks = () =>
  server.requests.filter(
    (request) => request.method === 'POST' && request.url.endsWith('/git-receive-pack'),
  ).length;

describe('a host without the base branch', () => {
  it('puts the first commit of an empty checkout on the named base branch', async () => {
    const repo = await emptyCheckout('empty');

    await startTask(repo, 'empty', 'main');

    expect(await git(repo, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
    expect(await git(repo, 'rev-list', '--count', 'main')).toBe('1');
  });

  it('leaves a checkout that has commits on its own branch', async () => {
    const repo = join(root, 'filled');
    await cloneAs(server, TOKEN, FILLED, repo);
    await git(repo, 'switch', '--quiet', '-c', 'develop');

    await startTask(repo, 'filled', 'trunk');

    expect(await git(repo, 'symbolic-ref', '--short', 'HEAD')).toBe('develop');
    expect(await git(repo, 'branch', '--list', 'trunk')).toBe('');
  });

  it('leaves an unborn branch next to other branches where the user put it', async () => {
    const repo = join(root, 'filled');
    await cloneAs(server, TOKEN, FILLED, repo);
    await git(repo, 'switch', '--quiet', '--orphan', 'draft');

    await startTask(repo, 'filled', 'trunk');

    expect(await git(repo, 'symbolic-ref', '--short', 'HEAD')).toBe('draft');
    expect(await git(repo, 'branch', '--list', 'trunk')).toBe('');
  });

  it('reads a base branch that Git packed', async () => {
    const repo = await emptyCheckout('empty');
    const { key, worktree } = await startTask(repo, 'empty', 'main');
    const first = await git(repo, 'rev-parse', 'main');
    const head = await agentCommit(worktree, 'one.txt');
    await git(repo, 'pack-refs', '--all');

    await pushTaskBranch(command('empty', key, head, 'main'), context(EMPTY));

    expect((await remoteRefs(server, TOKEN, EMPTY))['refs/heads/main']).toBe(first);
  });

  it('adds the base branch next to an earlier task branch', async () => {
    const repo = await emptyCheckout('empty');
    const earlier = await startTask(repo, 'empty', 'main');
    const first = await git(repo, 'rev-parse', 'main');
    const earlierHead = await agentCommit(earlier.worktree, 'one.txt');
    // An earlier Atlas pushed the task branch alone.
    await pushTaskBranch(command('empty', earlier.key, earlierHead), context(EMPTY));
    const { key, worktree } = await startTask(repo, 'empty', 'main');
    const head = await agentCommit(worktree, 'two.txt');

    await pushTaskBranch(command('empty', key, head, 'main'), context(EMPTY));

    expect(await remoteRefs(server, TOKEN, EMPTY)).toEqual({
      'refs/heads/main': first,
      [`refs/heads/atlas/task-${earlier.key}`]: earlierHead,
      [`refs/heads/atlas/task-${key}`]: head,
    });
  });

  it('creates the base branch at the first commit and pushes the task branch', async () => {
    const repo = await emptyCheckout('empty');
    const { key, worktree } = await startTask(repo, 'empty', 'main');
    const first = await git(repo, 'rev-parse', 'main');
    const head = await agentCommit(worktree, 'one.txt');

    expect(await pushTaskBranch(command('empty', key, head, 'main'), context(EMPTY))).toEqual({
      status: 'succeeded',
      head,
      createdBaseBranch: 'main',
    });

    expect(await remoteRefs(server, TOKEN, EMPTY)).toEqual({
      'refs/heads/main': first,
      [`refs/heads/atlas/task-${key}`]: head,
    });
  });

  it('uses the checkout branch when its first commit got another name', async () => {
    const repo = await emptyCheckout('empty');
    // An earlier Atlas did not name the base branch at the session start.
    const { key, worktree } = await startTask(repo, 'empty');
    const first = await git(repo, 'rev-parse', 'master');
    const head = await agentCommit(worktree, 'one.txt');

    await pushTaskBranch(command('empty', key, head, 'main'), context(EMPTY));

    expect(await remoteRefs(server, TOKEN, EMPTY)).toEqual({
      'refs/heads/main': first,
      [`refs/heads/atlas/task-${key}`]: head,
    });
  });

  it('pushes only the task branch when no base branch is named', async () => {
    const repo = await emptyCheckout('empty');
    const { key, worktree } = await startTask(repo, 'empty', 'main');
    const head = await agentCommit(worktree, 'one.txt');

    await pushTaskBranch(command('empty', key, head), context(EMPTY));

    expect(Object.keys(await remoteRefs(server, TOKEN, EMPTY))).toEqual([
      `refs/heads/atlas/task-${key}`,
    ]);
  });

  it('adds no branch when the list of branches is too long to be complete', async () => {
    const repo = await emptyCheckout('empty');
    const { key, worktree } = await startTask(repo, 'empty', 'main');
    const head = await agentCommit(worktree, 'one.txt');
    // A Git whose branch list is long and names task branches only, as a cut list can.
    const stub = join(directory, 'git-long-list');
    await writeFile(
      stub,
      [
        '#!/bin/sh',
        'for arg in "$@"; do',
        '  if [ "$arg" = ls-remote ]; then',
        '    i=0',
        '    while [ "$i" -lt 800 ]; do',
        `      printf '%s\\trefs/heads/atlas/task-%04d-0000-0000-0000-000000000000\\n' ${'a'.repeat(40)} "$i"`,
        '      i=$((i + 1))',
        '    done',
        '    exit 0',
        '  fi',
        'done',
        'exec git "$@"',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    expect(
      await pushTaskBranch(command('empty', key, head, 'main'), { ...context(EMPTY), git: stub }),
    ).toEqual({ status: 'succeeded', head });

    expect(Object.keys(await remoteRefs(server, TOKEN, EMPTY))).toEqual([
      `refs/heads/atlas/task-${key}`,
    ]);
  });

  it('does not publish a base commit the task branch does not contain', async () => {
    const repo = await emptyCheckout('empty');
    const { key, worktree } = await startTask(repo, 'empty', 'main');
    const head = await agentCommit(worktree, 'one.txt');
    // The user's own commit on the base branch, made after the task started.
    await writeFile(join(repo, 'private.txt'), 'private\n');
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '--quiet', '-m', 'chore: private');

    expect(await pushTaskBranch(command('empty', key, head, 'main'), context(EMPTY))).toEqual({
      status: 'succeeded',
      head,
    });

    expect(Object.keys(await remoteRefs(server, TOKEN, EMPTY))).toEqual([
      `refs/heads/atlas/task-${key}`,
    ]);
  });
});

// A Git that runs `body` when one of its arguments matches the shell pattern, and the real Git
// otherwise.
async function gitExcept(pattern: string, body: string): Promise<string> {
  const stub = join(directory, `git-${randomUUID()}`);
  await writeFile(
    stub,
    [
      '#!/bin/sh',
      'for arg in "$@"; do',
      `  case "$arg" in ${pattern}) ${body} ;; esac`,
      'done',
      'exec git "$@"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  return stub;
}

describe('a base branch step that does not work', () => {
  async function firstPush() {
    const repo = await emptyCheckout('empty');
    const { key, worktree } = await startTask(repo, 'empty', 'main');
    const head = await agentCommit(worktree, 'one.txt');
    return { key, head };
  }

  it('pushes the task branch alone when the host does not list its branches', async () => {
    const { key, head } = await firstPush();
    const git = await gitExcept('ls-remote', 'exit 128');

    expect(
      await pushTaskBranch(command('empty', key, head, 'main'), { ...context(EMPTY), git }),
    ).toEqual({ status: 'succeeded', head });

    expect(Object.keys(await remoteRefs(server, TOKEN, EMPTY))).toEqual([
      `refs/heads/atlas/task-${key}`,
    ]);
  });

  it('reports no created branch when the host refuses it', async () => {
    const { key, head } = await firstPush();
    // The branch appeared after the list was read: Git refuses the lease.
    const git = await gitExcept(
      '*:refs/heads/main',
      `printf '!\\t%s\\t[rejected] (stale info)\\n' "$arg"; exit 1`,
    );

    expect(
      await pushTaskBranch(command('empty', key, head, 'main'), { ...context(EMPTY), git }),
    ).toEqual({ status: 'succeeded', head });

    expect(Object.keys(await remoteRefs(server, TOKEN, EMPTY))).toEqual([
      `refs/heads/atlas/task-${key}`,
    ]);
  });

  it('fails the push when it is interrupted', async () => {
    const { key, head } = await firstPush();
    const git = await gitExcept('ls-remote', 'sleep 5');
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 1_000);

    expect(
      await pushTaskBranch(command('empty', key, head, 'main'), {
        ...context(EMPTY),
        git,
        signal: stop.signal,
      }),
    ).toEqual({ status: 'failed', code: 'push_interrupted' });

    expect(await remoteRefs(server, TOKEN, EMPTY)).toEqual({});
  });
});

describe('a host that has the base branch', () => {
  it('leaves it alone and sends one push', async () => {
    const repo = join(root, 'filled');
    await cloneAs(server, TOKEN, FILLED, repo);
    const before = await remoteRefs(server, TOKEN, FILLED);
    const { key, worktree } = await startTask(repo, 'filled', 'main');
    const head = await agentCommit(worktree, 'one.txt');
    const sent = receivePacks();

    await pushTaskBranch(command('filled', key, head, 'main'), context(FILLED));

    expect(await remoteRefs(server, TOKEN, FILLED)).toEqual({
      ...before,
      [`refs/heads/atlas/task-${key}`]: head,
    });
    expect(receivePacks() - sent).toBe(1);
  });

  it('adds no branch to a repository that has branches of its own', async () => {
    const repo = join(root, 'filled');
    await cloneAs(server, TOKEN, FILLED, repo);
    const before = await remoteRefs(server, TOKEN, FILLED);
    // The stored default branch is not on the host, which has another one.
    const { key, worktree } = await startTask(repo, 'filled', 'trunk');
    const head = await agentCommit(worktree, 'one.txt');
    const sent = receivePacks();

    await pushTaskBranch(command('filled', key, head, 'trunk'), context(FILLED));

    expect(await remoteRefs(server, TOKEN, FILLED)).toEqual({
      ...before,
      [`refs/heads/atlas/task-${key}`]: head,
    });
    expect(receivePacks() - sent).toBe(1);
  });
});
