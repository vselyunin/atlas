# Task pull requests: push, open, lock and Done on merge

## Intent and scope

The user does not want to push or open pull requests by hand for work an agent
did in a task. Atlas does it: when the agent ends a turn with new commits,
Atlas pushes the task branch and opens a pull request. The card stays in
Working, locked, until the pull request is merged; the merge moves it to Done.
The green dot now means "the work is committed, pushed and has a pull request".

This builds on
[session start and status](2026-11-27-session-start-and-status-design.md). It
applies only to projects linked to a GitHub repository. A project without a
link keeps the behaviour and the dots of that design.

## What was found first

- The Atlas GitHub App already has Contents (read and write) and Pull requests
  (read and write) (`apps/api/src/setup/manifest.ts`). Nothing new has to be
  approved on GitHub. Only Contents read is used today.
- `GitHubClient.mintToken` already accepts `contents: 'write'` and limits a
  token to one repository. There is no pull request method yet.
- A clone token travels like this: the API dispatches a command without a
  token; the Worker asks with `credential.request` for that command; the
  `CredentialBroker` grants once, on the same socket, and revokes the token on
  the command result, on a timer or on close. In the Worker the token exists
  only in memory and in the `ATLAS_GIT_TOKEN` variable of its own network Git
  processes, read by `git-credential-helper.sh`.
- A cloned project has an `origin` remote without a token in the address.
  `github_links` stores `repositoryId`, `fullName` and `defaultBranch`.
- A task works in a worktree on branch `atlas/task-<key>`, created from the
  project checkout's HEAD. The agent's commits are in its own object folder;
  the Worker copies them into the project's object store while the session
  runs and at exit (`apps/worker/src/sessions/objects.ts`).
- `moveTask` checks the revision and the anchor only. No move is locked today.
- The App receives no events from GitHub and Atlas runs locally, so a merge
  can only be found by asking GitHub.
- The API has no general scheduler; timers are injected where they are used.

## Goals

- A turn that ends with new commits is pushed and has a pull request without
  any action by the user.
- The card and the task panel say truthfully where the work is: not committed,
  being pushed, pull request open, merged, or failed and why.
- A card in Working cannot be moved by hand while its work is in progress, and
  reaches Done only through a merged pull request.
- The user can still drop a task.

## Non-goals

- Merging, reviewing or commenting on pull requests from Atlas.
- Pulling the merged default branch into the project checkout.
- Removing worktrees or task branches after a merge.
- Projects without a GitHub link, and agents other than through the Worker.
- Draft pull requests, labels, reviewers, templates.

## Anti-goals

- A write token inside the sandbox, in the database, the journal, a Git
  config, a command line or a log.
- A push to any ref other than the task's own branch, or a forced push.
- A green dot while the last commit is not on GitHub.
- A task stuck in Working with no way out.

## Approaches

1. **The Worker pushes with a short-lived write token; the API opens the pull
   request and asks GitHub about merges.** Chosen by the user. It mirrors the
   clone flow, keeps the App key in the API and the token out of the sandbox.
2. The agent pushes. Rejected: it needs a write token inside the sandbox,
   which the project rules forbid.
3. The API pushes. Rejected: the repository is on the Worker; shipping it to
   the API is a second transport for no gain.

When to push was the user's choice between a button and every turn end with
new commits. The user chose every turn end.

## Design

### Reporting the work

At every turn end (the `Stop` hook, whatever activity it yields) and at
session exit, the Worker makes sure the agent's objects are copied into the
project's object store, then reads the task worktree and sends the API a new
message `session.work` for the task:

- `head`: the commit of the task branch, or null when it cannot be read;
- `ahead`: how many commits the branch has that `origin/<default branch>` does
  not (as known locally; no fetch);
- `dirty`: whether `git status --porcelain` reports anything.

Only a Worker with the new capability sends it. The message carries no file
names, no diff and no text from the agent.

### Pushing

The API keeps, per task, the last pushed commit. On `session.work` for a task
of a linked project it dispatches a new repository command `repository.push`
when `ahead > 0` and `head` differs from the last pushed commit. A dirty
worktree does not stop the push of what is committed.

