import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Git runs in its own process group, so a Worker that is killed leaves it running. Each such
// process is noted in the state directory while it runs; the next Worker to start there ends the
// ones still alive. A PID alone could by then belong to another program, so each note also holds
// the process's start time as Linux reports it. Where that cannot be read, nothing is noted.

const FOLDER = 'git-processes';
const PID = /^[1-9]\d{0,9}$/;

let folder: string | undefined;

// Field 22 of /proc/<pid>/stat: when the process started, in clock ticks since boot. The fields
// are counted after the command name, which is in brackets and may itself hold spaces or brackets.
function startTime(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Ends the Git process groups an earlier Worker left running in this state directory, then has
 * `noteChild` keep its notes there. Call it while holding the state directory's lock. Returns
 * how many groups were ended and a function that stops the note-keeping.
 */
export function adoptChildNotes(stateDir: string): { ended: number; stop(): void } {
  const path = join(stateDir, FOLDER);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  let ended = 0;
  for (const name of readdirSync(path)) {
    const file = join(path, name);
    try {
      if (PID.test(name)) {
        const pid = Number(name);
        const noted = readFileSync(file, 'utf8').trim();
        // Never 1: a signal to group 1 would reach every process of the user.
        if (pid > 1 && noted !== '' && startTime(pid) === noted) {
          process.kill(-pid, 'SIGKILL');
          ended += 1;
        }
      }
    } catch {
      // The group is already gone, or the note cannot be read.
    }
    rmSync(file, { force: true });
  }
  folder = path;
  return {
    ended,
    stop() {
      if (folder === path) folder = undefined;
    },
  };
}

/** Notes a process that leads its own group. Call the returned function when it has exited. */
export function noteChild(pid: number | undefined): () => void {
  const path = folder;
  if (path === undefined || pid === undefined) return () => {};
  const started = startTime(pid);
  if (started === undefined) return () => {};
  const file = join(path, String(pid));
  try {
    writeFileSync(file, started, { mode: 0o600 });
  } catch {
    return () => {};
  }
  return () => rmSync(file, { force: true });
}
