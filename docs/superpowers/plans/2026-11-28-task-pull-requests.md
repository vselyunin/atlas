# Task Pull Requests Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When an agent ends a turn with new commits, Atlas pushes the task branch, opens a pull request, locks the card in Working, and moves it to Done when the pull request is merged.

**Architecture:** The Worker reports each task branch's commit (`session.work`) and pushes it on a new `repository.push` message with a short-lived write token asked for over the existing credential messages. The API keeps one `task_work` row per task, starts and retries pushes, opens or adopts the pull request with its own token, polls open pull requests on an injected timer, and enforces the move lock. The Board shows the new statuses, the link and the lock; the API stays the authority.

**Tech Stack:** TypeScript, Zod strict schemas (`packages/contracts`), Fastify + ws + SQLite/drizzle with hand-written SQL migrations (`apps/api`), ws client + real Git + node-pty (`apps/worker`), React + TanStack Query + dnd-kit (`apps/board`), Vitest.

**Spec:** [docs/superpowers/specs/2026-11-28-task-pull-requests-design.md](../specs/2026-11-28-task-pull-requests-design.md)

---

## Global constraints

- Branch `feat/task-pull-requests`. Never switch branches, stash, amend, rebase or push.
- Every command runs in WSL:
  `wsl -e bash -lc "cd /mnt/c/Users/vladi/Documents/Projects/atlas && <cmd>"`.
  The tasks below give `<cmd>` only.
- Lint and format checks are read-only: `pnpm exec eslint <changed dirs or files>` (the full
  `pnpm lint` is slow; run it once in Task 10) and `pnpm format:check`. Format only files you
  changed: `pnpm exec prettier --write <files>`. Never format an existing test file.
- Commit once per task with `git commit -F <message file>`; the message's last line is
  `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`. Subjects are
  `type(scope): summary` with scope `board`, `api`, `worker`, `contracts` or `repo`. Check them
  with `pnpm check:commits -- origin/main`. A wrong subject already committed is reported, not
  reworded.
- Existing tests, test helpers, fixtures and test configuration are off-limits, formatting
  included, except the one edit listed in the next section once the user has approved it. An
  existing test that fails is reported with its output; it is not edited, skipped or weakened.
- Tests never talk to github.com. `.atlas/github-app.json` is never read, printed or copied.
- Docker tests run as `pnpm exec vitest run tests/docker --exclude ".claude/**"`. Never delete or
  mount the Docker volume `atlas-agent-home`.
