# Task pull requests: push, open, lock and Done on merge

## Intent and scope

The user does not want to push or open pull requests by hand for work an agent
did in a task. Atlas does it: when the agent ends a turn with new commits,
Atlas pushes the task branch and opens a pull request. The card stays in
Working, locked, until the pull request is merged; the merge moves it to Done.
The green dot now means "the work is committed, pushed and has a pull request".

This builds on
[session start and status](2026-11-27-session-start-and-status-design.md). It
applies only to projects linked to a GitHub repository whose Worker has the
new capability. Any other project keeps the behaviour and the dots of that
design, and none of the locks below.

## What was found first

- The Atlas GitHub App already has Contents (read and write) and Pull requests
  (read and write) (`apps/api/src/setup/manifest.ts`). Nothing new has to be
  approved on GitHub. Only Contents read is used today.
- `GitHubClient.mintToken` already accepts `contents: 'write'` and limits a
  token to one repository. There is no pull request method yet.
- A clone token travels like this: the API dispatches a command without a
  token; the Worker asks with `credential.request` for that command; the
  `CredentialBroker` checks the command's row in `operations`, grants once on
  the same socket, and revokes the token on the command result, on a hold
  timer, when a newer grant replaces it, or when the API shuts down. In the
  Worker the token exists only in memory and in the `ATLAS_GIT_TOKEN` variable
  of its own network Git processes, read by `git-credential-helper.sh`.
- `operations` is the project's life cycle: one row per project, its result
  sets the project's state, and pending rows are sent again on reconnect. A
  push does not fit it.
- A cloned project has an `origin` remote without a token in the address.
  `github_links` stores `repositoryId`, `fullName` and `defaultBranch`.
- A task works in a worktree on branch `atlas/task-<key>`, created from the
  project checkout's HEAD. The agent's commits are in its own object folder;
  the Worker checks and copies them into the project's object store while the
  session runs and at exit (`apps/worker/src/sessions/objects.ts`).
- The agent owns its worktree and its index. The Worker's existing code
  deliberately runs no Git command inside a task worktree, because a hostile
  worktree can make Git run a program of the agent's choice as the Worker.
- `moveTask` checks the revision and the anchor only. No move is locked today.
- The App receives no events from GitHub and Atlas runs locally, so a merge
  can only be found by asking GitHub.
- The API has no general scheduler; timers are injected where they are used.

## Goals

- A turn that ends with new commits is pushed and has a pull request without
  any action by the user, also after a restart, an outage or a lost reply.
- The card and the task panel say truthfully where the work is: nothing
  committed, being pushed, pull request open, merged, or failed and why.
- A card in Working cannot be moved by hand while its work is in progress, and
  a task of such a project reaches Done only through a merged pull request.
- The user can still drop a task, in every state.

## Non-goals

- Merging, reviewing or commenting on pull requests from Atlas.
- Pulling the merged default branch into the project checkout.
- Removing worktrees or task branches after a merge.
- Telling the user about uncommitted files in the worktree (see Known limits).
- Draft pull requests, labels, reviewers, templates.

## Anti-goals

- A write token inside the sandbox, in the database, the journal, a Git
  config, a command line or a log.
- A push to any ref other than the task's own branch, or an overwrite of
  commits on GitHub that Atlas did not push itself.
- A Git command run by the Worker inside a task worktree.
- A green dot while the last reported commit is not on GitHub.
- A task stuck in Working with no way out.

## Approaches

1. **The Worker pushes with a short-lived write token; the API opens the pull
   request and asks GitHub about merges.** Chosen by the user. It mirrors the
   clone's token flow, keeps the App key in the API and the token out of the
   sandbox.
2. The agent pushes. Rejected: it needs a write token inside the sandbox,
   which the project rules forbid.
3. The API pushes. Rejected: the repository is on the Worker; shipping it to
   the API is a second transport for no gain.

When to push was the user's choice between a button and every turn end with
new commits. The user chose every turn end.

