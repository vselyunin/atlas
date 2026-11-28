import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { promisify } from 'node:util';
import { makeRepositoryPushFixture, taskBranchName } from '@atlas/contracts';
import type { RepositoryPush } from '@atlas/contracts';
import { CredentialRefused } from '../src/repositories/credential.js';
import type { CredentialRequester } from '../src/repositories/credential.js';
import { pushTaskBranch } from '../src/repositories/push.js';
import type { PushContext } from '../src/repositories/push.js';
import { agentObjectEnvironment, importTaskObjects } from '../src/sessions/objects.js';
import { ensureWorktree } from '../src/sessions/worktree.js';
import type { Worktree } from '../src/sessions/worktree.js';
import { Journal } from '../src/state/journal.js';
import { startGitServer } from './support/git-server.js';
import type { GitServer } from './support/git-server.js';
import { makeHostileWorktree, writeGitShim } from './support/git-shim.js';
import { cloneAs, pushAsSomeoneElse, remoteRef, remoteRefs } from './support/push-remote.js';
import { startPayload } from './support/sessions.js';

const run = promisify(execFile);
const TOKEN = `ghs_${randomUUID().replaceAll('-', '')}`;
const FULL_NAME = 'team/project';
const identity = ['-c', 'user.name=Agent', '-c', 'user.email=agent@example.com'];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let directory: string;
let root: string;
let stateDir: string;
let repo: string;
let server: GitServer;
const cleanups: (() => Promise<void>)[] = [];

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'atlas-push-')));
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
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await server.close();
  await rm(directory, { recursive: true, force: true });
});

async function task(): Promise<{ key: string; worktree: Worktree }> {
  const key = randomUUID();
  const worktree = await ensureWorktree(root, repo, startPayload(key, 'project'));
  return { key, worktree };
}

// Git as the agent runs it in its worktree: objects go to the agent's own folder.
async function agentGit(worktree: Worktree, ...args: string[]): Promise<string> {
  const env = { ...process.env, ...agentObjectEnvironment(worktree) };
  return (await run('git', [...identity, ...args], { cwd: worktree.path, env })).stdout.trim();
}

// Commits in the worktree as the agent does, then copies the objects as the Worker does.
async function agentCommit(worktree: Worktree, file: string, copy = true): Promise<string> {
  await writeFile(join(worktree.path, file), `${file}\n`);
  await agentGit(worktree, 'add', '-A');
  await agentGit(worktree, 'commit', '--quiet', '-m', `feat: ${file}`);
  if (copy) await importTaskObjects(root, worktree);
  return agentGit(worktree, 'rev-parse', 'HEAD');
}