- A token (clone or push, or the API's own pull request token) never reaches the database, the
  journal, a Git config, a command line, a log or a task agent.
- The task prompt, the agent's output and the agent's last message never reach the database, a
  log, `session.work`, the push messages or the session list.
- New Worker code starts no Git process whose working directory, `-C`, `--work-tree` or
  `--git-dir` lies inside a task worktree.

## Existing tests that must change (needs the user's permission)

Checked by reading the files. One edit is needed; ask before Task 3 and do not start Task 3
without the answer.

| File                                         | Lines  | Exact change                                                                                                                    | Why                                                                                                                     |
| -------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `apps/worker/tests/clone-connection.test.ts` | 98-103 | Add `'repository.push',` as a fifth element after `'agent.session.status',` in the expected `capabilities` array. Nothing else. | The Worker registers a fifth capability. `toMatchObject` compares arrays by length, so the four-item expectation fails. |

Checked and **not** changed:

- `packages/contracts/tests/clone-protocol.test.ts:107-121`, `session-status.test.ts:34-55`,
  `sessions.test.ts:59-68`, `protocol.test.ts:104`: they accept shorter lists and reject
  malformed ones; none rejects the five-item list.
- `packages/contracts/tests/session-status.test.ts:128-142` and
  `apps/api/tests/session-status.test.ts` (whole-object `toEqual` on summaries): the new summary
  fields are optional and omitted when absent, so these objects stay equal.
- `apps/api/tests/support/fake-worker.ts` (`ALL_CAPABILITIES`, four items): left alone. Tests
  that use it get a Worker without the push capability, so no lock applies to their moves into
  Done (`resources.test.ts:113-142`, `session-move.test.ts`, `sessions.test.ts`). New API tests
  pass a five-item list through the existing `capabilities` option.
- `apps/api/tests/support/github-stand-in.ts`: left alone. Pull request routes live in a new
  wrapper, `apps/api/tests/support/github-pulls.ts` (Task 4).
- `apps/worker/tests/support/git-server.ts`: already accepts pushes (`REMOTE_USER` is set at
  line 91, which enables `receive-pack` in `git http-backend`). New helpers go in
  `apps/worker/tests/support/push-remote.ts` (Task 3).
- `tests/integration/support/github-git-server.ts:41,76` allows only fetch paths. Left alone; the
  end-to-end test uses a new host, `tests/integration/support/github-push-host.ts` (Task 9).
- `tests/integration/github-clone.test.ts:195-204` (last mint is Contents read): its session
  commits nothing, so `ahead` is 0, no push starts and no other token is minted.
- `apps/board/tests/session-status.test.tsx`, `interaction.test.tsx`,
  `task-session-controls.test.tsx`: the new Board props are optional and default to "no lock".
- `tests/e2e/atlas.spec.ts:32` selects Done in an unlinked project: no lock.

## Decisions made in this plan

Where the spec says "left to the builder".

1. **Messages.** The push is its own pair of messages, not a `command.dispatch` kind:
   API to Worker `repository.push`, Worker to API `repository.push.result`. No acceptance, no
   acknowledgement, never journalled, never replayed.
2. **Reasons** added to `SessionReasonSchema`: `pushing`, `push_failed`, `pull_request_failed`,
   `pull_request_open`, `pull_request_merged`, `pull_request_closed`,
   `pull_request_unreachable`, `nothing_committed`.
3. **Error codes** (a closed list, `TaskWorkErrorCodeSchema`; the summary's `message` carries
   the code and the Board turns it into a sentence). From the Worker: `invalid_branch`,
   `unknown_worktree`, `head_moved`, `credential_refused`, `credential_unavailable`,
   `invalid_credential`, `invalid_repository`, `remote_changed` (lease or fast-forward refused),
   `push_rejected` (GitHub refused the update), `push_timeout`, `push_interrupted`,
   `git_failed`. From the API: `push_lost` (deadline passed), `github_unavailable`,
   `repository_not_accessible`, `no_base_branch`, `pull_request_rejected`.
4. **Table** `task_work` (drizzle export `taskWork`), camelCase columns like `github_links`:
   `taskId` (primary key, references `tasks(id)`), `repositoryId`, `reportedHead`,
   `reportedAhead`, `pushedHead`, `lostHead`, `pendingCommandId`, `pendingWorkerId`,
   `pendingHead`, `pendingDeadline`, `failures`, `nextAttemptAt`, `errorCode`, `errorAt`,
   `prNumber`, `prUrl`, `prState`, `prHead` (the pushed commit the pull request step last
   succeeded for), `unreachableRounds`, `updatedAt`.
5. **Timer**: `apps/api/src/pulls/service.ts`, class `TaskPullRequests`, with an injected
   `PullTimers { every(callback, ms) }`; one tick every 60 s does retries, lost pushes and the
   merge poll. Started in `buildApp`, stopped in an `onClose` hook.
6. **Times**: Worker push Git limit 5 min; broker hold for a push token 6 min; pending push
   deadline 7 min; back-off after consecutive failures 1, 2, 5, 15, 30 min (then 30);
   `session.work` at most one per task per 5 s, with one trailing report; 5 unreachable rounds
   in a row make a pull request `unreachable`.
7. **`ahead`**: commits of `head` not reachable from `refs/remotes/origin/HEAD` (set by a
   clone). When that ref is missing: not reachable from the project checkout's `HEAD`. When
   neither resolves: every commit of `head`.
8. **Description cut**: body is the description cut to 60 000 characters, then
   `(Atlas cut this description.)` when cut, then a blank line and
   `Opened by Atlas for task <task id>.` An empty description gives only the Atlas line. The
   title is cut to 256 characters.
9. **Turn end**: the Worker reports work after any status line other than `working`
   (the `Stop` hook yields `idle` or `needs_input`, `StopFailure` yields `error`), at session
   exit, and for every task folder on connect. An agent without hooks reports at exit and on
   connect only.
10. **Lost reply**: a pending push past its deadline stores its commit in `lostHead`. A retry
    that then fails with `remote_changed` is tried once more with the lease on `lostHead`
    (Atlas pushed that commit itself), then `lostHead` is cleared.
11. **First push** (no pushed commit known): a plain push without a lease, so only a
    fast-forward or a new branch succeeds.
12. **Reordering inside one column is not a move** for the lock; only a change of column is.
13. **Board data**: each session summary gains optional `pullRequest` and `locked`; the session
    list gains optional `doneByMerge`. The Board reads the lock from the API instead of
    computing it. The Board `session` socket message is unchanged apart from the new reasons;
    the panel takes the link from the list.
14. **Showing a merge without a reload**: when the sessions poll shows a pull request `merged`
    for a task the Board still shows outside Done, the Board refetches tasks. No new interval.
15. **Relink**: a row whose `repositoryId` differs from the project's link is reset before use.
16. **Merge poll token**: one token per repository per round, Pull requests read, revoked after.

## Spec problems found

1. **"The Worker's existing code deliberately runs no Git command inside a task worktree"** is
   not true: `apps/worker/src/sessions/worktree.ts:114` and `:123` run `git rev-parse` with the
   task folder as working directory (after `requireLinkedWorktree`). Resolution: new code runs
   none (pinned by tests); the two existing calls are left and named in `protocol.md`.
2. **`origin/<default branch>` is not known to the Worker** and is absent in a project that was
   initialised and linked later (`apps/api/src/github/links.ts:61` links any ready local
   project). Resolution: decision 7.
3. **"Any rewriting of the address switched off by explicit options"**: Git has no option that
   cancels `url.*.insteadOf` or `pushInsteadOf` from a repository's config. Resolution: the push
   process uses a private, empty Git folder in the Worker state directory and borrows the
   checkout's objects through `GIT_ALTERNATE_OBJECT_DIRECTORIES`, so the checkout's config and
   hooks are never read. It pushes the checkout's commit, but its working directory is not the
   checkout.
4. **A command result cannot carry the pushed commit**: `CommandOutcomeSchema`
   (`packages/contracts/src/protocol.ts:150-156`) requires `localPath` and is journalled and
   acknowledged. Resolution: decision 1.
5. **`GitHubClient.mintToken` accepts only `contents`** (`apps/api/src/github/client.ts:355`).
   Resolution: Task 4 widens it to `pull_requests`.
6. **Old worktrees with a short key** (`worktree.ts:131-138`) have branch `atlas/task-<8 chars>`,
   which is not the branch of the task ID. Resolution: they are neither reported nor pushed.
7. **No route deletes a task** (`apps/api/src/tasks/routes.ts`), so that lock rule has nothing to
   apply to. Nothing is built for it.
8. **A `Stop` followed within 500 ms by a new prompt can be missed** by the status watcher,
   which reports the last line of each read (`apps/worker/src/sessions/status.ts:176`). The next
   turn end or the exit reports the work. Stated in `protocol.md`.

## Review focus

Each item is pinned by a named test in the task that owns it.

1. **No Git process in a task worktree.** Task 2 `starts no Git process in a hostile task
worktree`; Task 3 `pushes without starting Git in a hostile task worktree`.
2. **The token is in no command line, config, journal, log or database.** Task 3 `keeps the
token out of argv, Git config and the journal`; Task 5 `keeps the token out of the database
and the log`.
3. **Only `refs/heads/atlas/task-<key>` goes to the address from the grant, under the lease.**
   Task 3 `pushes only the task branch to the address from the grant`, `ignores a redirect and
hooks in the checkout config`, `pushes an amended branch with the lease`, `refuses and leaves
alone a branch someone else moved`.
4. **The broker grants a push token only for a pending push, with write rights; a clone keeps
   read.** Task 5 `refuses a push credential without its pending row`, `grants Contents write
for a push and Contents read for a clone`.
5. **No prompt, agent output or last message leaves the Worker through the new paths.** Task 1
   `rejects text fields in session.work and the push result`; Task 2 `reports no text from the
agent`; Task 7 `stores and lists no prompt or output`.

---

### Task 1: Contracts

**Files:**

- Modify: `packages/contracts/src/workers.ts`, `protocol.ts`, `sessions.ts`, `fixtures.ts`,
  `index.ts`
- Modify: `apps/board/src/features/sessions/status.tsx` (the `statusSentence` switch is
  exhaustive, so the new reasons need their cases in the same commit or the Board stops
  typechecking)
- Create: `packages/contracts/tests/task-pull-requests.test.ts`,
  `apps/board/tests/pull-request-sentences.test.tsx`

**Produces:**

```ts
// workers.ts
export const REPOSITORY_PUSH_CAPABILITY = 'repository.push';
// WorkerRegisterSchema: a fifth tuple, the four existing capabilities followed by this one.

// protocol.ts
export const CommitIdSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const TASK_BRANCH_PATTERN = /^atlas\/task-[a-zA-Z0-9-]+$/;
export function taskBranchName(taskId: string): string; // 'atlas/task-' + id without [^a-zA-Z0-9-], or 'task'
export const TaskWorkErrorCodeSchema = z.enum([/* decision 3 */]);
export const SessionWorkSchema; // envelope + type 'session.work',
//   payload strictObject { sessionId: IdSchema, head: CommitIdSchema.nullable(), ahead: int 0..1_000_000 }
export const RepositoryPushSchema; // envelope + commandId + type 'repository.push',
//   payload strictObject { projectId, relativePath, branch (TASK_BRANCH_PATTERN),
//                          expectedHead: CommitIdSchema, lastPushedHead: CommitIdSchema.nullable() }
export const RepositoryPushResultSchema; // envelope + commandId + type 'repository.push.result',
//   payload discriminated on status: { status: 'succeeded', head } | { status: 'failed', code }
// ApiToWorkerMessageSchema gains RepositoryPushSchema; WorkerToApiMessageSchema gains the other two.

// sessions.ts
export const PullRequestStateSchema = z.enum(['open', 'merged', 'closed', 'unreachable']);
export const PullRequestSummarySchema = z.strictObject({
  number: z.int().positive(),
  url: z.url(),
  state: PullRequestStateSchema,
});
// SessionReasonSchema: the eight reasons of decision 2.
// SessionSummarySchema: optional `pullRequest`, optional `locked: z.literal(true)`.
// SessionListResponseSchema: optional `doneByMerge: z.literal(true)`.
// fixtures.ts: makeSessionWorkFixture, makeRepositoryPushFixture, makeRepositoryPushResultFixture.
```

Board sentences (`statusSentence`), also used by Task 8:

| Reason                     | Sentence                                                              |
| -------------------------- | --------------------------------------------------------------------- |
| `pushing`                  | `Pushing the work to GitHub`                                          |
| `push_failed`              | `Push failed: <code sentence>`                                        |
| `pull_request_failed`      | `Pull request failed: <code sentence>`                                |
| `pull_request_open`        | `Pull request open`                                                   |
| `pull_request_merged`      | `Pull request merged; the card is in Done`                            |
| `pull_request_closed`      | `Pull request closed without a merge; the card can leave Working`     |
| `pull_request_unreachable` | `GitHub no longer shows the pull request; the card can leave Working` |
| `nothing_committed`        | `Waiting for you; nothing committed yet`                              |

`<code sentence>` comes from a `Record<TaskWorkErrorCode, string>` in `status.tsx`
(for example `remote_changed`: `someone else pushed to the task branch on GitHub`,
`push_rejected`: `GitHub refused the push`, `no_base_branch`: `the repository has no base
branch yet`); an unknown or missing code gives `unknown error`.

- [ ] **Step 1: Write the tests.** `task-pull-requests.test.ts`:
  - `accepts the five-capability list` (`success` true) and `rejects push without session
status` (the four-item list `[init, session, clone, push]` gives `success` false).
  - `parses session.work from the Worker only`: the fixture parses with
    `WorkerToApiMessageSchema` and fails `ApiToWorkerMessageSchema`; `head: null` parses;
    `head: 'main'`, `ahead: -1` and `ahead: 1.5` fail.
  - `parses repository.push from the API only`: fixture round-trips with `toEqual`; a payload
    with `token: 'ghs_x'` fails; `branch: 'main'` and `branch: 'atlas/task-a/../b'` fail;
    `lastPushedHead: null` parses.
  - `rejects text fields in session.work and the push result`: adding `message`, `files`,
    `diff` or `output` to either payload gives `success` false; a failed result with
    `code: 'free text'` fails.
  - `builds the task branch name`:
    `taskBranchName('3f2b6c1e-0000-4000-8000-000000000001')` is
    `'atlas/task-3f2b6c1e-0000-4000-8000-000000000001'`; `taskBranchName('a/b c')` is
    `'atlas/task-abc'`; both match `TASK_BRANCH_PATTERN`.
  - `keeps the summary without a pull request valid and accepts one`: the five-key summary
    parses; with `pullRequest: { number: 7, url: 'https://github.com/a/b/pull/7', state: 'open' }`
    and `locked: true` it parses; `state: 'draft'` and `locked: false` fail; the list parses
    with and without `doneByMerge: true`.
  - `accepts each new reason` (`it.each` over the eight).
    `pull-request-sentences.test.tsx`: `it.each` over the table above with `toBe`, plus
    `push_failed` with `message: 'remote_changed'` and with `message: null`.
- [ ] **Step 2: Run them, expect failures.**
      `pnpm --filter @atlas/contracts exec vitest run tests/task-pull-requests.test.ts`
- [ ] **Step 3: Implement.** Keep every schema strict. Export everything from `index.ts`.
- [ ] **Step 4: Run.** `pnpm --filter @atlas/contracts test`,
      `pnpm --filter @atlas/board exec vitest run tests/pull-request-sentences.test.tsx tests/session-status.test.tsx`,
      `pnpm typecheck`, `pnpm exec eslint packages/contracts apps/board/src/features/sessions`,
      `pnpm format:check`.
- [ ] **Step 5: Commit.** `feat(contracts): add push, work report and pull request contracts`

### Task 2: Worker reports the work (`session.work`)

**Files:**

- Create: `apps/worker/src/sessions/work.ts`, `apps/worker/tests/work-report.test.ts`,
  `apps/worker/tests/support/git-shim.ts`
- Modify: `apps/worker/src/sessions/objects.ts` (add `sync()` to the handle),
  `apps/worker/src/sessions/manager.ts`, `apps/worker/src/connection.ts`

**Consumes:** `SessionWorkSchema`, `taskBranchName`, `readTaskTip`, `childEnvironment`.

**Produces:**

```ts
// work.ts
export interface TaskWork {
  sessionId: string;
  head: string | null;
  ahead: number;
}
// File reads only: lists `<root>/.atlas-worktrees/<encoded relative path>/<key>` folders that
// are real directories and whose key is a UUID (so the key is the task ID).
export function listTaskFolders(
  root: string,
): Promise<Array<{ relativePath: string; key: string }>>;
// `commonDir` is `<project checkout>/.git`, required to be a real directory. Reads the branch
// file with readTaskTip, then counts with `git --git-dir <commonDir> rev-list --count`
// (decision 7). Every Git process has `--git-dir <commonDir>` and no working directory option.
export function readTaskWork(
  root: string,
  relativePath: string,
  key: string,
  options?: { git?: string },
): Promise<{ head: string | null; ahead: number }>;
export class WorkReporter {
  constructor(send: (work: TaskWork) => void, options?: { minIntervalMs?: number; git?: string });
  // At most one message per task per interval; a suppressed call sends once when it ends.
  report(root: string, relativePath: string, sessionId: string): void;
  reportKnown(root: string): Promise<void>; // every folder of listTaskFolders
  stop(): void;
}
export const WORK_REPORT_INTERVAL_MS = 5_000;

// objects.ts: startObjectSync(...) returns { finish(), sync(): Promise<void> } where sync()
// copies now and resolves when that copy is done (never rejects).
// manager.ts: options gain `onWork?: (work: TaskWork) => void` and `workIntervalMs?: number`.
```

**Behaviour:**

- `SessionEvent` and `emit` are unchanged; the report goes through `onWork` only, so existing
  Worker tests that compare event lists are untouched.
- In `launch`, the `watchStatus` callback calls `this.report(...)` as today and, for any activity
  other than `working`, `session.sync().then(() => reporter.report(...))`. The resumed `idle`
  report at start does the same.
- In `terminal.onExit`, after `objects.finish()` and before `session.exit` is emitted.
- `connection.ts` passes `onWork: (work) => send({ ...envelope(), type: 'session.work', payload: work })`
  and, after `session.sync` on `worker.registered`, calls `sessions.reportKnownWork()`.
- `head` is null and `ahead` 0 when the branch file cannot be read or the commit is not yet in
  the project's object store.

- [ ] **Step 1: Write the tests** (`work-report.test.ts`, real Git in a temp workspace; the
      worktree is made with `ensureWorktree`, commits are made in it by the test with the agent's
      object environment and copied with `importTaskObjects`). `git-shim.ts` writes a `git` script
      into a temp folder that appends `$PWD` and each argument to a log and then runs the real
      `git`; the test puts that folder first on `PATH` with `vi.stubEnv` only after the worktree
      exists.
  - `reports the branch commit and how far it is ahead`: after two commits,
    `readTaskWork` equals `{ head: <tip>, ahead: 2 }` against `refs/remotes/origin/HEAD`.
  - `counts from the checkout HEAD when there is no origin`: an initialised repository gives
    `{ head: <tip>, ahead: 1 }` after one commit and `ahead: 0` before any.
  - `reports null when the branch file is not a commit`: branch file content `garbage` gives
    `{ head: null, ahead: 0 }`.
  - `starts no Git process in a hostile task worktree`: the task folder holds a nested
    repository whose config sets `core.fsmonitor` and `core.sshCommand` to a script that writes
    a marker file, and the folder's `.git` file is rewritten to point at it. After
    `readTaskWork` and `reportKnown`: the marker file does not exist; no logged working
    directory starts with the task folder; no logged argument starts with the task folder.
  - `reports no text from the agent`: the sent message parses with `SessionWorkSchema` and
    `Object.keys(payload)` equals `['sessionId', 'head', 'ahead']`.
  - `sends at most one report per task per interval`: with `minIntervalMs: 200`, ten calls in a
    row send exactly 2 messages (the first and one trailing) once 250 ms have passed.
  - `lists only task folders named by a task id`: a folder `abcd1234` (old short key) and a
    symlink are skipped.
  - In `apps/worker/tests/work-report.test.ts` also, through the session harness options of a
    new manager built in this file: `reports work at a turn end and at exit` (the status file
    gets `idle -`; `onWork` is called with the tip; after the agent exits it is called again).
- [ ] **Step 2: Run, expect failures.**
      `pnpm --filter @atlas/worker exec vitest run tests/work-report.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** `pnpm --filter @atlas/worker test`, `pnpm typecheck`,
      `pnpm exec eslint apps/worker/src apps/worker/tests/work-report.test.ts apps/worker/tests/support/git-shim.ts`,
      `pnpm format:check`. An existing Worker test that fails is reported, not edited.
- [ ] **Step 5: Commit.** `feat(worker): report the commit of each task branch`

### Task 3: Worker pushes a task branch

**Approved test edit in this task (only after the user said yes):**
`apps/worker/tests/clone-connection.test.ts:98-103`, add `'repository.push',` as the fifth
array element. No other existing test file is touched.

**Files:**

- Create: `apps/worker/src/repositories/push.ts`, `apps/worker/tests/push.test.ts`,
  `apps/worker/tests/push-connection.test.ts`, `apps/worker/tests/support/push-remote.ts`
- Modify: `apps/worker/src/repositories/clone.ts` (export `cloneEnvironment`, `networkConfig`,
  `withConfig`, `runGit`, `requestCredential`, `TOKEN_VARIABLE`, `GitFailure`; no behaviour
  change), `apps/worker/src/sessions/worktree.ts` (export `requireLinkedWorktree`),
  `apps/worker/src/connection.ts`

**Consumes:** `RepositoryPushSchema`, `RepositoryPushResultSchema`, `TASK_BRANCH_PATTERN`,
`repositoryAddress`, `readTaskTip`, `alternatesEntry`, `CredentialRequester`.

**Produces:**

```ts
// push.ts
export const PUSH_TIME_LIMIT_MS = 5 * 60_000;
export interface PushContext {
  root: string;
  stateDir: string;
  gitHostUrl: string;
  requestCredential: CredentialRequester;
  signal: AbortSignal;
  git?: string;
  credentialTimeoutMs?: number;
}
export type PushOutcome =
  { status: 'succeeded'; head: string } | { status: 'failed'; code: TaskWorkErrorCode };
// One push at a time per project checkout (a promise chain per resolved target).
export function pushTaskBranch(command: RepositoryPush, context: PushContext): Promise<PushOutcome>;
```

**Behaviour, in order; the first failing check gives its code:**

1. `branch` matches `TASK_BRANCH_PATTERN` (`invalid_branch`).
2. The task folder `<root>/.atlas-worktrees/<encodeURIComponent(relativePath)>/<key>` is a real
   directory and `requireLinkedWorktree(folder, <target>/.git)` passes; both are file reads
   (`unknown_worktree`).
3. `readTaskTip({ commonDir, branch })` equals `expectedHead`, and
   `git --git-dir <commonDir> cat-file -e <head>^{commit}` succeeds without the agent's object
   folder (`head_moved`).
4. A credential is asked for with `requestCredential(context, commandId)`: a refusal gives
   `credential_refused`, no reply `credential_unavailable`, an unusable token
   `invalid_credential`; `repositoryAddress(gitHostUrl, credential.repository)` null gives
   `invalid_repository`. The address comes from the grant only.
5. The private Git folder `<stateDir>/push-git` is made once with `git init --bare` (mode 0700).
6. One network process, with `cloneEnvironment(root)` plus `GIT_CONFIG_NOSYSTEM=1`, the token in
   `ATLAS_GIT_TOKEN`, and `GIT_ALTERNATE_OBJECT_DIRECTORIES=alternatesEntry(<commonDir>/objects)`;
   working directory `<stateDir>/push-git`; arguments
   `withConfig([...networkConfig(address, pushGitDir), 'push.recurseSubmodules=no',
'push.followTags=false', 'push.gpgSign=false'], ['--git-dir', pushGitDir, 'push',
'--porcelain', '--no-verify', '--no-tags', '--no-follow-tags', '--no-recurse-submodules',
'--no-signed', ...lease, '--', address.href, `${expectedHead}:refs/heads/${branch}`])`
   where `lease` is `['--force-with-lease=refs/heads/<branch>:<lastPushedHead>']` when
   `lastPushedHead` is not null and empty otherwise.
7. The porcelain output decides: a `!` line with `stale info`, `non-fast-forward` or
   `fetch first` gives `remote_changed`; `remote rejected` gives `push_rejected`; a time-out
   `push_timeout`; an abort `push_interrupted`; any other failure `git_failed`. Git's error
   text is not sent anywhere.

`connection.ts`: registers `REPOSITORY_PUSH_CAPABILITY` as the fifth capability; on
`repository.push` (registered only) runs `pushTaskBranch` outside the journal queue and sends
`repository.push.result` with the command ID if still registered; a push whose connection
closed gets no result. `stop()` aborts running pushes through the existing `running` signal.

- [ ] **Step 1: Write the tests.** `push-remote.ts`: `remoteRef(server, token, fullName, ref)`
      (runs `git ls-remote` with an `Authorization` header from the environment, not the command
      line), `pushAsSomeoneElse(server, token, fullName, branch)` (a second clone commits and
      pushes), `recordingGit(dir)` (a shim that logs working directory and arguments).
      `push.test.ts` (real Git, `startGitServer`, a cloned project, a worktree with a commit):
  - `pushes only the task branch to the address from the grant`: outcome
    `{ status: 'succeeded', head }`; `remoteRef(..., 'refs/heads/atlas/task-<key>')` is `head`;
    the remote's ref list is exactly `main`, the task branch and tag `v1`; every request the
    server saw is for `/team/project`.
  - `ignores a redirect and hooks in the checkout config`: the checkout's `.git/config` has
    `url.<second server>.insteadOf` and `pushInsteadOf` for the address, `core.hooksPath` and a
    `pre-push` hook writing a marker; the push succeeds on the first server, the second
    server's `requests` equals `[]`, the marker does not exist.
  - `keeps the token out of argv, Git config and the journal`: no line of the shim's argument
    log contains the token or its Base64 form; no file under `<target>/.git`,
    `<stateDir>/push-git` or the journal folder contains it; the journal has no entry for the
    command ID.
  - `pushes without starting Git in a hostile task worktree`: same hostile folder as Task 2;
    outcome `{ status: 'failed', code: 'unknown_worktree' }`, marker absent, no logged working
    directory or argument inside the task folder, the server saw no `git-receive-pack` request.
  - `pushes an amended branch with the lease`: push, amend in the worktree, push again with
    `lastPushedHead` set; the argument log has
    `--force-with-lease=refs/heads/<branch>:<first head>` and the remote ref is the new commit.
  - `refuses and leaves alone a branch someone else moved`: after `pushAsSomeoneElse`, the
    outcome is `{ status: 'failed', code: 'remote_changed' }` and the remote ref is still the
    other commit; the same with `lastPushedHead: null`.
  - `refuses a branch that is not a task branch` (`invalid_branch`, no credential asked),
    `refuses when the branch moved after the command was sent` (`head_moved`, no credential
    asked), `reports a refused credential` (`credential_refused`), `runs one push at a time per
checkout` (two commands for two tasks of one project: the second `git-receive-pack` request
    starts after the first push resolved).
    `push-connection.test.ts` (fake API socket as in `clone-connection.test.ts`):
    `registers the push capability` (`capabilities` has five items, the last
    `'repository.push'`) and `answers repository.push with a result and no journal entry`.
- [ ] **Step 2: Run, expect failures.**
      `pnpm --filter @atlas/worker exec vitest run tests/push.test.ts tests/push-connection.test.ts`
- [ ] **Step 3: Implement**, then make the approved edit in `clone-connection.test.ts`.
- [ ] **Step 4: Run.** `pnpm --filter @atlas/worker test`, `pnpm typecheck`,
      `pnpm exec eslint apps/worker/src apps/worker/tests/push.test.ts apps/worker/tests/push-connection.test.ts apps/worker/tests/support/push-remote.ts`,
      `pnpm format:check` (do not run prettier on `clone-connection.test.ts` beyond the one line;
      if `format:check` flags it, report it).
- [ ] **Step 5: Commit.** `feat(worker): push a task branch with a granted credential`

### Task 4: API storage and GitHub pull request calls

**Files:**

- Create: `apps/api/drizzle/0002_task_work.sql`, `apps/api/src/pulls/store.ts`,
  `apps/api/tests/support/github-pulls.ts`, `apps/api/tests/pulls-client.test.ts`,
  `apps/api/tests/pulls-store.test.ts`
- Modify: `apps/api/drizzle/meta/_journal.json` (entry `idx: 2`), `apps/api/src/db/schema.ts`,
  `apps/api/src/github/client.ts`

**Produces:**

```ts
// schema.ts: export const taskWork = sqliteTable('task_work', { ...decision 4 });

// store.ts (database only, no GitHub, no sockets)
export type TaskWorkRow = typeof taskWork.$inferSelect;
export class TaskWorkStore {
  constructor(context: ApiContext);
  get(taskId: string): TaskWorkRow | undefined;
  byPendingCommand(commandId: string): TaskWorkRow | undefined;
  upsert(taskId: string, repositoryId: number, changes: Partial<TaskWorkRow>): TaskWorkRow;
  pendingInProject(projectId: string): TaskWorkRow[]; // join on tasks
  openPullRequests(): TaskWorkRow[];
  needingWork(): TaskWorkRow[]; // no pending push and (reported != pushed with ahead > 0, or pushed != prHead)
}

// client.ts
mintToken(secrets, params: { installationId: number; repositoryId: number;
  permissions: { contents?: 'read' | 'write'; pull_requests?: 'read' | 'write' } });
export interface PullRequest { number: number; url: string; state: 'open' | 'closed'; merged: boolean }
getPullRequest(token: string, fullName: string, number: number): Promise<PullRequest | null>; // null on 404
findOpenPullRequest(token: string, fullName: string, branch: string): Promise<PullRequest | null>;
createPullRequest(token: string, fullName: string,
  input: { title: string; body: string; head: string; base: string }):
  Promise<{ created: PullRequest } | { exists: true } | { invalid: 'base' | 'other' }>;
```

`github-pulls.ts`: `startGithubWithPulls(): Promise<GithubStandIn & { pulls: PullsControl }>`.
It starts the existing stand-in and a small HTTP server in front of it; the returned `apiUrl`
is the front server's. Requests whose path under the API prefix matches
`/repos/:owner/:repo/pulls`, `/repos/:owner/:repo/pulls/:number` are answered here; everything
else is forwarded unchanged. A pull request call is accepted only with a token found in
`inner.state.installationTokens`, not expired, limited to that repository, with
`permissions.pull_requests` `write` for `POST` and `read` or `write` for `GET`; otherwise 401 or 403. `POST` with an open pull request for the same head answers 422 with GitHub's
"A pull request already exists" error; an unknown base answers 422 for `base`.
`PullsControl`: `list()`, `merge(number)`, `close(number)`, `remove(number)` (later reads give
404), `failNext(status)`, `requests` (method, path, body, never a token).

- [ ] **Step 1: Write the tests.**
      `pulls-store.test.ts`: `creates the table by migration` (a fresh database accepts an insert
      and reads it back with every column); `finds a row by its pending command`;
      `lists pending pushes of one project only`; `lists rows needing work` (four rows: equal
      heads, differing heads with `reportedAhead` 0, differing with 2, pushed without `prHead`;
      the result is the last two task IDs).
      `pulls-client.test.ts` (against `startGithubWithPulls`):
      `mints a token limited to pull requests write` (the stand-in's record has
      `permissions` equal to `{ pull_requests: 'write' }` and one repository ID);
      `opens a pull request that is not a draft` (recorded body equals
      `{ title, body, head, base, draft: false }`); `reports an existing pull request` (`{ exists: true }`)
      and `finds it` (`findOpenPullRequest` returns its number); `reads open, closed and merged`
      (`merged` true only after `pulls.merge`); `returns null for a pull request that is gone`;
      `reports a missing base branch` (`{ invalid: 'base' }`); `still mints Contents read for a
clone` (`{ contents: 'read' }`).
- [ ] **Step 2: Run, expect failures.**
      `pnpm --filter @atlas/api exec vitest run tests/pulls-store.test.ts tests/pulls-client.test.ts`
- [ ] **Step 3: Implement.** The migration is plain SQL like `0001_github.sql`. The client
      methods use the existing private `request()` with the installation token as bearer and its
      `allowNotFound` / `allowUnprocessable` switches; error messages name the operation and the
      outcome only.
- [ ] **Step 4: Run.** `pnpm --filter @atlas/api test`, `pnpm typecheck`,
      `pnpm exec eslint apps/api/src apps/api/tests/support/github-pulls.ts apps/api/tests/pulls-store.test.ts apps/api/tests/pulls-client.test.ts`,
      `pnpm format:check`.
- [ ] **Step 5: Commit.** `feat(api): store task work and call GitHub pull requests`

### Task 5: API starts, authorises and retries pushes

**Files:**

- Create: `apps/api/src/pulls/service.ts`, `apps/api/tests/push-flow.test.ts`,
  `apps/api/tests/push-credentials.test.ts`, `apps/api/tests/support/push-api.ts`
- Modify: `apps/api/src/github/credentials.ts`, `apps/api/src/workers/gateway.ts`,
  `apps/api/src/app.ts`, `apps/api/src/config.ts` (option `pullTimers?: PullTimers`)

**Consumes:** `TaskWorkStore`, `storedLink`, `WorkerRegistry` (`send`, `socketOf`, `isOnline`),
`CredentialBroker.noteDispatch/release`, `taskBranchName`.

**Produces:**

```ts
// service.ts
export type PullTimers = { every(callback: () => void, ms: number): { clear(): void } };
export const PULL_TICK_MS = 60_000;
export const PUSH_DEADLINE_MS = 7 * 60_000;
export const PUSH_BACKOFF_MS = [60_000, 120_000, 300_000, 900_000, 1_800_000];
export class TaskPullRequests {
  constructor(options: {
    context: ApiContext;
    store: TaskWorkStore;
    registry: WorkerRegistry;
    broker: CredentialBroker;
    log: FastifyBaseLogger;
    github?: { appFile: AppFile; client: GitHubClient };
    timers?: PullTimers;
  });
  // The project's link and Worker when the project is local, ready, linked and its Worker has
  // REPOSITORY_PUSH_CAPABILITY; otherwise null.
  enabledFor(
    projectId: string,
  ): { link: StoredLink; workerId: string; relativePath: string } | null;
  onWork(workerId: string, payload: SessionWork['payload']): void;
  onPushResult(workerId: string, message: RepositoryPushResult): void;
  tick(): Promise<void>;
  start(): void;
  close(): void;
}

// credentials.ts
export const PUSH_HOLD_MS = 6 * 60_000;
// CredentialBrokerOptions gains `pushes?: Pick<TaskWorkStore, 'byPendingCommand'>`.
```

**Behaviour:**

- `onWork`: ignored unless the task exists, its project is `enabledFor` and on this Worker. The
  row gets `reportedHead`, `reportedAhead` (a relinked row is reset first, decision 15). A push
  starts when `reportedHead` is not null, differs from `pushedHead`, `reportedAhead > 0`, no
  push is pending for the task, none is pending in the project, the Worker is online and
  `nextAttemptAt` is not in the future.
- Starting a push: a new command ID; the row stores `pendingCommandId`, `pendingWorkerId`,
  `pendingHead`, `pendingDeadline`; `broker.noteDispatch(commandId, socket)`; the message
  `repository.push` carries `projectId`, `relativePath`, `taskBranchName(taskId)`,
  `expectedHead`, and `lastPushedHead` (`lostHead` once after a `remote_changed` failure,
  decision 10, else `pushedHead`).
- `onPushResult`: accepted only when the row's pending command and Worker match; then
  `broker.release(commandId)`. Success: `pushedHead = head`, pending cleared, `failures = 0`,
  `errorCode = null`, `lostHead = null`. Failure: `errorCode`, `errorAt`, `failures + 1`,
  `nextAttemptAt` from `PUSH_BACKOFF_MS`. `head_moved` clears the pending push without counting
  a failure (the next report carries the new commit). Then the next waiting task of the project
  is started.
- `tick`: a pending push past `pendingDeadline` is cleared, its commit kept in `lostHead`, the
  broker released, `errorCode = 'push_lost'`; then every row of `needingWork()` whose Worker is
  online and whose `nextAttemptAt` has passed gets a push (one per project). (The pull request
  part of `tick` is Task 6.)
- Broker: when no `operations` row has the command ID, `pushes.byPendingCommand(commandId)` is
  looked up. No row: `unknown_command`. Another Worker: `wrong_connection`. Past the deadline:
  `command_finished`. Then the same checks as a clone (same socket, one grant, grant window,
  App file not exposed, link present), a token with `{ contents: 'write' }`, held for
  `PUSH_HOLD_MS`, logged with rights `contents:write`. A clone is unchanged.
- Gateway: `session.work` calls `pulls.onWork`, `repository.push.result` calls
  `pulls.onPushResult`. Neither is acknowledged. The log line for a failed push has the task
  ID, command ID and code only.
- `app.ts`: `TaskWorkStore` is built first and passed to the broker and to `TaskPullRequests`;
  `pulls.start()` after routes; `pulls.close()` in `onClose` before the broker closes.

`push-api.ts` (new support): `startPushApi(github)` builds the API as `startCloneApi` does, with
manual `pullTimers` and `now`; `connectPushWorker(app)` calls the existing `connectWorker` with
the five-item capability list; `linkedTask(...)` creates a linked, cloned, ready project (the
fake Worker answers the clone) and a task in Working.

- [ ] **Step 1: Write the tests.** `push-flow.test.ts`:
  - `starts a push only when the reported commit changed`: `session.work` with `ahead: 1`
    yields one `repository.push` whose payload equals `{ projectId, relativePath, branch:
taskBranchName(task.id), expectedHead, lastPushedHead: null }`; the same report again
    yields none; after a success result, a new commit yields one with `lastPushedHead` set.
  - `starts no push for work that is not ahead` (`ahead: 0`), `for an unlinked project`, `for a
Worker without the push capability`, and `for a task of another Worker`.
  - `never runs two pushes at once in one project`: two tasks report; one `repository.push` is
    sent; the second follows the first result.
  - `retries after a failure with a back-off`: a `git_failed` result, a tick before 60 s sends
    nothing, a tick after sends a push; after a second failure the wait is 120 s.
  - `starts a new push when the reply was lost`: no result; a tick after the deadline clears the
    pending push and a later tick sends a new command ID; the old command ID's late result is
    ignored (row unchanged).
  - `leases on the lost commit after remote_changed`: lost push of commit A, then a
    `remote_changed` failure; the next command has `lastPushedHead: A`; the one after has the
    stored `pushedHead` again.
  - `continues after an API restart`: the API is closed and built again on the same database
    file; after the Worker reconnects and a tick, the push is sent without a new report.
  - `does not send a pending push again on reconnect`: the Worker reconnects before the
    deadline; no `repository.push` arrives until the deadline has passed and a tick ran.
  - `never touches the project state`: the project stays `ready` and has no new `operations`
    row after a failed and a successful push.
  - `keeps the token out of the database and the log`: after a granted push, a dump of every
    table row and the captured log (`logStream`) contain neither the token nor its Base64 form.
    `push-credentials.test.ts`:
  - `refuses a push credential without its pending row`: a `credential.request` for a random
    command ID, for a finished push and for a push past its deadline each get
    `credential.refusal` (`unknown_command`, `unknown_command`, `command_finished`); the
    stand-in minted no token.
  - `refuses a push credential on another connection` (`wrong_connection`) and `a second
request` (`already_granted`).
  - `grants Contents write for a push and Contents read for a clone`: the stand-in's record for
    the push token has `permissions` equal to `{ contents: 'write' }` and
    `repositoryIds` equal to `[REPOSITORY.id]`; the clone token's is `{ contents: 'read' }`.
  - `revokes the push token on the result and after the hold time`: after the result the token
    is gone from `installationTokens`; without a result it is gone once the manual timer passed
    `PUSH_HOLD_MS`.
- [ ] **Step 2: Run, expect failures.**
      `pnpm --filter @atlas/api exec vitest run tests/push-flow.test.ts tests/push-credentials.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** `pnpm --filter @atlas/api test`, `pnpm typecheck`,
      `pnpm exec eslint apps/api/src apps/api/tests/push-flow.test.ts apps/api/tests/push-credentials.test.ts apps/api/tests/support/push-api.ts`,
      `pnpm format:check`. A failing `credentials.test.ts` or `clone-dispatch.test.ts` means the
      clone path changed: fix the code, do not edit the test.
- [ ] **Step 5: Commit.** `feat(api): push reported task work through the worker`

### Task 6: API opens the pull request and finds the merge

**Files:**

- Modify: `apps/api/src/pulls/service.ts`, `apps/api/src/tasks/service.ts`
- Create: `apps/api/tests/pull-request-flow.test.ts`, `apps/api/tests/merge-poll.test.ts`

**Produces:**

```ts
// tasks/service.ts: a move by Atlas, with no revision check and no lock.
export function moveTaskToDone(context: ApiContext, taskId: string): Task | null; // null when gone or already in Done
// pulls/service.ts
export const UNREACHABLE_ROUNDS = 5;
export const DESCRIPTION_LIMIT = 60_000;
export function pullRequestText(task: Pick<Task, 'id' | 'title' | 'description'>): {
  title: string;
  body: string;
};
```

**Behaviour:**

- Pull request step, after every successful push and from `tick` for rows with
  `pushedHead !== prHead`: mint a token for the repository with `{ pull_requests: 'write' }`;
  if the row has a number, `getPullRequest`; when there is none, or it is closed or merged,
  `createPullRequest` with head `taskBranchName(taskId)`, base `link.defaultBranch`,
  `pullRequestText(task)`; on `{ exists: true }`, `findOpenPullRequest` and adopt it. On
  success: `prNumber`, `prUrl`, `prState = 'open'`, `prHead = pushedHead`,
  `unreachableRounds = 0`, error cleared. On failure: the code of decision 3, back-off as for a
  push. The token is revoked in a `finally`. Nothing from the agent is sent: the text comes
  from the task row only.
- Merge poll in `tick`: rows with `prState = 'open'`, grouped by repository, one
  `{ pull_requests: 'read' }` token per repository, one `getPullRequest` each. Merged: row
  `merged`, `moveTaskToDone`, `sessions.notify(taskId)` (Task 7 adds `notify`; until then the
  call is behind an optional callback `onChange?: (taskId) => void`). Closed: row `closed`. Not
  found, unauthorised, or the repository not accessible: `unreachableRounds + 1`, and at
  `UNREACHABLE_ROUNDS` the row becomes `unreachable`. Any other error: one log line with the
  task ID and the `GitHubError` code, and the next round tries again; the counter is unchanged.

- [ ] **Step 1: Write the tests.** `pull-request-flow.test.ts` (with `startGithubWithPulls`):
  - `opens one pull request after a push`: `pulls.list()` has length 1 with
    `{ head: taskBranchName(task.id), base: 'main', draft: false, title: task.title }` and the
    body ends with `Opened by Atlas for task <id>.`; the row has its number, URL and `open`.
  - `opens no second pull request for a second push`: after another commit and push,
    `pulls.list()` still has length 1 and no `POST` was recorded.
  - `adopts a pull request that already exists`: one is created in the stand-in first; the row
    has that number; `pulls.list()` has length 1.
  - `opens a new one after a close` and `after a merge seen late` (the stand-in merges, no tick
    runs, a new push succeeds): `pulls.list()` has length 2 and the row has the second number.
  - `uses a token limited to pull requests write and revokes it`: the mint body's
    `permissions` equals `{ pull_requests: 'write' }`; the token is gone afterwards.
  - `retries a failed pull request step by the timer`: `pulls.failNext(500)`; the row has
    `errorCode: 'github_unavailable'` and no number; after the back-off a tick opens it.
  - `reports a missing base branch` (`errorCode: 'no_base_branch'`).
  - `builds the text from the task only`: `pullRequestText` with an empty description gives a
    body equal to `Opened by Atlas for task <id>.`; with 70 000 characters the body starts with
    the first 60 000, contains `(Atlas cut this description.)` and ends with the Atlas line; a
    300-character title is cut to 256.
    `merge-poll.test.ts`:
  - `moves a merged task to the end of Done`: after `pulls.merge` and a tick, the task's status
    is `done`, its position is the last of Done, the row is `merged`; a running session of the
    task received no `session.stop`.
  - `marks a closed pull request and leaves the card in Working`.
  - `gives up on an unreachable pull request after five rounds`: after `pulls.remove`, four
    ticks leave `open`, the fifth gives `unreachable`; a later successful push makes it `open`
    again with a new number.
  - `keeps trying after another error`: `failNext(500)` on a poll leaves `open` and
    `unreachableRounds` 0, and the log line holds no token.
  - `continues from the table after a restart`.
  - `reads each open pull request once per round` (`pulls.requests` has one `GET` per row).
- [ ] **Step 2: Run, expect failures.**
      `pnpm --filter @atlas/api exec vitest run tests/pull-request-flow.test.ts tests/merge-poll.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** `pnpm --filter @atlas/api test`, `pnpm typecheck`,
      `pnpm exec eslint apps/api/src apps/api/tests/pull-request-flow.test.ts apps/api/tests/merge-poll.test.ts`,
      `pnpm format:check`.
- [ ] **Step 5: Commit.** `feat(api): open task pull requests and move merged tasks to done`

### Task 7: API lock and status

**Files:**

- Modify: `apps/api/src/sessions/status.ts`, `apps/api/src/sessions/hub.ts`,
  `apps/api/src/sessions/routes.ts`, `apps/api/src/tasks/service.ts`,
  `apps/api/src/tasks/routes.ts`, `apps/api/src/pulls/service.ts`, `apps/api/src/app.ts`
- Create: `apps/api/tests/task-lock.test.ts`, `apps/api/tests/work-status.test.ts`

**Produces:**

```ts
// status.ts
export interface WorkView {
  pending: boolean;            // a push is pending, or reported != pushed with ahead > 0, or pushed != prHead
  errorCode: TaskWorkErrorCode | null;
  errorStage: 'push' | 'pull_request' | null;
  pullRequest: PullRequestSummary | null;
  committed: boolean;          // reportedAhead > 0 or a pushed commit exists
  since: string;               // the row's updatedAt
}
// StatusInput gains `work?: WorkView`. Without it summarize() returns exactly what it returns today.

// hub.ts
setWorkSource(source: (taskId: string) => WorkView | undefined): void;
hasLiveProcess(taskId: string): boolean; // a session that is not exited
notify(taskId: string): void;            // recomputes and tells the Board sockets

// pulls/service.ts
view(taskId: string): WorkView | undefined;   // undefined when the project is not enabledFor
lockOf(task: Task): 'session_live' | 'pull_request_open' | null; // Working tasks of enabled projects
guardMove(task: Task, status: TaskStatus): void; // throws ApiError(403, 'task_locked', ...)

// tasks/service.ts: moveTask(context, taskId, move, guard?: (task: Task, status: TaskStatus) => void)
```

**Status rules with `work` present, first match wins** (`summarize`):

| #   | Condition                                | status        | reason                                             | message  |
| --- | ---------------------------------------- | ------------- | -------------------------------------------------- | -------- |
| 1   | refused start newer than the session     | as today      | `not_started`                                      | as today |
| 2   | live session, Worker offline             | `problem`     | `worker_offline`                                   |          |
| 3   | live session starting                    | `working`     | `starting`                                         |          |
| 4   | live session, activity `working` or none | `working`     | `working`                                          |          |
| 5   | live session, activity `error`           | `problem`     | `api_error`                                        | detail   |
| 6   | live session, activity `needs_input`     | `needs_input` | `dialog` / `asked_in_text`                         |          |
| 7   | `errorCode` set                          | `problem`     | `push_failed` / `pull_request_failed`              | the code |
| 8   | `pending`                                | `working`     | `pushing`                                          |          |
| 9   | pull request `merged`                    | `finished`    | `pull_request_merged`                              |          |
| 10  | pull request `open`                      | `finished`    | `pull_request_open`                                |          |
| 11  | pull request `closed` / `unreachable`    | `needs_input` | `pull_request_closed` / `pull_request_unreachable` |          |
| 12  | live session idle and not `committed`    | `needs_input` | `nothing_committed`                                |          |
| 13  | anything else                            | as today      | as today                                           | as today |

Rows 7 to 11 hold for a running, ended, stopped or absent session. Every summary of an enabled
project carries `pullRequest` when the row has a number and `locked: true` when `lockOf` is not
null; both keys are omitted otherwise. `since` is the session's when it has one, else
`work.since`.

**Lock rules** (`guardMove`, called by `moveTask` inside its transaction, only when the column
changes and only for an `enabledFor` project):

- target `done`: refused, from every column, message
  `This task reaches Done when its pull request is merged`.
- task in `working` and `hub.hasLiveProcess(task.id)`: refused,
  `Stop the session before moving this task`.
- task in `working` and `prState === 'open'`: refused,
  `Close or merge the pull request before moving this task`.
- everything else passes. The stop route is not touched.

`hub.summaries(taskIds)` also includes a task whose work source returns a view. The sessions
list route adds `doneByMerge: true` for an enabled project. `TaskPullRequests` calls
`hub.notify(taskId)` after every row change.

- [ ] **Step 1: Write the tests.** `work-status.test.ts` (pure `summarize`, one test per table
      row, each with `toEqual` or `toMatchObject` on `{ status, reason, message }`), plus:
      `shows an ended session with an open pull request as finished`; `shows a failure over an
open pull request`; `shows a question over a failure`; `keeps a task in Done on the table`
      (a session started again in Done with `pending` gives `pushing`); `returns today's summary
without work` (the exact five-key objects of three cases from `summarize`, `toEqual`).
      Through the API (`startPushApi`): `lists a task that has a pull request and no session`
      (item equals `{ taskId, status: 'finished', reason: 'pull_request_open', message: null,
exitCode: null, since, pullRequest: { number, url, state: 'open' }, locked: true }`);
      `marks the list of an enabled project` (`doneByMerge: true`; the key is absent for an
      unlinked project); `stores and lists no prompt or output` (a task whose description and
      session output contain `SECRET-TEXT`: no `task_work` row, no `session.work` or
      `repository.push` message and no captured log line contains it; the session list contains it
      nowhere).
      `task-lock.test.ts`:
  - `refuses a move out of Working while the session is live` (403, code `task_locked`; the
    task's status and revision are unchanged).
  - `refuses a move out of Working while the pull request is open`, with the session ended.
  - `refuses a move into Done by hand from every column` (`it.each` over backlog, todo,
    working).
  - `allows a move out of Working once the pull request is closed`, `once it is unreachable`,
    and `with no pull request after the session stopped`.
  - `allows a reorder inside Working while locked`.
  - `keeps the lock when a push failed` (open pull request plus `errorCode`: still 403; no pull
    request, stopped session, `errorCode` set: 200).
  - `stops a locked task's session` (the stop route answers as today and the Worker gets
    `session.stop`).
  - `applies no lock to an unlinked project` and `to a Worker without the push capability`
    (a move into Done answers 200).
  - `lets Atlas move a merged task although the lock holds` (session live, merge, tick: `done`).