## Design

### Reporting the work

The Worker sends the API a new message `session.work` for a task:

- `head`: the commit of the task branch, or null when it cannot be read;
- `ahead`: how many commits `head` has that `origin/<default branch>` does not
  (as known locally; no fetch).

Both are read in the project checkout with plumbing commands, after the
agent's objects have been checked and copied there. No Git command runs in the
task worktree, so the message does not say whether files are uncommitted. It
carries no file names, no diff and no text from the agent.

It is sent at every turn end (the `Stop` hook, whatever activity it yields),
at session exit, and for every task worktree the Worker knows when its socket
connects (with `session.sync`), so the API learns about work done while it was
away. At most one per task every few seconds; the agent can write its status
file and must not be able to drive pushes faster than that.

### Pushing

The API keeps one row per task (the table below) with the last reported
commit and the last pushed commit. It starts a push for a task when the
reported commit differs from the pushed one and `ahead > 0`:

- on `session.work`;
- on a timer, about once a minute, for rows where the two still differ and no
  push is pending, while the Worker is connected. This is the retry after a
  failure, an outage, a restart or a lost reply. Failures back off; the
  builder picks the steps.

A push is its own command, `repository.push`, not a row in `operations`. Its
pending state (command ID, Worker, expected commit, deadline) is stored in the
task's row. It is not sent again on reconnect; a pending push past its
deadline counts as lost and the timer starts a new one. Its result never
touches the project's state. The broker gains a second source to authorise
from: for a `repository.push` it checks the pending push in the task's row the
way it checks an operation for a clone (same Worker, same socket, one grant,
inside the grant window).

The command payload: the project's relative path, the branch name, the
expected commit and the last pushed commit (or none). It carries no token.
The Worker:

1. checks that the branch is `atlas/task-<key>` of a worktree it created for
   that project, and that the branch points at the expected commit;
2. asks for a credential for this command, as a clone does; the grant names
   the repository, and the Worker builds the address from it as a clone does;
3. runs, in the project checkout, with the clone's network Git environment and
   pinned settings, hooks disabled, and tags, submodules and any rewriting of
   the address switched off by explicit options:
   `git push <address> <commit>:refs/heads/<branch>`, with
   `--force-with-lease=<branch>:<last pushed commit>` when there is one;
4. reports the pushed commit, or an error code.

The lease lets the agent amend or rebase its own task branch. If GitHub's
branch is not at the commit Atlas pushed last, someone else pushed there: the
push is refused, nothing is overwritten, and the task shows the failure.

The rights of the token are Contents write, for that repository; the hold time
is minutes (the builder picks it), not the clone's hour. All clone-token rules
apply unchanged. Pushes run one at a time per project checkout.

### The pull request

After every successful push the API, with its own installation token limited
to that repository and to Pull requests write, revoked after use:

- reads the task's pull request from GitHub if the row has one;
- if there is none, or it is closed or merged, opens one: head
  `atlas/task-<key>`, base the link's `defaultBranch`, not a draft; the title
  is the task title; the body is the task description followed by a line
  naming Atlas and the task ID;
- if GitHub answers that a pull request for that head already exists, adopts
  it instead of failing.

So a commit pushed just before a merge is noticed gets a new pull request
instead of being left on a merged branch.

The row per task holds: repository ID, pull request number, URL and state
(`open`, `merged`, `closed`, `unreachable`), the last reported commit, the
last pushed commit, the pending push, and the last error code with its time.
A new pull request for the same task overwrites the pull request fields;
GitHub keeps the history. The task description is sent to GitHub as the user's
own text; nothing from the agent's output is.

### Finding the merge

The same timer reads every pull request in state `open` from GitHub (one
request each). Timers are injected as in the broker.

- Merged: the row becomes `merged`; the task moves to the end of Done (a move
  by Atlas, not subject to the lock). A running session is left alone; the
  user stops it.
