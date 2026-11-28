import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface GitCall {
  // The physical working directory Git was started in.
  cwd: string;
  args: string[];
}

export interface GitShim {
  // Put this folder first on PATH so `git` resolves to the shim.
  bin: string;
  calls(): Promise<GitCall[]>;
}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

// Turns a task folder into a trap: its `.git` file points at a nested repository whose config
// runs a script for `core.fsmonitor` and `core.sshCommand`. Any Git process that reads that
// config creates the returned marker file. `outside` holds the script and the marker and must not
// be inside the task folder.
export async function makeHostileWorktree(taskFolder: string, outside: string): Promise<string> {
  const marker = join(outside, 'hostile-marker');
  const script = join(outside, 'hostile.sh');
  await writeFile(script, `#!/bin/sh\ntouch ${quote(marker)}\n`, { mode: 0o755 });
  const nested = join(taskFolder, 'nested');
  await run('git', ['init', '--quiet', nested]);
  for (const name of ['core.fsmonitor', 'core.sshCommand']) {
    await run('git', ['config', name, script], { cwd: nested });
  }
  await writeFile(join(taskFolder, '.git'), `gitdir: ${join(nested, '.git')}\n`);
  return marker;
}

// Writes a `git` into `folder` that logs its working directory and each argument, then runs the
// real Git. Each call is logged as NUL-separated fields: the working directory, the number of
// arguments, then the arguments, so an argument with a line break stays one entry.
export async function writeGitShim(folder: string): Promise<GitShim> {
  const real = (await run('sh', ['-c', 'command -v git'])).stdout.trim();
  const log = join(folder, 'git-calls.log');
  await writeFile(log, '');
  const script = `#!/bin/sh
printf '%s\\0%s\\0' "$(pwd -P)" "$#" >> ${quote(log)}
for arg in "$@"; do printf '%s\\0' "$arg" >> ${quote(log)}; done
exec ${quote(real)} "$@"
`;
  await writeFile(join(folder, 'git'), script, { mode: 0o755 });
  return {
    bin: folder,
    async calls() {
      const fields = (await readFile(log, 'utf8')).split('\0');
      const calls: GitCall[] = [];
      let index = 0;
      while (index + 1 < fields.length) {
        const cwd = fields[index] ?? '';
        const count = Number(fields[index + 1]);
        calls.push({ cwd, args: fields.slice(index + 2, index + 2 + count) });
        index += 2 + count;
      }
      return calls;
    },
  };
}
