import { chmod, lstat, mkdir, readFile, realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { CommitIdSchema, TASK_BRANCH_PATTERN, isBaseBranchName } from '@atlas/contracts';
import type { RepositoryPush, TaskWorkErrorCode } from '@atlas/contracts';
import { alternatesEntry, readTaskTip } from '../sessions/objects.js';
import { requireLinkedWorktree } from '../sessions/worktree.js';
import {
  GitFailure,
  TOKEN_VARIABLE,
  cloneEnvironment,
  localConfig,
  networkConfig,
  repositoryAddress,
  requestCredential,
  runGit,
  withConfig,
} from './clone.js';
import { CredentialRefused } from './credential.js';
import type { CredentialRequester, GrantedCredential } from './credential.js';
import { resolveTarget } from './paths.js';

// The Worker pushes one task branch on the API's request. The agent owns its task worktree and may
// have changed it, so nothing here starts Git there: the worktree's links and the branch file are
// read as files. The network process runs from a private, empty Git folder in the Worker's state
// directory that borrows the project's objects through GIT_ALTERNATE_OBJECT_DIRECTORIES, so the
// checkout's config (address rewrites, hooks, helpers) is never read. The token lives in memory
// and in the environment of the network processes only. A push is never journalled.
//
// When the API names a base branch, the Worker first asks the host whether it has any branch of
// its own and, if not, creates the base branch at the checkout's own base commit. That commit must
// already be part of the task branch, so the base branch publishes nothing the task push would not.

export const PUSH_TIME_LIMIT_MS = 5 * 60_000;
const LOCAL_TIME_LIMIT_MS = 60_000;
// Each step that creates a missing base branch. The time they use is taken off the task push's
// limit, so a push still ends before the API's deadline.
const BASE_TIME_LIMIT_MS = 20_000;
// Below the size at which runGit stops keeping a process's output.
const LISTING_LIMIT = 60_000;
const BRANCH_PREFIX = 'atlas/task-';
const PUSH_FOLDER = 'push-git';

export interface PushContext {
  root: string;
  stateDir: string;
  gitHostUrl: string;
  requestCredential: CredentialRequester;
  /** Aborted when the Worker stops: the running Git process is ended. */
  signal: AbortSignal;
  git?: string;
  /** How long to wait for a credential reply; tests shorten it. */
  credentialTimeoutMs?: number;
}

export type PushOutcome =
  | { status: 'succeeded'; head: string; createdBaseBranch?: string }
  | { status: 'failed'; code: TaskWorkErrorCode };

const failed = (code: TaskWorkErrorCode): PushOutcome => ({ status: 'failed', code });

async function isRealDirectory(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => null);
  return (
    info !== null &&
    info.isDirectory() &&
    !info.isSymbolicLink() &&
    (await realpath(path).catch(() => null)) === path
  );
}

// One push at a time per project checkout. Each chain link settles before the next one starts.
const checkouts = new Map<string, Promise<void>>();

function oneAtATime<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = checkouts.get(key) ?? Promise.resolve();
  const current = previous.then(task);
  const settled = current.then(
    () => undefined,
    () => undefined,
  );
  checkouts.set(key, settled);
  void settled.then(() => {
    if (checkouts.get(key) === settled) checkouts.delete(key);
  });
  return current;
}

// The private Git folder, made once per state directory: an empty bare repository with no
// templates, so it has no hooks. Only the Worker can open it.
const pushFolders = new Map<string, Promise<string>>();

function pushFolder(stateDir: string, git: string, env: Record<string, string>): Promise<string> {
  const folder = join(stateDir, PUSH_FOLDER);
  let made = pushFolders.get(folder);
  if (made === undefined) {
    made = (async () => {
      await mkdir(folder, { mode: 0o700 }).catch((error: unknown) => {
        if ((error as { code?: unknown }).code !== 'EEXIST') throw error;
      });
      if (!(await isRealDirectory(folder))) throw new Error('The push folder must be a directory');
      await chmod(folder, 0o700);
      const initialised = await stat(join(folder, 'HEAD')).then(
        () => true,
        () => false,
      );
      if (!initialised) {
        await runGit(
          git,
          withConfig(
            [...localConfig, 'init.defaultBranch=main'],
            ['init', '--quiet', '--bare', '--template=', '--', folder],
          ),
          // Not tied to one push's signal: the folder is shared by every later push.
          { env, signal: new AbortController().signal, timeoutMs: LOCAL_TIME_LIMIT_MS },
        );
      }
      return folder;
    })();
    pushFolders.set(folder, made);
    made.catch(() => {
      if (pushFolders.get(folder) === made) pushFolders.delete(folder);
    });
  }
  return made;
}