- [ ] **Step 2: Run, expect failures.**
      `pnpm --filter @atlas/api exec vitest run tests/task-lock.test.ts tests/work-status.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** `pnpm --filter @atlas/api test`, `pnpm typecheck`,
      `pnpm exec eslint apps/api/src apps/api/tests/task-lock.test.ts apps/api/tests/work-status.test.ts`,
      `pnpm format:check`. `session-status.test.ts`, `session-move.test.ts` and `resources.test.ts`
      must pass unchanged.
- [ ] **Step 5: Commit.** `feat(api): lock tasks with work in progress and report push status`

### Task 8: Board

**Files:**

- Modify: `apps/board/src/features/board/BoardDnd.tsx`, `apps/board/src/features/tasks/TaskDetails.tsx`,
  `apps/board/src/App.tsx`, `apps/board/src/features/sessions/status.tsx`,
  the Board stylesheet that holds `.status-dot`
- Create: `apps/board/src/features/sessions/PullRequestNote.tsx`,
  `apps/board/src/features/board/useMergedRefresh.ts`, `apps/board/tests/task-lock.test.tsx`,
  `apps/board/tests/pull-request-note.test.tsx`, `apps/board/tests/task-move-refused.test.tsx`

**Produces:**

```tsx
// BoardDnd: new optional prop `doneByMerge?: boolean`. A card whose `sessions.get(id)?.locked`
// is true has `useDraggable({ disabled: true })`, ignores the keyboard move keys and gets
// `aria-disabled`. With `doneByMerge`, the Done column's `useDroppable` is disabled and the
// keyboard move never targets Done.
// TaskDetails: new optional props `summary?: SessionSummary`, `doneByMerge?: boolean`. The
// Status select omits Done when `doneByMerge` (unless the task is in Done) and is disabled when
// `summary?.locked`.
export function PullRequestNote(props: {
  summary?: SessionSummary;
  doneByMerge?: boolean;
}): JSX.Element | null;
// Shows the status sentence, the link `Pull request #<number>` (href the URL, target _blank,
// rel noreferrer) when there is one, and the reason for a lock:
//   live session: 'Stop the session to move this card.'
//   open pull request: 'Merge or close the pull request on GitHub to move this card.'
//   doneByMerge, not locked: 'This card moves to Done when its pull request is merged.'
export function useMergedRefresh(
  projectId: string,
  versionId: string,
  sessions: SessionListResponse | undefined,
): void; // decision 14
```

`App.tsx` passes `doneByMerge` and the open task's summary down and calls `useMergedRefresh`.
`useTaskMove` is not changed: its `onError` already restores the cache.

- [ ] **Step 1: Write the tests.**
      `task-lock.test.tsx`: `does not let a locked card be picked up` (the card button has
      `aria-disabled="true"`; ArrowRight on it does not call `onMove`); `lets an unlocked card move`
      (`onMove` called once); `offers no Done target in a merge-only project` (ArrowRight on a
      Working card calls `onMove` zero times; on a Todo card it calls it with `working`); `keeps
