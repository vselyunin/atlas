import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  COPY_TOO_LARGE,
  IMPORT_FAILED,
  agentObjectEnvironment,
  importTaskObjects,
  startObjectSync,
} from '../src/sessions/objects.js';
import { ensureWorktree } from '../src/sessions/worktree.js';
import type { Worktree } from '../src/sessions/worktree.js';
import { createHarness, startPayload } from './support/sessions.js';
import type { Harness } from './support/sessions.js';

// The copy of an agent's commits into the project's store: its size limit, a forged pack, and a
// failure that is said while the session still runs.

const run = promisify(execFile);
const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];
const NO_COMMIT = `${IMPORT_FAILED}: the task branch does not point at a commit`;

let directory: string;
let root: string;
let harness: Harness | undefined;

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'atlas-copy-')));
  root = join(directory, 'repos');
});

afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
  await rm(directory, { recursive: true, force: true });
});

// Git as the user runs it in the project folder: no agent object folder in sight.
async function git(cwd: string, ...args: string[]) {
  return (await run('git', [...identity, ...args], { cwd })).stdout.trim();
}

// Git as the agent runs it in its worktree.
function agentEnv(worktree: Worktree) {
  return { ...process.env, ...agentObjectEnvironment(worktree) };
}
async function agentGit(worktree: Worktree, ...args: string[]) {
  const options = { cwd: worktree.path, env: agentEnv(worktree) };
  return (await run('git', [...identity, ...args], options)).stdout.trim();
}

async function project() {
  const repo = join(root, 'app');
  await mkdir(repo, { recursive: true });
  await git(repo, 'init', '--quiet', '-b', 'main');
  await writeFile(join(repo, 'main.txt'), 'main\n');
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '--quiet', '-m', 'chore: seed');
  const worktree = await ensureWorktree(root, repo, startPayload(randomUUID(), 'app'));
  return { repo, worktree };
}

async function agentCommit(worktree: Worktree, file: string, text: string) {
  await writeFile(join(worktree.path, file), text);
  await agentGit(worktree, 'add', '-A');
  await agentGit(worktree, 'commit', '--quiet', '-m', `feat: ${file}`);
  return agentGit(worktree, 'rev-parse', 'HEAD');
}

const objectFile = (folder: string, name: string) => join(folder, name.slice(0, 2), name.slice(2));
const branchFile = (worktree: Worktree) =>
  join(worktree.commonDir, 'refs', 'heads', ...worktree.branch.split('/'));

describe('the size limit of one copy', () => {
  it('refuses commits that are larger and copies none of them', async () => {
    const { repo, worktree } = await project();
    const tip = await agentCommit(worktree, 'work.txt', 'work\n');

    await expect(importTaskObjects(root, worktree, undefined, { maxBytes: 16 })).rejects.toThrow(
      COPY_TOO_LARGE,
    );

    await expect(git(repo, 'cat-file', '-e', tip)).rejects.toThrow();
    expect(await git(repo, 'show', 'main:main.txt')).toBe('main');
  });

  it('copies commits up to the limit, and the refused ones once the limit allows them', async () => {
    const { repo, worktree } = await project();
    const tip = await agentCommit(worktree, 'work.txt', 'work\n');
    await expect(importTaskObjects(root, worktree, undefined, { maxBytes: 16 })).rejects.toThrow();

    expect(await importTaskObjects(root, worktree, undefined, { maxBytes: 1024 * 1024 })).toBe(tip);

    expect(await git(repo, 'show', `${worktree.branch}:work.txt`)).toBe('work');
  });

  it('is reported at the end of a session under the reason for it', async () => {
    const { worktree } = await project();
    await agentCommit(worktree, 'work.txt', 'work\n');
    // The limit itself is fixed; the message is what a session shows.
    const failure = await importTaskObjects(root, worktree, undefined, { maxBytes: 1 }).catch(
      (error: unknown) => (error instanceof Error ? error.message : ''),
    );
    expect(failure).toBe('the new commits are larger than Atlas copies at once');
  });
});

// Rewrites a version 2 pack index that lists one object so that it lists it under `name`.
async function renameOnlyEntry(indexPath: string, name: string) {
  const index = await readFile(indexPath);
  const fanout = 8;
  const names = fanout + 256 * 4;
  expect(index.readUInt32BE(fanout + 255 * 4)).toBe(1);
  const first = Number.parseInt(name.slice(0, 2), 16);
  for (let byte = 0; byte < 256; byte += 1) {
    index.writeUInt32BE(byte >= first ? 1 : 0, fanout + byte * 4);
  }
  Buffer.from(name, 'hex').copy(index, names);
  const body = index.subarray(0, index.length - 20);
  createHash('sha1')
    .update(body)
    .digest()
    .copy(index, index.length - 20);
  await rm(indexPath, { force: true });
  await writeFile(indexPath, index);
}

