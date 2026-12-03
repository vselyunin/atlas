import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGit } from '../src/repositories/clone.js';
import { adoptChildNotes, noteChild } from '../src/state/children.js';

// A Worker that is killed leaves its Git processes running. The next Worker to start in the same
// state directory ends them.

let stateDir: string;
let notes: string;
let stops: (() => void)[];
let children: ChildProcess[];

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'atlas-children-'));
  notes = join(stateDir, 'git-processes');
  stops = [];
  children = [];
});

afterEach(() => {
  for (const stop of stops) stop();
  for (const child of children) {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
  rmSync(stateDir, { recursive: true, force: true });
});

function adopt() {
  const adopted = adoptChildNotes(stateDir);
  stops.push(() => adopted.stop());
  return adopted;
}

// A process that leads its own group, as the Worker starts Git, with a child of its own.
function longRunning() {
  const child = spawn('sh', ['-c', 'sleep 60 & wait'], { detached: true, stdio: 'ignore' });
  children.push(child);
  const exited = new Promise<NodeJS.Signals | null>((resolve) => {
    child.on('exit', (_code, signal) => resolve(signal));
  });
  if (child.pid === undefined) throw new Error('The process did not start');
  return { pid: child.pid, exited };
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('the notes of running Git processes', () => {
  it('hold a process while it runs and nothing after it', () => {
    expect(adopt().ended).toBe(0);
    const { pid } = longRunning();

    const forget = noteChild(pid);
    expect(readdirSync(notes)).toEqual([String(pid)]);

    forget();
    expect(readdirSync(notes)).toEqual([]);
  });

  it('are not kept before a Worker has taken the state directory, or after it stopped', () => {
    const { pid } = longRunning();
    noteChild(pid)();
    expect(existsSync(notes)).toBe(false);

    adopt().stop();
    noteChild(pid);
    expect(readdirSync(notes)).toEqual([]);
  });

  it('are kept for the Git processes the Worker runs', async () => {
    adopt();
    // A program that runs long enough to be seen, started the way the Worker starts Git.
    const running = runGit('sh', ['-c', 'sleep 0.4; echo done'], {
      cwd: stateDir,
      env: { PATH: process.env.PATH ?? '' },
      signal: new AbortController().signal,
      timeoutMs: 10_000,
    });
    const during = readdirSync(notes);
    expect(during).toHaveLength(1);
    expect(alive(Number(during[0]))).toBe(true);

    expect(await running).toContain('done');
    expect(readdirSync(notes)).toEqual([]);
  });
});

describe('a Worker that starts after one that was killed', () => {
  it('ends the process groups that are still running and clears the notes', async () => {
    adopt();
    const first = longRunning();
    const second = longRunning();
    noteChild(first.pid);
    noteChild(second.pid);

    // The earlier Worker is gone without having cleared its notes.
    const next = adopt();

    expect(next.ended).toBe(2);
    expect(await first.exited).toBe('SIGKILL');
    expect(await second.exited).toBe('SIGKILL');
    expect(readdirSync(notes)).toEqual([]);
  });

  it('leaves a process alone whose number now belongs to another program', () => {
    mkdirSync(notes, { recursive: true });
    const other = longRunning();
    // A note of a process that started at another time under the same number.
    writeFileSync(join(notes, String(other.pid)), '1');

    expect(adopt().ended).toBe(0);

    expect(alive(other.pid)).toBe(true);
    expect(readdirSync(notes)).toEqual([]);
  });

  it('never signals the group of process 1, whatever its note says', () => {
    mkdirSync(notes, { recursive: true });
    const stat = readFileSync('/proc/1/stat', 'utf8');
    const started = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? '';
    writeFileSync(join(notes, '1'), started);

    expect(adopt().ended).toBe(0);

    expect(readdirSync(notes)).toEqual([]);
    expect(alive(process.pid)).toBe(true);
  });

  it('clears notes of processes that are gone and files that are no notes', () => {
    mkdirSync(notes, { recursive: true });
    writeFileSync(join(notes, '4000000000'), '12345');
    writeFileSync(join(notes, 'not-a-pid'), '12345');
    writeFileSync(join(notes, '-1'), '12345');
    writeFileSync(join(notes, '0'), '12345');

    expect(adopt().ended).toBe(0);

    expect(readdirSync(notes)).toEqual([]);
    // This test itself was not signalled: it is still here.
    expect(alive(process.pid)).toBe(true);
  });
});