// What Git's porcelain lines say about a refused update. Git's own text goes nowhere else.
function refusal(output: string): TaskWorkErrorCode | null {
  for (const line of output.split('\n')) {
    if (!line.startsWith('!')) continue;
    if (line.includes('[remote rejected]')) return 'push_rejected';
    if (/\[rejected\] \((?:stale info|non-fast-forward|fetch first)\)/.test(line))
      return 'remote_changed';
  }
  return null;
}

function gitFailureCode(error: unknown): TaskWorkErrorCode {
  if (error instanceof GitFailure) {
    if (error.reason === 'aborted') return 'push_interrupted';
    if (error.reason === 'timeout') return 'push_timeout';
    if (error.reason === 'exit') return refusal(error.output) ?? 'git_failed';
  }
  return 'git_failed';
}

// The commit the checkout holds for the base branch, read as files: its branch of that name or,
// only in a checkout that has no such branch (its first branch got another name), the branch its
// HEAD names.
async function localBaseTip(commonDir: string, baseBranch: string): Promise<string | null> {
  const tip = (branch: string) =>
    readTaskTip({
      path: commonDir,
      branch,
      gitDir: commonDir,
      commonDir,
      objectDir: join(commonDir, 'objects'),
    }).catch(() => null);
  const refName = `refs/heads/${baseBranch}`;
  const loose = await lstat(join(commonDir, ...refName.split('/'))).then(
    () => true,
    () => false,
  );
  const packed = await readFile(join(commonDir, 'packed-refs'), 'utf8').catch(() => '');
  // A branch that exists is the answer, also when it cannot be read.
  if (loose || packed.split('\n').some((line) => line.trimEnd().endsWith(` ${refName}`))) {
    return tip(baseBranch);
  }
  const head = await readFile(join(commonDir, 'HEAD'), 'utf8').catch(() => '');
  const current = /^ref: refs\/heads\/(\S+)\n?$/.exec(head.slice(0, 300))?.[1];
  return current !== undefined && isBaseBranchName(current) ? tip(current) : null;
}

/**
 * Pushes `expectedHead` to `refs/heads/<branch>` of the repository the credential grant names.
 * The first failing check gives the outcome's code. One push at a time per project checkout.
 */