The command payload: the project's relative path, the branch name and the
expected `head`. It carries no token. The Worker:

1. checks that the branch is `atlas/task-<key>` of a worktree it created for
   that project, and that the branch points at the expected commit;
2. asks for a credential for this command, as a clone does;
3. runs, in the project checkout, with the clone's network Git environment
   plus hooks disabled (`core.hooksPath` pointing at nothing):
   `git push origin <head>:refs/heads/<branch>`, no force;
4. reports the pushed commit, or an error.

The broker grants a push exactly as it grants a clone, with these differences:
the command kind is `repository.push`, the rights are Contents write, and the
hold time is short (the builder picks it; minutes, not the clone's hour). All
clone-token rules apply unchanged: one grant, same socket, revoked on the
result, never stored or logged.

One push per task at a time. A `session.work` that arrives during a push is
remembered and handled when the push ends.

A rejected push (the remote branch moved, a protected branch, a change to
workflow files that the token may not make) is not retried with force. It is
reported and tried again at the next turn end.

### The pull request

After a successful push the API, with its own installation token limited to
that repository:

- if the task has no pull request, or its pull request is closed, opens one:
  head `atlas/task-<key>`, base the link's `defaultBranch`, not a draft; the
  title is the task title; the body is the task description followed by a
  line naming Atlas and the task ID;
- otherwise does nothing: the push already updated the open pull request.

If GitHub answers that a pull request for that head already exists, the API
adopts it instead of failing.

A new table holds one row per task: repository ID, pull request number, URL,
state (`open`, `merged`, `closed`), the last pushed commit and the last error
code. The task description is sent to GitHub as the user's own text; nothing
from the agent's output is.

### Finding the merge

One timer in the API, about once a minute, reads every pull request in state
`open` from GitHub (one request each). Timers are injected as in the broker.

- Merged: the row becomes `merged`; the task moves to the end of Done (a move
  by Atlas, not subject to the lock); a running session for the task is
  stopped.
- Closed without merge: the row becomes `closed`. The card stays in Working
  and is no longer locked by the pull request.
- An error from GitHub is logged without secrets and the row is tried again on
  the next round.

After an API restart the timer continues from the table.

### The lock

For a task of a linked project in Working, a move by hand is refused
(403 `task_locked`) while either holds:

- its session is running (any status other than none, ended or problem with no
  live process);
- its pull request is `open`.

Otherwise the task can be moved by hand to any column except Done. A move by
hand into Done from Working is always refused for a linked project. Moves of
tasks in other columns are unchanged.

So the ways out are: close the pull request on GitHub, or, when there is no
pull request, stop the session. A task moved back and later moved into Working
again starts or resumes its session as today; its next push opens a new pull
request if the old one is closed.

The Board does not let a locked card be picked up and says why in the task
panel. The API is the authority: the Board's existing rollback handles a
refused move.

### Status

For a linked project the turn-end statuses change. Other statuses stay as in
the earlier design.

| Situation at turn end                             | Dot   | Panel sentence says                        |
| ------------------------------------------------- | ----- | ------------------------------------------ |
| Nothing committed beyond the default branch       | amber | waiting for you; nothing committed yet     |
| New commits, push or pull request in progress     | blue  | pushing the work                           |
| Last commit pushed, pull request open             | green | pull request open, with its link           |
| As above but the worktree has uncommitted changes | green | the same, plus "uncommitted changes"       |
| Commits pushed earlier, newer work not committed  | green | the same, plus "uncommitted changes"       |
| Push or pull request failed                       | red   | what failed, in a sentence from a code     |
| Pull request merged                               | green | merged; the card is in Done                |
| Pull request closed without merge                 | amber | pull request closed; the card can be moved |
| The agent asked a question (dialog or in text)    | amber | as today; it wins over the rows above      |

The summary gains the pull request's number, URL and state so the panel can
link to it. New reasons are added to `SessionReasonSchema` for the rows above;
the builder names them.

### Limits kept on purpose

- Only `refs/heads/atlas/task-<key>` is ever pushed, and never with force.
- The pull request base is the stored default branch; a changed default branch
  on GitHub is not followed.
- A merge is seen up to about a minute late.

### Details settled after the builder check

These are the designer's calls, not the user's words.

- The table is keyed by task. A new pull request for the same task overwrites
  the row; GitHub keeps the history.
- "Pushing" is not stored. It is derived from a push command that is pending
  for the task. The stored state is the last pushed commit and the last error.
  After an API restart or a lost result nothing is pending, so the task shows
  its stored state, and the next `session.work` pushes again. A push of a
  commit that is already on GitHub succeeds and changes nothing, so a repeat
  is harmless.
- After a merge, a later `session.work` for that task is handled like any
  other: if it brings a new commit, the commit is pushed and a new pull
  request is opened, and the row becomes `open` again. The card is then in
  Done with an open pull request; it is not moved back. This can only happen
  if the user starts the session again on a Done task.
- Stop always works, also on a locked task. Stopping is how a task without a
  pull request is unlocked.
- "Dropping a task" means moving it out of Working. If the API has a way to
  delete a task, it is refused with `task_locked` under the same conditions,
  and an open pull request is never closed by Atlas.
- GitHub refusing the App (removed, or no access to the repository) is a
  failure like any other: red with a sentence from a code, tried again at the
  next turn end; the poll leaves the row `open` and tries again next round.
- Pushes are serialized per project checkout, not only per task.
- An empty description gives a body with only the Atlas line. A body longer
  than GitHub accepts is cut at a safe length with a note that it was cut.
- The Board must show a card that Atlas moved to Done without a reload. If the
  existing polls do not refetch tasks, the builder adds that.

## Contracts and compatibility

- New capability `repository.push`. A Worker without it is never sent the
  command and never sends `session.work`; its tasks behave as in the earlier
  design, and the lock by pull request never engages because none is opened.
- New Worker message `session.work`; new command and result for
  `repository.push`; the credential messages are reused unchanged.
- `SessionSummary` gains the pull request fields and reasons; the sessions
  route returns them. The task move route gains the `task_locked` refusal.
- A database migration adds the table.
- `docs/development/protocol.md`, `local-setup.md` (the sentence that nothing
  uses the write rights yet) and `AGENTS.md` (the token is no longer always
  read-only) are updated with the change.

## Tests

- Contracts: the new message, command, summary fields and capability lists.
- Worker, with real Git and the stand-in Git server accepting pushes: what
  `session.work` reports for clean, dirty and ahead worktrees; a push sends
  only the task branch; the token appears in no command line, config or
  journal; hooks do not run; a moved remote branch is reported, not forced.
- API, with the GitHub stand-in gaining pull request routes: push dispatched
  only when the head changed; grant rights are write for a push and read for a
  clone; pull request opened once, adopted when it exists, reopened as a new
  one after a close; the poll moves a merged task to Done and unlocks a closed
  one; every lock rule of the move route; status for each table row.
- Board: a locked card cannot be picked up; the panel shows the link and each
  sentence; a refused move rolls back.

Existing tests that must change (capability lists, the stand-ins, move tests)
are listed file by file in the plan and need the user's permission first.

## Verification

`pnpm check`; the Docker tests; then, in the running Board with a stand-in
agent and the stand-in servers, a commit made in the task terminal leading to
a push, an open pull request, a locked card and, after the stand-in reports
the merge, the card in Done. With the user present and a real repository: one
task from Working to a merged pull request.

## Known limits

- A push that changes files under `.github/workflows` is refused by GitHub
  because the App has no Workflows right; the task shows the failure.
- Pull requests run the repository's own automation with whatever the agent
  committed. Atlas does not review what it pushes.
- If the user pushes to the task branch from elsewhere, the next push by Atlas
  is rejected and the task shows it; Atlas does not merge or force.
- The project checkout is not updated after a merge, so later tasks still
  branch from the old HEAD until the user pulls. This is the next thing to
  solve.

## Follow-ups

- Updating the project checkout after a merge (a pull by the Worker).
- Removing merged worktrees and branches.
- A lock for Done reached by hand from other columns, if wanted.

## Left to the builder

Names of the new reasons, error codes and table columns; where the timer
lives; the push hold time; how the Board learns that a task moved to Done
(the existing polls may be enough); how `ahead` is computed when
`origin/<default branch>` is missing locally.