Done as a target otherwise`; `omits Done from the panel's status list` (the select's option
      values equal `['backlog', 'todo', 'working']`) and `disables the status list for a locked
task`.
      `pull-request-note.test.tsx`: `links to the pull request` (a link named `Pull request #7`
      with the URL as `href`); `it.each` over the eight reasons: the note's text contains the
      sentence from Task 1; `says why a card is locked` for the live session and for the open pull
      request; `renders nothing without a summary in a project without the lock`.
      `task-move-refused.test.tsx`: `rolls a refused move back` (a `QueryClient` seeded with two
      tasks, `fetch` stubbed to answer 403 `{ error: { code: 'task_locked', ... } }` in the API's
      error shape; after `mutateAsync` rejects, `getQueryData(taskKey(...))` equals the seeded
      list). `refetches tasks when a pull request is seen merged` (`useMergedRefresh` with a merged
      item for a task cached in Working calls the tasks endpoint once more; with the task already
      in Done it does not).
- [ ] **Step 2: Run, expect failures.**
      `pnpm --filter @atlas/board exec vitest run tests/task-lock.test.tsx tests/pull-request-note.test.tsx tests/task-move-refused.test.tsx`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** `pnpm --filter @atlas/board test`, `pnpm typecheck`,
      `pnpm exec eslint apps/board/src apps/board/tests/task-lock.test.tsx apps/board/tests/pull-request-note.test.tsx apps/board/tests/task-move-refused.test.tsx`,
      `pnpm format:check`.