export async function pushTaskBranch(
  command: RepositoryPush,
  context: PushContext,
): Promise<PushOutcome> {
  const { relativePath, branch, expectedHead, lastPushedHead, baseBranch } = command.payload;
  if (!TASK_BRANCH_PATTERN.test(branch)) return failed('invalid_branch');
  // The command was parsed against its schema; this keeps an unchecked lease out of the argv.
  if (lastPushedHead !== null && !CommitIdSchema.safeParse(lastPushedHead).success)
    return failed('git_failed');
  if (context.signal.aborted) return failed('push_interrupted');

  let target: string;
  try {
    target = await resolveTarget(context.root, relativePath);
  } catch {
    return failed('unknown_worktree');
  }
  return oneAtATime(target, async () => {
    try {
      return await checkAndPush(target);
    } catch (error) {
      return failed(gitFailureCode(error));
    }
  });

  async function checkAndPush(target: string): Promise<PushOutcome> {
    if (context.signal.aborted) return failed('push_interrupted');
    // File reads only: the project's Git folder, the task folder and its links back to it.
    const commonDir = join(target, '.git');
    const folder = resolve(
      context.root,
      '.atlas-worktrees',
      encodeURIComponent(relativePath),
      branch.slice(BRANCH_PREFIX.length),
    );
    if (!(await isRealDirectory(commonDir)) || !(await isRealDirectory(folder)))
      return failed('unknown_worktree');
    try {
      await requireLinkedWorktree(folder, commonDir);
    } catch {
      return failed('unknown_worktree');
    }

    // The branch file, read as data from the project's Git folder.
    const tip = await readTaskTip({
      path: folder,
      branch,
      gitDir: commonDir,
      commonDir,
      objectDir: join(commonDir, 'objects'),
    }).catch(() => null);
    if (tip !== expectedHead) return failed('head_moved');

    const git = context.git ?? 'git';
    const env = {
      ...cloneEnvironment(context.root),
      // No system configuration: it could weaken TLS, add headers or add credential helpers.
      GIT_CONFIG_NOSYSTEM: '1',
      // Only the project's own store: the agent's object folder is left out, so the commit counts
      // only once the Worker has copied it.
      GIT_ALTERNATE_OBJECT_DIRECTORIES: alternatesEntry(join(commonDir, 'objects')),
    };
    const pushGitDir = await pushFolder(context.stateDir, git, env);
    const type = await runGit(
      git,
      withConfig(localConfig, ['--git-dir', pushGitDir, 'cat-file', '-t', expectedHead]),
      { cwd: pushGitDir, env, signal: context.signal, timeoutMs: LOCAL_TIME_LIMIT_MS },
    ).catch((error: unknown) => {
      if (error instanceof GitFailure && error.reason === 'exit') return '';
      throw error;
    });
    // A branch must name a commit itself, not a tag that leads to one.
    if (type.trim() !== 'commit') return failed('head_moved');

    let credential: GrantedCredential;
    try {
      credential = await requestCredential(context, command.commandId);
    } catch (error) {
      if (error instanceof CredentialRefused) return failed('credential_refused');
      return failed(context.signal.aborted ? 'push_interrupted' : 'credential_unavailable');
    }
    const token = credential.token;
    if (!/^[\x21-\x7e]+$/.test(token)) return failed('invalid_credential');
    // The address comes from the grant only.
    const address = repositoryAddress(context.gitHostUrl, credential.repository);
    if (!address) return failed('invalid_repository');

    // The processes that hold the token.
    const network = {
      cwd: pushGitDir,
      env: { ...env, [TOKEN_VARIABLE]: token },
      signal: context.signal,
      timeoutMs: PUSH_TIME_LIMIT_MS,
      secrets: [token, Buffer.from(`x-access-token:${token}`).toString('base64')],
    };
    const pushConfig = [
      ...networkConfig(address, pushGitDir),
      'push.recurseSubmodules=no',
      'push.followTags=false',
      'push.gpgSign=false',
    ];
    const push = (refs: string[], timeoutMs = PUSH_TIME_LIMIT_MS) =>
      runGit(
        git,
        withConfig(pushConfig, [
          '--git-dir',
          pushGitDir,
          'push',
          '--porcelain',
          '--no-verify',
          '--no-tags',
          '--no-follow-tags',
          '--no-recurse-submodules',
          '--no-signed',
          ...refs,
        ]),
        { ...network, timeoutMs },
      );

    const started = Date.now();
    const created =
      baseBranch !== undefined &&
      isBaseBranchName(baseBranch) &&
      (await createMissingBase(baseBranch, address));
    const lease =
      lastPushedHead === null ? [] : [`--force-with-lease=refs/heads/${branch}:${lastPushedHead}`];
    await push(
      [...lease, '--', address.href, `${expectedHead}:refs/heads/${branch}`],
      Math.max(1_000, PUSH_TIME_LIMIT_MS - (Date.now() - started)),
    );
    return {
      status: 'succeeded',
      head: expectedHead,
      ...(created ? { createdBaseBranch: baseBranch } : {}),
    };

    // Creates the base branch on a host that has no branch of its own: an empty repository, or one
    // that so far only got task branches from Atlas. A repository with other branches is left
    // alone, also when the named one is missing there. A refusal by Git is left alone too: the
    // host then has the branch after all, or the task push fails for the same reason. The answer
    // is whether this push created the branch.
    async function createMissingBase(base: string, host: URL): Promise<boolean> {
      const tip = await localBaseTip(commonDir, base);
      if (tip === null) return false;
      const refused = (error: unknown) => {
        if (error instanceof GitFailure && error.reason === 'exit') return null;
        throw error;
      };
      const local = { cwd: pushGitDir, env, signal: context.signal, timeoutMs: BASE_TIME_LIMIT_MS };
      // A commit itself, and only one the task branch already contains.
      const kind = await runGit(
        git,
        withConfig(localConfig, ['--git-dir', pushGitDir, 'cat-file', '-t', tip]),
        local,
      ).catch(refused);
      if (kind?.trim() !== 'commit') return false;
      const contained = await runGit(
        git,
        withConfig(localConfig, [
          '--git-dir',
          pushGitDir,
          'merge-base',
          '--is-ancestor',
          tip,
          expectedHead,
        ]),
        local,
      ).catch(refused);
      if (contained === null) return false;
      const listed = await runGit(
        git,
        withConfig(networkConfig(host, pushGitDir), [
          '--git-dir',
          pushGitDir,
          'ls-remote',
          '--heads',
          '--',
          host.href,
        ]),
        { ...network, timeoutMs: BASE_TIME_LIMIT_MS },
      ).catch(refused);
      // A listing this long may have been cut by the output limit, so it proves nothing.
      if (listed === null || listed.length >= LISTING_LIMIT) return false;
      // Any branch outside `atlas/` is the host's own: the base branch itself, or a repository
      // that is not empty. A line that is cut short counts as one too.
      const lines = listed.split('\n').filter((line) => line !== '');
      if (lines.some((line) => !/^[0-9a-f]{40,64}\trefs\/heads\/atlas\/\S+$/.test(line)))
        return false;
      // The empty lease lets the push through only while the host still has no such branch.
      const pushed = await push(
        [`--force-with-lease=refs/heads/${base}:`, '--', host.href, `${tip}:refs/heads/${base}`],
        BASE_TIME_LIMIT_MS,
      ).catch(refused);
      // Git's own line for a new ref; an "up to date" answer means someone else made the branch.
      return (
        pushed !== null &&
        pushed
          .split('\n')
          .some((line) => line.startsWith('*\t') && line.includes(`:refs/heads/${base}\t`))
      );
    }
  }
}
