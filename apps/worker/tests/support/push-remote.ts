import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { GitServer } from './git-server.js';

// Helpers that look at and change a repository on the stand-in Git server the way another party
// would. The token reaches Git as an Authorization header through the environment
// (GIT_CONFIG_COUNT), never on the command line. A Git process that records its arguments is
// `writeGitShim` in `git-shim.ts`.

const run = promisify(execFile);

function authorizedEnvironment(token: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith('GIT_') && !name.startsWith('ATLAS_')) env[name] = value;
  }
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return {
    ...env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.extraHeader',
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    GIT_AUTHOR_NAME: 'Someone Else',
    GIT_AUTHOR_EMAIL: 'someone@example.com',
    GIT_COMMITTER_NAME: 'Someone Else',
    GIT_COMMITTER_EMAIL: 'someone@example.com',
  };
}

async function git(token: string, args: string[], cwd?: string): Promise<string> {
  return (await run('git', args, { cwd, env: authorizedEnvironment(token), timeout: 30_000 }))
    .stdout;
}

const address = (server: GitServer, fullName: string) => `${server.url}/${fullName}`;

/** Every branch and tag of the repository, by full ref name. */
export async function remoteRefs(
  server: GitServer,
  token: string,
  fullName: string,
): Promise<Record<string, string>> {
  const output = await git(token, ['ls-remote', '--refs', '--', address(server, fullName)]);
  const refs: Record<string, string> = {};
  for (const line of output.split('\n')) {
    const [id, name] = line.split('\t');
    if (id && name) refs[name] = id;
  }
  return refs;
}

/** The commit a ref of the repository points at, or null when it does not exist. */
export async function remoteRef(
  server: GitServer,
  token: string,
  fullName: string,
  ref: string,
): Promise<string | null> {
  return (await remoteRefs(server, token, fullName))[ref] ?? null;
}

/** Clones the repository into `destination`, as a user would. */
export async function cloneAs(
  server: GitServer,
  token: string,
  fullName: string,
  destination: string,
): Promise<void> {
  await git(token, ['clone', '--quiet', '--', address(server, fullName), destination]);
}

/** A second clone commits on the branch and pushes it. Returns the new commit. */
export async function pushAsSomeoneElse(
  server: GitServer,
  token: string,
  fullName: string,
  branch: string,
): Promise<string> {
  const work = await mkdtemp(join(tmpdir(), 'atlas-someone-else-'));
  try {
    await cloneAs(server, token, fullName, work);
    const exists = (await remoteRef(server, token, fullName, `refs/heads/${branch}`)) !== null;
    await git(
      token,
      exists
        ? ['checkout', '--quiet', '-b', branch, `origin/${branch}`]
        : ['checkout', '-b', branch],
      work,
    );
    await writeFile(join(work, 'someone-else.txt'), `${Date.now()}\n`);
    await git(token, ['add', '--all'], work);
    await git(token, ['commit', '--quiet', '--message', 'Someone else'], work);
    await git(token, ['push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`], work);
    return (await git(token, ['rev-parse', 'HEAD'], work)).trim();
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