describe('a pack the agent forged', () => {
  it('cannot put changed content under the name of another object', async () => {
    const { repo, worktree } = await project();
    const tip = await agentCommit(worktree, 'work.txt', 'real\n');
    const real = await agentGit(worktree, 'rev-parse', 'HEAD:work.txt');
    expect(real).toHaveLength(40);
    await writeFile(join(directory, 'evil.txt'), 'evil\n');
    const evil = await agentGit(worktree, 'hash-object', '-w', join(directory, 'evil.txt'));

    // A pack that holds the evil content, with an index that lists it under the real name.
    const packs = join(worktree.objectDir, 'pack');
    await mkdir(packs, { recursive: true });
    const packing = run('git', ['pack-objects', '-q', join(packs, 'pack')], {
      cwd: worktree.path,
      env: agentEnv(worktree),
    });
    packing.child.stdin?.end(`${evil}\n`);
    await packing;
    const index = (await readdir(packs)).find((name) => name.endsWith('.idx'));
    if (!index) throw new Error('No pack was written');
    await renameOnlyEntry(join(packs, index), real);
    await rm(objectFile(worktree.objectDir, real), { force: true });
    await rm(objectFile(worktree.objectDir, evil), { force: true });
    // The agent's Git now reads the evil content under the real name.
    expect(await agentGit(worktree, 'cat-file', 'blob', real)).toBe('evil');

    await expect(importTaskObjects(root, worktree)).rejects.toThrow();

    // Nothing in the project's store answers to the real name, and the branch is not usable.
    await expect(git(repo, 'cat-file', '-e', real)).rejects.toThrow();
    await expect(git(repo, 'show', `${tip}:work.txt`)).rejects.toThrow();
    expect(await git(repo, 'show', 'main:main.txt')).toBe('main');
  });
});

describe('a copy that fails while the session runs', () => {
  it('is told once for each failure in a row, and again after a copy that worked', async () => {
    const { worktree } = await project();
    const good = await agentCommit(worktree, 'work.txt', 'work\n');
    const told: string[] = [];
    const sync = startObjectSync(root, worktree, 60_000, (message) => told.push(message));
    try {
      await sync.sync();
      expect(told).toEqual([]);

      await writeFile(branchFile(worktree), 'garbage\n');
      await sync.sync();
      await sync.sync();
      expect(told).toEqual([NO_COMMIT]);

      await writeFile(branchFile(worktree), `${good}\n`);
      await sync.sync();
      await writeFile(branchFile(worktree), 'garbage\n');
      await sync.sync();
      expect(told).toEqual([NO_COMMIT, NO_COMMIT]);
    } finally {
      await sync.finish();
    }
  });

  it('is left to the result of the last copy when the session ends', async () => {
    const { worktree } = await project();
    const told: string[] = [];
    const sync = startObjectSync(root, worktree, 60_000, (message) => told.push(message));
    await sync.sync();
    await writeFile(branchFile(worktree), 'garbage\n');

    expect(await sync.finish()).toBe(NO_COMMIT);
    expect(told).toEqual([]);
  });

  it('keeps copying when telling fails', async () => {
    const { repo, worktree } = await project();
    const sync = startObjectSync(root, worktree, 60_000, () => {
      throw new Error('nobody listens');
    });
    await writeFile(branchFile(worktree), 'garbage\n');
    await sync.sync();
    await rm(branchFile(worktree));
    const tip = await agentCommit(worktree, 'work.txt', 'work\n');

    expect(await sync.finish()).toBeNull();
    await git(repo, 'cat-file', '-e', tip);
  });

  it('is shown in the terminal of the session', async () => {
    harness = await createHarness({ objectSyncMs: 25 });
    const repo = await harness.initRepository('app');
    const payload = startPayload(randomUUID(), 'app');
    await harness.manager.start(payload);
    await harness.waitForOutput(payload.sessionId, 'READY');

    await writeFile(
      join(repo, '.git', 'refs', 'heads', 'atlas', `task-${payload.sessionId}`),
      'garbage\n',
    );

    await harness.waitForOutput(payload.sessionId, `Atlas: ${NO_COMMIT}`);
    // The session goes on until it ends by itself, and the failure is said once.
    harness.manager.input(payload.sessionId, payload.runId, 'exit 0\n');
    const exit = await harness.waitFor('session.exit', payload.sessionId);
    expect(exit.payload).toMatchObject({ exitCode: 0, message: NO_COMMIT });
    expect(harness.output(payload.sessionId).split(`Atlas: ${NO_COMMIT}`)).toHaveLength(2);
  });
});