- [ ] **Step 5: Commit.** `feat(board): show pull request status and lock cards in progress`

### Task 9: End-to-end test and documents

**Files:**

- Create: `tests/integration/task-pull-requests.test.ts`,
  `tests/integration/support/github-push-host.ts`
- Modify: `docs/development/protocol.md`, `docs/development/local-setup.md`, `AGENTS.md`

`github-push-host.ts`: `startPushHost(github)` is the Git host of `github-git-server.ts` written
again for pushes: it also accepts `git-receive-pack` paths, and answers them only for a token
with `permissions.contents === 'write'`; fetch paths keep the read-or-write rule. It records
`{ method, repository, service, credentials }` per request and never a token.

- [ ] **Step 1: Write the test** (real API with manual `pullTimers`, real Worker with a
      stand-in agent command, `startGithubWithPulls`, `startPushHost`):
      `pushes a commit, opens a pull request, locks the card and moves it to Done on merge`:
  1. a linked project is cloned; a task moves to Working; the stand-in agent commits a file in
     its worktree and exits;
  2. `expect.poll` until `pulls.list()` has length 1 with head `taskBranchName(task.id)`;
  3. the Git host saw an accepted `git-receive-pack` for the repository, and every accepted
     push token had Contents write; the remote branch equals the worktree's commit;
  4. the session list item has `reason: 'pull_request_open'`, a `pullRequest` and
     `locked: true`; a move to `todo` answers 403 `task_locked`; a move to `done` answers 403;
  5. after `pulls.merge(number)` and a tick the task is in `done`;
  6. no file under the Worker state directory, the clone or the API log holds any token the
     stand-in minted (counted, never printed);
  7. every token minted in the test is gone from `installationTokens`.
