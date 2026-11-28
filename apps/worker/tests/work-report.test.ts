import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SessionWorkSchema } from '@atlas/contracts';
import { prepareConfig } from '../src/config.js';
import { SessionManager } from '../src/sessions/manager.js';
import type { SessionEvent } from '../src/sessions/manager.js';
import { agentObjectEnvironment, importTaskObjects } from '../src/sessions/objects.js';
import { WorkReporter, listTaskFolders, readTaskWork } from '../src/sessions/work.js';
import type { TaskWork } from '../src/sessions/work.js';
import { ensureWorktree } from '../src/sessions/worktree.js';
import type { Worktree } from '../src/sessions/worktree.js';
import { makeHostileWorktree, writeGitShim } from './support/git-shim.js';
import { startPayload } from './support/sessions.js';

const run = promisify(execFile);
const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];
const agentPath = fileURLToPath(new URL('./fixtures/agent.mjs', import.meta.url));
const TIMEOUT = { timeout: 10_000, interval: 20 };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let directory: string;
let root: string;
const cleanups: (() => void | Promise<void>)[] = [];

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'atlas-work-')));
  root = join(directory, 'repos');
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

async function git(cwd: string, ...args: string[]) {
  return (await run('git', [...identity, ...args], { cwd })).stdout.trim();
}

// A project with one seed commit, or with none when `seed` is false (ensureWorktree then makes
// an empty root commit), and a task worktree.
async function project(options: { seed?: boolean; relativePath?: string } = {}) {
  const relativePath = options.relativePath ?? 'app';
  const repo = join(root, relativePath);
  await mkdir(repo, { recursive: true });
  await git(repo, 'init', '--quiet', '-b', 'main');
  if (options.seed !== false) {
    await writeFile(join(repo, 'main.txt'), 'main\n');
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '--quiet', '-m', 'chore: seed');
  }
  const key = randomUUID();
  const worktree = await ensureWorktree(root, repo, startPayload(key, relativePath));
  return { repo, worktree, key, relativePath };
}

// Commits in the worktree as the agent does, then copies the objects as the Worker does.
async function agentCommit(worktree: Worktree, file: string, copy = true): Promise<string> {
  const env = { ...process.env, ...agentObjectEnvironment(worktree) };
  const agentGit = async (...args: string[]) =>
    (await run('git', [...identity, ...args], { cwd: worktree.path, env })).stdout.trim();
  await writeFile(join(worktree.path, file), `${file}\n`);
  await agentGit('add', '-A');
  await agentGit('commit', '--quiet', '-m', `feat: ${file}`);
  const tip = await agentGit('rev-parse', 'HEAD');
  if (copy) await importTaskObjects(root, worktree);
  return tip;
}