- Closed without merge: the row becomes `closed`. The card stays in Working
  and is no longer locked by the pull request.
- GitHub says the repository or the pull request cannot be reached (not found,
  no access, App removed): after several rounds in a row the row becomes
  `unreachable`, which unlocks like `closed`. A later successful push makes it
  `open` again through the pull request step above.
- Any other error is logged without secrets and tried again next round.

After an API restart the timer continues from the table.

### The lock

These rules apply to tasks of a linked project whose Worker has the push
capability.

- A task in Working cannot be moved by hand (403 `task_locked`) while its
  session has a live process, or its pull request is `open`.
- No task can be moved into Done by hand, from any column. Done is reached
  only by a merge. (The user's rule: "we can move to Done only if the pull
  request is created and merged".)
- Everything else is unchanged.

Stop always works, also on a locked task. So the ways out are: close the pull
request on GitHub; or, when there is no pull request, stop the session. If
GitHub cannot be reached at all, the pull request becomes `unreachable` and
stops locking.

A failed push or pull request does not change the lock, and the ways out are
the same: with an open pull request, close it on GitHub; without one, stop the
session. A red dot never locks by itself.

A task moved back and later moved into Working again starts or resumes its
session as today; its next push opens a new pull request if the old one is
closed. If the API has a way to delete a task, it is refused under the same
conditions as a move, and Atlas never closes a pull request itself.

The Board does not let a locked card be picked up, does not offer Done as a
drop target for these projects, and says why in the task panel. The API is the
authority: the Board's existing rollback handles a refused move.

### Status

For these projects the dot is decided as below, first match wins. Other
statuses (starting, working, the Worker offline, a failed start) stay as in
the earlier design and come before this table while they hold.

| Situation                                                    | Dot   | Panel sentence says                    |
| ------------------------------------------------------------ | ----- | -------------------------------------- |
| The agent asked a question (dialog or in text)               | amber | as today                               |
| A push or the pull request failed and has not succeeded yet  | red   | what failed, in a sentence from a code |
| Reported commit differs from the pushed one, or push pending | blue  | pushing the work                       |
| Pull request merged                                          | green | merged; the card is in Done            |
| Reported commit pushed, pull request open                    | green | pull request open, with its link       |
| Pull request closed or unreachable                           | amber | which; the card can leave Working      |
| Turn ended, nothing committed beyond the default branch      | amber | waiting for you; nothing committed yet |

The rows about the pull request hold whether the session is running, ended or
stopped: an ended session with an open pull request is green.

A task already in Done whose session was started again follows the same table:
new commits show blue and then get a new pull request, and a failure shows red.
The card stays in Done.

The summary gains the pull request's number, URL and state so the panel can
link to it. New reasons are added to `SessionReasonSchema` for the rows above;
the builder names them. The Board must show a card that Atlas moved to Done
without a reload; if the existing polls do not refetch tasks, the builder adds
that.

### Corrections found while planning

The [plan](../plans/2026-11-28-task-pull-requests.md) found that parts of the
above do not match the code. Where they differ, this section wins.

- The existing Worker does run `git rev-parse` in a task folder in two places
  (`worktree.ts`). They are left as they are; the new code runs none.
- Git has no option that cancels an address rewrite in a repository's config.
  So the push does not run in the project checkout: it runs from a private,
  empty Git folder in the Worker's state directory that borrows the checkout's
  objects. The checkout's config and hooks are never read.
- The push is its own pair of messages, not a repository command: a command
  result cannot carry the pushed commit and is journalled and replayed.
- `ahead` is counted against the default branch a clone recorded
  (`origin/HEAD`); a project that was created locally and linked later has
  none, and falls back to the checkout's HEAD.
- Old worktrees with a short key are neither reported nor pushed.
- No route deletes a task, so nothing is built for that lock rule.

## Contracts and compatibility

- New capability `repository.push`, which adds a fifth accepted capability
  list. A Worker without it is never sent the command and its `session.work`
  is not expected; its projects behave as in the earlier design.
- New Worker message `session.work`; new command and result for
  `repository.push`; the credential messages are reused unchanged.
- `SessionSummary` gains the pull request fields and reasons; the sessions
  route returns them. The task move route gains the `task_locked` refusal.
- A database migration adds the table.
- `docs/development/protocol.md`, `local-setup.md` and `AGENTS.md` are updated
  with the change: the write rights are now used, the token handed to a Worker
  is no longer always read-only, and pull requests run the repository's
  automation (see Known limits).

## Tests

- Contracts: the new message, command, summary fields and capability lists.
- Worker, with real Git and the stand-in Git server accepting pushes: what
  `session.work` reports; no Git process is started in the task worktree, with
  a hostile worktree (a nested repository whose config names a program) as the
  test; a push sends only the task branch to the address from the grant, also
  when the checkout's config tries to redirect it; the token appears in no
  command line, config or journal; hooks do not run; an amended branch is
  pushed with the lease; a branch moved by someone else is refused and left
  alone.
- API, with the GitHub stand-in gaining pull request routes: push started only
  when the reported commit changed; retried by the timer after a failure, a
  lost reply and a restart; never two at once per project; grant rights are
  write for a push and read for a clone; a push is refused a credential
  without its pending row; pull request opened once, adopted when it exists,
  a new one after a close and after a merge seen late; the poll moves a merged
  task to Done, unlocks a closed one and gives up on an unreachable one; every
  lock rule of the move route; status for each table row.
- Board: a locked card cannot be picked up; Done is not a drop target; the
  panel shows the link and each sentence; a refused move rolls back.

Existing tests that must change (capability lists, the stand-ins, move tests,
any test that moves a task to Done by hand in a linked project) are listed
file by file in the plan and need the user's permission first.

## Verification

`pnpm check`; the Docker tests; then, in the running Board with a stand-in
agent and the stand-in servers, a commit made in the task terminal leading to
a push, an open pull request, a locked card and, after the stand-in reports
the merge, the card in Done. With the user present and a real repository: one
task from Working to a merged pull request.

## Known limits

- Pull requests from a branch of the same repository run that repository's
  workflows, with its secrets, on code an agent wrote, as soon as Atlas pushes
  and with nobody looking first. Atlas does not review what it pushes. This is
  stated in `local-setup.md`.
- A push that changes files under `.github/workflows` is refused by GitHub
  because the App has no Workflows right; the task shows the failure.
- A task branch starts from the project checkout's HEAD. If the checkout has
  commits of the user's that are not on GitHub, or is on another branch, the
  pull request contains them. If the repository was cloned empty, GitHub has
  no base branch and the pull request fails until one exists.
- The project checkout is not updated after a merge, so later tasks still
  branch from the old HEAD until the user pulls. This is the next thing to
  solve.
- An agent can write every `refs/heads/atlas/*` of its project, so one task's
  agent can move another task's branch, and Atlas would push it. Agents of one
  project already share its checkout.
- Uncommitted files are invisible: a turn that ends with edits but no commit
  shows amber "nothing committed yet", or green if earlier commits are pushed.
- A pull request reopened on GitHub after Atlas saw it closed is not followed
  until the next push.
- A merge is seen up to about a minute late. A changed default branch on
  GitHub is not followed.
- A task with no code change can never reach Done in such a project, except by
  merging some pull request for it.

## Follow-ups

- Updating the project checkout after a merge, and branching new tasks from
  the fetched default branch.
- Removing merged worktrees and branches.
- A safe way to tell the user about uncommitted files.
- A way to finish a task that needs no code change.

## Left to the builder

Names of the new reasons, error codes and table columns; where the timer
lives; the push hold time, deadline, back-off steps and the minimum time
between reports; how many unreachable rounds are "several"; how `ahead` is
computed when `origin/<default branch>` is missing locally; the length at
which a long description is cut (with a note that it was cut; an empty one
gives only the Atlas line).