- [ ] **Step 2: Run.** `pnpm exec vitest run tests/integration/task-pull-requests.test.ts`,
      then `pnpm test:integration` (the existing `github-clone.test.ts` must pass unchanged).
- [ ] **Step 3: Write the documents.**
  - `protocol.md`: the fifth capability and the accepted lists; `session.work`,
    `repository.push`, `repository.push.result` with their payloads, who sends them and that
    they are not journalled, acknowledged or replayed; the broker's second source and the
    rights and hold time of a push token; the error codes; the summary's new fields and
    reasons; `doneByMerge`; the `task_locked` refusal and its rules; compatibility with a
    Worker that lacks the capability; the two existing `git rev-parse` calls in a task folder
    and the missed-`Stop` limit (spec problems 1 and 8).
  - `local-setup.md`: Atlas now uses Contents write and Pull requests write; what the user
    sees (blue, green, amber, red); the ways out of a locked card; the known limits of the
    spec, first of all that a pull request runs the repository's workflows with its secrets on
    code an agent wrote, with nobody looking first; pushes that touch `.github/workflows` are
    refused by GitHub.
  - `AGENTS.md`: the token handed to a Worker is read-only for a clone and write for a push of
    one task branch; the same places stay forbidden; tests use the pull request stand-in.
- [ ] **Step 4: Run.** `pnpm format:check`,
      `pnpm exec eslint tests/integration/task-pull-requests.test.ts tests/integration/support/github-push-host.ts`.
