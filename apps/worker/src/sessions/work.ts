import { execFile } from 'node:child_process';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { taskBranchName } from '@atlas/contracts';
import { resolveTarget } from '../repositories/paths.js';
import { readTaskTip } from './objects.js';
import { childEnvironment } from './worktree.js';

// The Worker tells the API which commit each task branch points at and how many commits it has
// that the project's base does not. The agent owns its task worktree, so nothing here starts Git
// there: the branch file is read as data from the project's Git folder, and every Git process
// runs with `--git-dir` set to that folder and no working directory option.

const run = promisify(execFile);
const TIMEOUT_MS = 30_000;
// What SessionWorkSchema accepts.
const MAX_AHEAD = 1_000_000;
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Counted from the first of these that names a commit; when none does, every commit counts.
const BASES = ['refs/remotes/origin/HEAD', 'HEAD'];

export const WORK_REPORT_INTERVAL_MS = 5_000;

export interface TaskWork {
  sessionId: string;
  head: string | null;
  ahead: number;
}

async function isRealDirectory(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => null);
  return (
    info !== null &&
    info.isDirectory() &&
    !info.isSymbolicLink() &&
    (await realpath(path).catch(() => null)) === path
  );
}

// File reads only: the task folders under `<root>/.atlas-worktrees/<encoded relative path>/`
// that are real directories named by a task ID. Older folders with a short key are skipped: their
// branch is not the branch of the task ID.
export async function listTaskFolders(
  root: string,
): Promise<Array<{ relativePath: string; key: string }>> {
  const base = resolve(root, '.atlas-worktrees');
  if (!(await isRealDirectory(base))) return [];
  const folders: Array<{ relativePath: string; key: string }> = [];
  for (const project of await readdir(base, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    let relativePath: string;
    try {
      relativePath = decodeURIComponent(project.name);
    } catch {
      continue;
    }
    if (encodeURIComponent(relativePath) !== project.name) continue;
    const entries = await readdir(join(base, project.name), { withFileTypes: true }).catch(
      () => [],
    );
    for (const entry of entries) {
      if (entry.isDirectory() && TASK_ID.test(entry.name)) {
        folders.push({ relativePath, key: entry.name });
      }
    }
  }
  return folders;
}

// The commit of the task branch and how far it is ahead of the project's base. `head` is null and
// `ahead` 0 when the branch file cannot be read or the commit is not yet in the project's object
// store. Throws when the project or its Git folder is unusable, or Git fails to count.
export async function readTaskWork(
  root: string,
  relativePath: string,
  key: string,
  options: { git?: string } = {},
): Promise<{ head: string | null; ahead: number }> {
  const repository = await resolveTarget(root, relativePath);
  const commonDir = join(repository, '.git');
  if (!(await isRealDirectory(commonDir))) {
    throw new Error("The project's Git folder must be a real directory");
  }
  const branch = taskBranchName(key);
  // readTaskTip reads only the branch file in the common Git folder and its packed refs.
  const head = await readTaskTip({
    path: repository,
    branch,
    gitDir: commonDir,
    commonDir,
    objectDir: join(commonDir, 'objects'),
  }).catch(() => null);
  if (head === null) return { head: null, ahead: 0 };

  const env = childEnvironment(root);
  const git = async (args: string[]) =>
    (
      await run(options.git ?? 'git', ['--git-dir', commonDir, ...args], {
        env,
        timeout: TIMEOUT_MS,
      })
    ).stdout.trim();
  const commit = (name: string) =>
    git(['rev-parse', '--verify', '--quiet', `${name}^{commit}`]).catch(() => null);

  // Without the agent's object folder: the commit counts only once the Worker has copied it.
  if ((await commit(head)) !== head) return { head: null, ahead: 0 };
  let base: string | null = null;
  for (const name of BASES) {
    base = await commit(name);
    if (base !== null && base !== '') break;
    base = null;
  }
  const count = await git(['rev-list', '--count', head, ...(base === null ? [] : ['--not', base])]);
  const ahead = Number(count);
  if (!Number.isSafeInteger(ahead) || ahead < 0) throw new Error('Git did not count the commits');
  return { head, ahead: Math.min(ahead, MAX_AHEAD) };
}

interface Window {
  timer: NodeJS.Timeout;
  // A report asked for while the window was open, sent when it closes.
  pending?: { root: string; relativePath: string };
}

export class WorkReporter {
  private readonly windows = new Map<string, Window>();
  // One read at a time per task, so reports leave in the order they were read.
  private readonly reads = new Map<string, Promise<void>>();
  private readonly intervalMs: number;
  private readonly git: string | undefined;
  private stopped = false;

  constructor(
    private readonly send: (work: TaskWork) => void,
    options: { minIntervalMs?: number; git?: string } = {},
  ) {
    this.intervalMs = options.minIntervalMs ?? WORK_REPORT_INTERVAL_MS;
    this.git = options.git;
  }

  // At most one message per task per interval; a suppressed call sends once when it ends.
  report(root: string, relativePath: string, sessionId: string): void {
    if (this.stopped) return;
    const open = this.windows.get(sessionId);
    if (open) {
      open.pending = { root, relativePath };
      return;
    }
    void this.sendWork(root, relativePath, sessionId);
    this.openWindow(sessionId);
  }

  // Reports every task folder, for example when the Worker connects. Never rejects.
  async reportKnown(root: string): Promise<void> {
    const folders = await listTaskFolders(root).catch(() => []);
    for (const { relativePath, key } of folders) {
      if (this.stopped) return;
      await this.sendWork(root, relativePath, key);
    }
  }

  stop(): void {
    this.stopped = true;
    for (const { timer } of this.windows.values()) clearTimeout(timer);
    this.windows.clear();
  }

  private openWindow(sessionId: string) {
    const window: Window = {
      timer: setTimeout(() => {
        this.windows.delete(sessionId);
        const { pending } = window;
        if (pending === undefined || this.stopped) return;
        void this.sendWork(pending.root, pending.relativePath, sessionId);
        this.openWindow(sessionId);
      }, this.intervalMs),
    };
    window.timer.unref();
    this.windows.set(sessionId, window);
  }

  // Reads after any earlier read of the task and sends the result. A task whose work cannot be
  // read is not reported; the next turn end, exit or connection tries again.
  private sendWork(root: string, relativePath: string, sessionId: string): Promise<void> {
    const previous = this.reads.get(sessionId) ?? Promise.resolve();
    const current: Promise<void> = previous
      .then(async () => {
        if (this.stopped) return;
        const options = this.git === undefined ? {} : { git: this.git };
        const work = await readTaskWork(root, relativePath, sessionId, options).catch(() => null);
        if (work !== null && !this.stopped) this.send({ sessionId, ...work });
      })
      .catch(() => {})
      .finally(() => {
        if (this.reads.get(sessionId) === current) this.reads.delete(sessionId);
      });
    this.reads.set(sessionId, current);
    return current;
  }
}