function command(key: string, head: string, lastPushedHead: string | null = null): RepositoryPush {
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

function grantingRequester(
  asked: string[],
  delays: Record<string, number> = {},
): CredentialRequester {
  return async (commandId) => {
    asked.push(commandId);
    await sleep(delays[commandId] ?? 0);
    return {
      token: TOKEN,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      repository: FULL_NAME,
    };
  };
}

function context(overrides: Partial<PushContext> = {}): PushContext {
  return {
    root,
    stateDir,
    gitHostUrl: server.url,
    requestCredential: grantingRequester([]),
    signal: new AbortController().signal,
    ...overrides,
  };
}

const receivePacks = (target: GitServer) =>
  target.requests.flatMap((request, index) =>
    request.method === 'POST' && request.url.endsWith('/git-receive-pack') ? [index] : [],
  );

async function filesUnder(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

describe('pushTaskBranch', () => {
  it('pushes only the task branch to the address from the grant', async () => {
    const { key, worktree } = await task();
    const head = await agentCommit(worktree, 'one.txt');
    const main = await remoteRef(server, TOKEN, FULL_NAME, 'refs/heads/main');

    expect(await pushTaskBranch(command(key, head), context())).toEqual({
      status: 'succeeded',
      head,
    });

    expect(await remoteRef(server, TOKEN, FULL_NAME, `refs/heads/atlas/task-${key}`)).toBe(head);
    const refs = await remoteRefs(server, TOKEN, FULL_NAME);
    expect(Object.keys(refs).sort()).toEqual(
      ['refs/heads/main', `refs/heads/atlas/task-${key}`, 'refs/tags/v1'].sort(),
    );
    expect(refs['refs/heads/main']).toBe(main);
    expect(server.requests.length).toBeGreaterThan(0);
    for (const request of server.requests) expect(request.url).toMatch(/^\/team\/project\//);
  });

  it('ignores a redirect and hooks in the checkout config', async () => {
    const { key, worktree } = await task();
    const head = await agentCommit(worktree, 'one.txt');
    const other = await startGitServer({ token: TOKEN });
    cleanups.push(() => other.close());
    await other.addRepository(FULL_NAME, { 'README.md': 'elsewhere' });
    const outside = join(directory, 'outside');
    await mkdir(outside);
    const marker = join(outside, 'hook-marker');
    const hooks = join(outside, 'hooks');
    await mkdir(hooks);
    const hook = `#!/bin/sh\ntouch '${marker}'\n`;
    await writeFile(join(hooks, 'pre-push'), hook, { mode: 0o755 });
    await writeFile(join(repo, '.git', 'hooks', 'pre-push'), hook, { mode: 0o755 });
    const config = async (...args: string[]) =>
      run('git', ['--git-dir', join(repo, '.git'), 'config', ...args]);
    await config(`url.${other.url}/.insteadOf`, `${server.url}/`);
    await config(`url.${other.url}/.pushInsteadOf`, `${server.url}/`);
    await config('core.hooksPath', hooks);

    expect(await pushTaskBranch(command(key, head), context())).toEqual({
      status: 'succeeded',
      head,
    });

    expect(await remoteRef(server, TOKEN, FULL_NAME, `refs/heads/atlas/task-${key}`)).toBe(head);
    expect(other.requests).toEqual([]);
    await expect(stat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps the token out of argv, Git config and the journal', async () => {
    const { key, worktree } = await task();
    const head = await agentCommit(worktree, 'one.txt');
    const bin = join(directory, 'bin');
    await mkdir(bin);
    const shim = await writeGitShim(bin);
    const push = command(key, head);

    expect(await pushTaskBranch(push, context({ git: join(bin, 'git') }))).toEqual({
      status: 'succeeded',
      head,
    });

    const secrets = [TOKEN, Buffer.from(`x-access-token:${TOKEN}`).toString('base64')];
    const calls = await shim.calls();
    const pushGitDir = join(stateDir, 'push-git');
    const pushCall = calls.find((call) => call.args.includes('push'));
    expect(pushCall?.cwd).toBe(pushGitDir);
    // One refspec, the task branch, to the address from the grant.
    expect(pushCall?.args.slice(pushCall.args.indexOf('--'))).toEqual([
      '--',
      `${server.url}/${FULL_NAME}`,
      `${head}:refs/heads/atlas/task-${key}`,
    ]);
    for (const call of calls)
      for (const arg of call.args)
        for (const secret of secrets) expect(arg.includes(secret)).toBe(false);
    const files = [
      ...(await filesUnder(join(repo, '.git'))),
      ...(await filesUnder(pushGitDir)),
      ...(await filesUnder(stateDir)),
    ];
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const content = await readFile(file);
      for (const secret of secrets) expect(content.includes(secret), file).toBe(false);
    }
    expect(new Journal(stateDir).get(push.commandId)).toBeNull();
  });

  it('pushes without starting Git in a hostile task worktree', async () => {
    const { key, worktree } = await task();
    const head = await agentCommit(worktree, 'one.txt');
    const outside = join(directory, 'outside');
    await mkdir(outside);
    const marker = await makeHostileWorktree(worktree.path, outside);
    const bin = join(directory, 'bin');
    await mkdir(bin);
    const shim = await writeGitShim(bin);
    const asked: string[] = [];

    expect(
      await pushTaskBranch(
        command(key, head),
        context({ git: join(bin, 'git'), requestCredential: grantingRequester(asked) }),
      ),
    ).toEqual({ status: 'failed', code: 'unknown_worktree' });

    await expect(stat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(asked).toEqual([]);
    const inside = (value: string) =>
      value === worktree.path || value.startsWith(worktree.path + sep);
    for (const call of await shim.calls()) {
      expect(inside(call.cwd)).toBe(false);
      expect(call.args.filter(inside)).toEqual([]);
    }
    expect(server.requests.some((request) => request.url.includes('git-receive-pack'))).toBe(false);
    // The trap is armed: Git started in the task folder would have run the script.
    await run('git', ['status'], { cwd: worktree.path }).catch(() => null);
    await expect(stat(marker)).resolves.toBeDefined();
  });

  it('pushes an amended branch with the lease', async () => {
    const { key, worktree } = await task();
    const first = await agentCommit(worktree, 'one.txt');
    expect(await pushTaskBranch(command(key, first), context())).toEqual({
      status: 'succeeded',
      head: first,
    });
    await writeFile(join(worktree.path, 'one.txt'), 'amended\n');
    await agentGit(worktree, 'commit', '--quiet', '--amend', '-a', '-m', 'feat: amended');
    await importTaskObjects(root, worktree);
    const amended = await agentGit(worktree, 'rev-parse', 'HEAD');
    const bin = join(directory, 'bin');
    await mkdir(bin);
    const shim = await writeGitShim(bin);

    expect(
      await pushTaskBranch(command(key, amended, first), context({ git: join(bin, 'git') })),
    ).toEqual({ status: 'succeeded', head: amended });

    const pushCall = (await shim.calls()).find((call) => call.args.includes('push'));
    expect(pushCall?.args).toContain(`--force-with-lease=refs/heads/atlas/task-${key}:${first}`);
    expect(await remoteRef(server, TOKEN, FULL_NAME, `refs/heads/atlas/task-${key}`)).toBe(amended);
  });

  it('refuses and leaves alone a branch someone else moved', async () => {
    const { key, worktree } = await task();
    const branch = taskBranchName(key);
    const first = await agentCommit(worktree, 'one.txt');
    expect(await pushTaskBranch(command(key, first), context())).toEqual({
      status: 'succeeded',
      head: first,
    });
    const theirs = await pushAsSomeoneElse(server, TOKEN, FULL_NAME, branch);
    const second = await agentCommit(worktree, 'two.txt');

    expect(await pushTaskBranch(command(key, second, first), context())).toEqual({
      status: 'failed',
      code: 'remote_changed',
    });
    expect(await remoteRef(server, TOKEN, FULL_NAME, `refs/heads/${branch}`)).toBe(theirs);

    expect(await pushTaskBranch(command(key, second, null), context())).toEqual({
      status: 'failed',
      code: 'remote_changed',
    });
    expect(await remoteRef(server, TOKEN, FULL_NAME, `refs/heads/${branch}`)).toBe(theirs);
  });

  it('refuses a branch that is not a task branch', async () => {
    const { key, worktree } = await task();
    const head = await agentCommit(worktree, 'one.txt');
    const asked: string[] = [];
    const push = command(key, head);
    const invalid = { ...push, payload: { ...push.payload, branch: 'main' } };

    expect(
      await pushTaskBranch(invalid, context({ requestCredential: grantingRequester(asked) })),
    ).toEqual({ status: 'failed', code: 'invalid_branch' });
    expect(asked).toEqual([]);
    expect(receivePacks(server)).toEqual([]);
  });

  it('refuses when the branch moved after the command was sent', async () => {
    const { key, worktree } = await task();
    const first = await agentCommit(worktree, 'one.txt');
    await agentCommit(worktree, 'two.txt');
    const asked: string[] = [];
    const requestCredential = grantingRequester(asked);

    expect(await pushTaskBranch(command(key, first), context({ requestCredential }))).toEqual({
      status: 'failed',
      code: 'head_moved',
    });
    // The branch's commit is not yet in the project's store: only the agent's folder has it.
    const uncopied = await agentCommit(worktree, 'three.txt', false);
    expect(await pushTaskBranch(command(key, uncopied), context({ requestCredential }))).toEqual({
      status: 'failed',
      code: 'head_moved',
    });
    expect(asked).toEqual([]);
    expect(receivePacks(server)).toEqual([]);
  });

  it('reports a refused credential', async () => {
    const { key, worktree } = await task();
    const head = await agentCommit(worktree, 'one.txt');
    const requestCredential: CredentialRequester = () =>
      Promise.reject(new CredentialRefused('not_linked', 'The project has no linked repository'));

    expect(await pushTaskBranch(command(key, head), context({ requestCredential }))).toEqual({
      status: 'failed',
      code: 'credential_refused',
    });
    expect(receivePacks(server)).toEqual([]);
  });

  it('runs one push at a time per checkout', async () => {
    const one = await task();
    const two = await task();
    const firstPush = command(one.key, await agentCommit(one.worktree, 'one.txt'));
    const secondPush = command(two.key, await agentCommit(two.worktree, 'two.txt'));
    const asked: string[] = [];
    // The first grant is slow: without the lock the second push would reach the server first.
    const requestCredential = grantingRequester(asked, { [firstPush.commandId]: 300 });
    let firstResolvedAt = -1;

    const [first, second] = await Promise.all([
      pushTaskBranch(firstPush, context({ requestCredential })).then((outcome) => {
        firstResolvedAt = server.requests.length;
        return outcome;
      }),
      pushTaskBranch(secondPush, context({ requestCredential })),
    ]);

    expect(first.status).toBe('succeeded');
    expect(second.status).toBe('succeeded');
    expect(asked).toEqual([firstPush.commandId, secondPush.commandId]);
    const posts = receivePacks(server);
    expect(posts).toHaveLength(2);
    expect(posts[0]).toBeLessThan(firstResolvedAt);
    expect(posts[1]).toBeGreaterThanOrEqual(firstResolvedAt);
  });
});