- [ ] **Step 5: Commit.** `test(repo): cover a task from commit to merged pull request` and
      `docs(repo): describe task pull requests, the push token and the lock` (two commits).

### Task 10: Final verification

- [ ] **Step 1:** `pnpm check` (lint, format check, typecheck, tests, build). Report every
      failure with its output; fix production code, never an existing test.
- [ ] **Step 2:** `pnpm exec vitest run tests/docker --exclude ".claude/**"`. The volume
      `atlas-agent-home` is neither deleted nor mounted by hand. If Docker is unavailable, say so.
- [ ] **Step 3:** `pnpm check:commits -- origin/main`. A bad subject is reported, not reworded.
- [ ] **Step 4:** Read the whole diff (`git diff origin/main...HEAD`) against the Review focus
      list and the spec's anti-goals. Confirm `git diff origin/main...HEAD --stat` shows exactly one
      changed existing test file, `apps/worker/tests/clone-connection.test.ts`, with one added line.
- [ ] **Step 5:** With the user: `pnpm dev` with a stand-in agent and the stand-in servers, a
      commit in the task terminal leading to a push, an open pull request, a locked card and, after
      the stand-in reports the merge, the card in Done. Then, with the user present and a real
      repository, one task from Working to a merged pull request. This step also checks on GitHub
      itself that a token with only Pull requests write may open a pull request; if GitHub refuses,
      stop and report (the fix would be to add Contents read to that token).
- [ ] **Step 6:** Report what was checked by whom: the checks above are self-review; say whether
      an independent review took place. No commit in this task unless a fix was needed
      (`fix(<scope>): ...`).
