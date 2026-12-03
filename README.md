# Atlas

Atlas is a local project and task board that hands tasks to coding agents. You plan work on the Board; when a task moves into Working, an agent starts on it in a sandbox on your machine, and Atlas pushes the agent's commits to GitHub and opens a pull request. Merging the pull request moves the task to Done.

Atlas runs on your own machine and is not a service. It consists of three apps and one shared package:

- `apps/board`: the Board, a web app. It talks to the API over HTTP.
- `apps/api`: HTTP, SQLite and the application rules. It sends repository and session commands to the Worker over a persistent WebSocket.
- `apps/worker`: connects to the API, owns the project folders, runs Git and the agent sessions. Under `pnpm dev` it runs in a Docker container.
- `packages/contracts`: the schemas and types the three apps share.

## What it does

- **Projects, versions and tasks.** A project is a new local repository, a clone of a GitHub repository, or a recorded Git URL. Tasks belong to a version and move through the columns of the Board by drag, keyboard or the task panel. Assignments only record responsibility.
- **Sign-in with GitHub.** On first start the Board walks you through creating a GitHub App of your own. You become the owner and add other people by their GitHub login. Every signed-in person sees and can change every project and task.
- **GitHub repositories.** A project can be linked to a repository the App can access, and a new project can be cloned from one. Each token Atlas asks for is short-lived and limited to one repository and the one right the step needs.
- **Agent sessions.** Moving a task into Working starts an agent (Claude by default) in a worktree and branch of its own, `atlas/task-<task ID>`. The task panel has a terminal to the session; the dot on the card shows whether the agent works, waits for you or has a problem. The task prompt reaches the agent once; later starts resume the conversation.
- **Agent sandbox.** The agent can write only its task's worktree and its own login and state, and reaches only the servers its profile allows. It cannot read the Worker's state.
- **Task pull requests.** In a linked project, Atlas pushes the task branch when the agent ends a turn and opens a pull request into the default branch. Done is reached only by merging that pull request, and a card stays in Working while its session runs or its pull request is open.

Read the limits before you link a project: a pull request runs the repository's workflows, with its secrets, on code an agent wrote, and nobody looks at it first. See [known limits of task pull requests](docs/development/local-setup.md#known-limits-of-task-pull-requests) and [what the sandbox does not protect](docs/development/local-setup.md#what-the-sandbox-does-not-protect).

## Run it

Use WSL with Git, Docker, Node 22 LTS (22.13 or newer) and pnpm 10.34.5. Run every command inside WSL from the repository.

```sh
nvm install
nvm use
corepack enable
pnpm install --frozen-lockfile
pnpm worker:login   # once, to log the agent in
pnpm dev
```

Open [Atlas](http://localhost:5173) in your Windows browser. `pnpm dev` starts the Board and API natively and the Worker in a Docker container, building its image on every start. No environment file is required; [.env.example](.env.example) lists the optional settings. Data stays in the ignored `.atlas/` folder. Ctrl+C stops all three apps and erases nothing.

The first start shows only a setup page:

1. Choose "Create the GitHub App" and confirm it on GitHub. Leave the organization field empty for your own account. One Atlas works with the repositories of one GitHub account.
2. Choose "Install the App on GitHub" and pick the repositories Atlas may use.
3. Choose "Sign in with GitHub", in the same browser. You are now the owner.

The details, including what to do when setup ends in another browser, are in [first-run setup](docs/development/local-setup.md#first-run-setup). The App's secrets are in `.atlas/github-app.json`; treat that file as a secret.

Other ways to start:

- `pnpm dev:web`: the Board and API only, with no Worker and no Docker. Sessions cannot start.
- `ATLAS_AUTH=off` in `.env` or the environment: no sign-in, no setup and no GitHub features. Anyone who can reach the API can then use Atlas, so keep it on loopback.

## Use it

1. Create a project: "New local repository", "Clone from GitHub" or "Existing repository". Only the first two put a folder on a Worker, so only they can run agents and be linked.
2. To get pull requests, link the project to a GitHub repository in Settings (the user menu in the Board header). A cloned project is linked already.
3. Select a version and add tasks to Backlog. The task's title and description are what the agent is asked to do.
4. Move a task into Working. Open the task panel and choose "Connect" to watch or answer the agent.
5. When the agent ends its turn, the card shows "Pushing the work to GitHub" and then "Pull request open" with its link. Merge it on GitHub and the card moves to Done within about a minute. Close it instead and the card can leave Working again.

## Develop

| Command                                     | What it does                                                               |
| ------------------------------------------- | -------------------------------------------------------------------------- |
| `pnpm check`                                | Lint, format check, type check, unit and integration tests, and builds     |
| `pnpm lint`, `pnpm format:check`            | Read-only checks                                                           |
| `pnpm typecheck`, `pnpm test`, `pnpm build` | The parts of `check`                                                       |
| `pnpm test:docker`                          | The Docker tests. They need Docker and no agent login; not part of `check` |
| `pnpm test:e2e`                             | Browser acceptance tests with temporary data                               |
| `pnpm check:commits -- <base>`              | Checks the commit messages since `<base>`                                  |
| `pnpm --filter @atlas/<package> <command>`  | Runs one package's command                                                 |

`pnpm test:e2e` needs Playwright's Chromium (`pnpm exec playwright install chromium`) and its platform runtime libraries. Build `@atlas/contracts` first when working against its workspace exports. Tests never talk to github.com; they use local stand-ins.

Existing tests require permission to modify, and mandatory TDD is not used. `AGENTS.md` holds the rules for coding agents working on Atlas itself.

## Documentation

- [Local setup](docs/development/local-setup.md): running Atlas, sign-in, repositories, pull requests, Docker, the sandbox, configuration and troubleshooting.
- [Protocol](docs/development/protocol.md): the HTTP routes, Worker messages and access rules.
- [Acceptance](docs/development/acceptance.md): what was checked, what was not, and the known limits.
- [Development conventions](docs/development/conventions.md): source and commit style.
- [Designs](docs/superpowers/specs/): the approved design of each part, from the first local board to task pull requests.