describe('readTaskWork', () => {
  it('reports the branch commit and how far it is ahead', async () => {
    const { repo, worktree, key, relativePath } = await project();
    await git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    await git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    const first = await agentCommit(worktree, 'one.txt');
    const tip = await agentCommit(worktree, 'two.txt');
    // The checkout's own branch moves on, so counting from HEAD would give 1.
    await git(repo, 'update-ref', 'refs/heads/main', first);

    expect(await readTaskWork(root, relativePath, key)).toEqual({ head: tip, ahead: 2 });
  });

  it('counts from the checkout HEAD when there is no origin', async () => {
    const { worktree, key, relativePath } = await project({ seed: false });
    const start = await readTaskTipOf(worktree);
    expect(await readTaskWork(root, relativePath, key)).toEqual({ head: start, ahead: 0 });

    const tip = await agentCommit(worktree, 'one.txt');

    expect(await readTaskWork(root, relativePath, key)).toEqual({ head: tip, ahead: 1 });
  });

  it('reports null while the commit is not in the project store', async () => {
    const { worktree, key, relativePath } = await project();
    await agentCommit(worktree, 'one.txt', false);

    expect(await readTaskWork(root, relativePath, key)).toEqual({ head: null, ahead: 0 });
  });

  it('reports null when the branch file is not a commit', async () => {
    const { worktree, key, relativePath } = await project();
    await writeFile(join(worktree.commonDir, 'refs', 'heads', worktree.branch), 'garbage\n');

    expect(await readTaskWork(root, relativePath, key)).toEqual({ head: null, ahead: 0 });
  });

  it('starts no Git process in a hostile task worktree', async () => {
    const { worktree, key, relativePath } = await project();
    const tip = await agentCommit(worktree, 'one.txt');
    const outside = join(directory, 'outside');
    await mkdir(outside);
    const marker = await makeHostileWorktree(worktree.path, outside);
    const bin = join(directory, 'bin');
    await mkdir(bin);
    const shim = await writeGitShim(bin);
    vi.stubEnv('PATH', `${shim.bin}:${process.env.PATH ?? ''}`);
    const sent: TaskWork[] = [];
    const reporter = new WorkReporter((work) => sent.push(work));
    cleanups.push(() => reporter.stop());

    expect(await readTaskWork(root, relativePath, key)).toEqual({ head: tip, ahead: 1 });
    await reporter.reportKnown(root);

    expect(sent).toEqual([{ sessionId: key, head: tip, ahead: 1 }]);
    await expect(stat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    const calls = await shim.calls();
    expect(calls.length).toBeGreaterThan(0);
    const inside = (value: string) =>
      value === worktree.path || value.startsWith(worktree.path + sep);
    for (const call of calls) {
      expect(inside(call.cwd)).toBe(false);
      expect(call.args.filter(inside)).toEqual([]);
      expect(call.args.slice(0, 2)).toEqual(['--git-dir', worktree.commonDir]);
    }
    // The trap is armed: Git started in the task folder would have run the script.
    vi.unstubAllEnvs();
    await run('git', ['status'], { cwd: worktree.path }).catch(() => null);
    await expect(stat(marker)).resolves.toBeDefined();
  });
});

async function readTaskTipOf(worktree: Worktree): Promise<string> {
  return (
    await readFile(join(worktree.commonDir, 'refs', 'heads', worktree.branch), 'utf8')
  ).trim();
}

describe('WorkReporter', () => {
  it('reports no text from the agent', async () => {
    const { worktree, key, relativePath } = await project();
    await agentCommit(worktree, 'one.txt');
    const sent: TaskWork[] = [];
    const reporter = new WorkReporter((work) => sent.push(work));
    cleanups.push(() => reporter.stop());

    reporter.report(root, relativePath, key);

    await vi.waitFor(() => expect(sent).toHaveLength(1), TIMEOUT);
    const message = SessionWorkSchema.parse({
      protocolVersion: 1,
      messageId: randomUUID(),
      type: 'session.work',
      payload: sent[0],
    });
    expect(Object.keys(message.payload)).toEqual(['sessionId', 'head', 'ahead']);
  });

  it('sends at most one report per task per interval', async () => {
    const { worktree, key, relativePath } = await project();
    await agentCommit(worktree, 'one.txt');
    const sent: TaskWork[] = [];
    const reporter = new WorkReporter((work) => sent.push(work), { minIntervalMs: 200 });
    cleanups.push(() => reporter.stop());

    for (let call = 0; call < 10; call++) reporter.report(root, relativePath, key);
    await sleep(250);

    // The trailing read may still be under way when 250 ms have passed.
    await vi.waitFor(() => expect(sent).toHaveLength(2), TIMEOUT);
    await sleep(300);
    expect(sent).toHaveLength(2);
  });

  it('lists only task folders named by a task id', async () => {
    const { key, relativePath } = await project({ relativePath: 'team/my app' });
    const folder = join(root, '.atlas-worktrees', encodeURIComponent(relativePath));
    await mkdir(join(folder, 'abcd1234'));
    const elsewhere = join(directory, 'elsewhere');
    await mkdir(elsewhere);
    await symlink(elsewhere, join(folder, randomUUID()));

    expect(await listTaskFolders(root)).toEqual([{ relativePath, key }]);
  });
});

describe('a session', () => {
  it('reports work at a turn end and at exit', async () => {
    // A stand-in agent named `claude`, so the Worker gives it the status hooks.
    const bin = join(directory, 'bin');
    const home = join(directory, 'home');
    await mkdir(bin);
    await mkdir(home);
    const agent = join(bin, 'claude');
    await writeFile(agent, `#!/bin/sh\nexec '${process.execPath}' '${agentPath}' "$@"\n`, {
      mode: 0o755,
    });
    const config = prepareConfig({
      apiUrl: 'ws://127.0.0.1:1/api/v1/workers/connect',
      token: 'test-token',
      id: 'atlas:test',
      name: 'Test worker',
      root,
      stateDir: join(directory, 'state'),
      agent: { command: [agent], sandbox: 'off' },
    });
    const repo = join(root, 'app');
    await mkdir(repo, { recursive: true });
    await git(repo, 'init', '--quiet', '-b', 'main');
    const events: SessionEvent[] = [];
    const work: TaskWork[] = [];
    const manager = new SessionManager(config, (event) => events.push(event), {
      home,
      statusPollMs: 20,
      objectSyncMs: 60_000,
      onWork: (item) => work.push(item),
      workIntervalMs: 50,
    });
    const payload = startPayload(randomUUID(), 'app');
    cleanups.push(async () => {
      manager.stopAll();
      await vi.waitFor(
        () => expect(events.some((event) => event.type === 'session.exit')).toBe(true),
        TIMEOUT,
      );
    });
    const output = () =>
      events
        .flatMap((event) => (event.type === 'session.output' ? [event.payload.data] : []))
        .join('');

    await manager.start(payload);
    await vi.waitFor(() => expect(output()).toContain('ARGS '), TIMEOUT);
    const args = JSON.parse(/ARGS (.*)/.exec(output())?.[1] ?? '[]') as string[];
    const settings = JSON.parse(args[args.lastIndexOf('--settings') + 1] ?? '{}') as {
      hooks: Record<string, { hooks: { command: string }[] }[]>;
    };
    const statusFile = /'([^']+)'$/.exec(settings.hooks.Stop?.[0]?.hooks[0]?.command ?? '')?.[1];
    expect(statusFile).toBeDefined();
    manager.input(payload.sessionId, payload.runId, 'commit\n');
    await vi.waitFor(() => expect(output()).toContain('COMMITTED'), TIMEOUT);

    await appendFile(statusFile ?? '', 'idle -\n');

    await vi.waitFor(() => expect(work).toHaveLength(1), TIMEOUT);
    const tip = await git(repo, 'rev-parse', `atlas/task-${payload.sessionId}`);
    expect(work[0]).toEqual({ sessionId: payload.sessionId, head: tip, ahead: 1 });

    await sleep(100);
    manager.input(payload.sessionId, payload.runId, 'exit 0\n');
    await vi.waitFor(
      () => expect(events.some((event) => event.type === 'session.exit')).toBe(true),
      TIMEOUT,
    );
    await vi.waitFor(() => expect(work).toHaveLength(2), TIMEOUT);
    expect(work[1]).toEqual({ sessionId: payload.sessionId, head: tip, ahead: 1 });
  });
});
