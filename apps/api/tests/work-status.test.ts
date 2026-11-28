import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { summarize } from '../src/sessions/status.js';
import type { StatusInput, WorkView } from '../src/sessions/status.js';
import { resetStandIn } from './support/clone-api.js';
import type { FakeWorker } from './support/fake-worker.js';
import { startGithubWithPulls } from './support/github-pulls.js';
import { pushAndOpen, query, until } from './support/pull-flow.js';
import {
  commit,
  connectPushWorker,
  handled,
  linkedTask,
  nextPush,
  pushResult,
  reportWork,
  startPushApi,
} from './support/push-api.js';
import type { PushApi } from './support/push-api.js';
import {
  boardSocket,
  createTask,
  endSession,
  moveTask,
  sessionList,
  startSession,
} from './support/work-api.js';

// The status of a task whose project pushes its work: from `summarize` alone, then through the
// session list.

const SESSION_SINCE = '2026-11-28T10:00:00.000Z';
const WORK_SINCE = '2026-11-28T10:05:00.000Z';
const URL = 'https://github.example/octo-org/atlas/pull/7';

type Session = NonNullable<StatusInput['session']>;

function session(changes: Partial<Session> = {}): Session {
  return {
    state: 'running',
    activity: 'idle',
    detail: null,
    exitCode: null,
    message: null,
    stopped: false,
    lost: false,
    since: SESSION_SINCE,
    ...changes,
  };
}

const ended = (changes: Partial<Session> = {}) =>
  session({ state: 'exited', activity: null, exitCode: 0, ...changes });

function work(changes: Partial<WorkView> = {}): WorkView {
  return {
    pending: false,
    errorCode: null,
    errorStage: null,
    pullRequest: null,
    committed: true,
    since: WORK_SINCE,
    locked: false,
    ...changes,
  };
}

const pull = (state: 'open' | 'merged' | 'closed' | 'unreachable') => ({
  number: 7,
  url: URL,
  state,
});

function status(input: Partial<StatusInput>) {
  return summarize({ workerOnline: true, hasCheckout: true, ...input });
}

describe('the status of a task with work, first match wins', () => {
  it('row 1: a refused start newer than the session', () => {
    const summary = status({
      session: ended(),
      failedStart: { message: 'The project worker is offline', since: WORK_SINCE },
      work: work({ errorCode: 'push_rejected', errorStage: 'push' }),
    });
    expect(summary).toMatchObject({
      status: 'problem',
      reason: 'not_started',
      message: 'The project worker is offline',
    });
  });

  it('row 2: a live session while the Worker is offline', () => {
    const summary = status({
      session: session(),
      workerOnline: false,
      work: work({ pullRequest: pull('open') }),
    });
    expect(summary).toMatchObject({ status: 'problem', reason: 'worker_offline', message: null });
  });

  it('row 3: a live session starting', () => {
    const summary = status({
      session: session({ state: 'starting', activity: null }),
      work: work({ pending: true }),
    });
    expect(summary).toMatchObject({ status: 'working', reason: 'starting', message: null });
  });

  it.each([['working' as const], [null]])('row 4: a live session with activity %s', (activity) => {
    const summary = status({
      session: session({ activity }),
      work: work({ errorCode: 'push_rejected', errorStage: 'push' }),
    });
    expect(summary).toMatchObject({ status: 'working', reason: 'working', message: null });
  });

  it('row 5: a live session with an API error', () => {
    const summary = status({
      session: session({ activity: 'error', detail: 'rate_limit' }),
      work: work({ pullRequest: pull('open') }),
    });
    expect(summary).toMatchObject({
      status: 'problem',
      reason: 'api_error',
      message: 'rate_limit',
    });
  });

  it.each([
    [null, 'dialog'],
    ['asked_in_text' as const, 'asked_in_text'],
  ])('row 6: a live session that needs input (%s)', (detail, reason) => {
    const summary = status({
      session: session({ activity: 'needs_input', detail }),
      work: work({ pending: true }),
    });
    expect(summary).toMatchObject({ status: 'needs_input', reason, message: null });
  });

  it.each([
    ['push' as const, 'push_rejected' as const, 'push_failed'],
    ['pull_request' as const, 'no_base_branch' as const, 'pull_request_failed'],
  ])('row 7: an error of the %s step', (errorStage, errorCode, reason) => {
    const summary = status({
      session: session(),
      work: work({ errorCode, errorStage, pending: true }),
    });
    expect(summary).toMatchObject({ status: 'problem', reason, message: errorCode });
  });

  it('row 8: a pending push', () => {
    const summary = status({
      session: session(),
      work: work({ pending: true, pullRequest: pull('open') }),
    });
    expect(summary).toMatchObject({ status: 'working', reason: 'pushing', message: null });
  });

  it('row 9: a merged pull request', () => {
    const summary = status({ session: session(), work: work({ pullRequest: pull('merged') }) });
    expect(summary).toMatchObject({
      status: 'finished',
      reason: 'pull_request_merged',
      message: null,
    });
  });

  it('row 10: an open pull request', () => {
    const summary = status({ session: session(), work: work({ pullRequest: pull('open') }) });
    expect(summary).toMatchObject({
      status: 'finished',
      reason: 'pull_request_open',
      message: null,
    });
  });

  it.each([
    ['closed' as const, 'pull_request_closed'],
    ['unreachable' as const, 'pull_request_unreachable'],
  ])('row 11: a %s pull request', (state, reason) => {
    const summary = status({ session: session(), work: work({ pullRequest: pull(state) }) });
    expect(summary).toMatchObject({ status: 'needs_input', reason, message: null });
  });

  it('row 12: a live idle session with nothing committed', () => {
    const summary = status({ session: session(), work: work({ committed: false }) });
    expect(summary).toMatchObject({
      status: 'needs_input',
      reason: 'nothing_committed',
      message: null,
    });
  });

  it.each([
    [session({ detail: 'resumed' }), { status: 'finished', reason: 'resumed', message: null }],
    [ended({ message: 'Done.' }), { status: 'ended', reason: 'exited', message: 'Done.' }],
    [undefined, { status: 'none', reason: 'none', message: null }],
  ])('row 13: anything else is today’s status (%#)', (current, expected) => {
    expect(status({ session: current, work: work() })).toMatchObject(expected);
  });
});

describe('the status of a task with work', () => {
  it('shows an ended session with an open pull request as finished', () => {
    const summary = status({
      session: ended({ exitCode: 0 }),
      work: work({ pullRequest: pull('open'), locked: true }),
    });
    expect(summary).toEqual({
      status: 'finished',
      reason: 'pull_request_open',
      message: null,
      exitCode: 0,
      since: SESSION_SINCE,
      pullRequest: pull('open'),
      locked: true,
    });
  });

  it('shows the row’s time without a session', () => {
    const summary = status({ work: work({ pullRequest: pull('open') }) });
    expect(summary).toMatchObject({ reason: 'pull_request_open', since: WORK_SINCE });
  });

  it.each([[ended({ stopped: true })], [ended({ exitCode: 1 })], [undefined]])(
    'shows a failure over an open pull request (%#)',
    (current) => {
      const summary = status({
        session: current,
        work: work({
          pullRequest: pull('open'),
          errorCode: 'remote_changed',
          errorStage: 'push',
        }),
      });
      expect(summary).toMatchObject({
        status: 'problem',
        reason: 'push_failed',
        message: 'remote_changed',
        pullRequest: pull('open'),
      });
    },
  );

  it('shows a question over a failure', () => {
    const summary = status({
      session: session({ activity: 'needs_input', detail: null }),
      work: work({ errorCode: 'github_unavailable', errorStage: 'pull_request' }),
    });
    expect(summary).toMatchObject({ status: 'needs_input', reason: 'dialog', message: null });
  });

  it('keeps a task in Done on the table', () => {
    // A merged task whose session was started again in Done and committed once more.
    const summary = status({
      session: session(),
      work: work({ pending: true, pullRequest: pull('merged') }),
    });
    expect(summary).toMatchObject({ status: 'working', reason: 'pushing', message: null });
    expect(summary.locked).toBeUndefined();
  });

  it('omits the pull request and the lock when there are none', () => {
    const summary = status({ session: session(), work: work() });
    expect(Object.keys(summary).sort()).toEqual(
      ['exitCode', 'message', 'reason', 'since', 'status'].sort(),
    );
  });

  it('returns today’s summary without work', () => {
    expect(status({})).toEqual({
      status: 'none',
      reason: 'none',
      message: null,
      exitCode: null,
      since: null,
    });
    expect(status({ session: session({ activity: 'idle' }) })).toEqual({
      status: 'finished',
      reason: 'finished',
      message: null,
      exitCode: null,
      since: SESSION_SINCE,
    });
    expect(status({ session: ended({ exitCode: 2, message: 'Crashed' }) })).toEqual({
      status: 'problem',
      reason: 'exit_error',
      message: 'Crashed',
      exitCode: 2,
      since: SESSION_SINCE,
    });
  });
});

describe('the session list of a project with pushes', { timeout: 30_000 }, () => {
  let github: Awaited<ReturnType<typeof startGithubWithPulls>>;
  let api: PushApi;
  const fakes: FakeWorker[] = [];

  // A fresh stand-in per test: its pull requests cannot be reset.
  beforeEach(async () => {
    github = await startGithubWithPulls();
    resetStandIn(github);
    api = await startPushApi(github);
  }, 30_000);
  afterEach(async () => {
    for (const fake of fakes.splice(0)) await fake.close();
    await api.close();
    await github.close();
  });

  async function worker() {
    const connected = await connectPushWorker(api.app);
    fakes.push(connected);
    return connected;
  }

  it('lists a task that has a pull request and no session', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    const row = await pushAndOpen(api, fake, task.id, commit('a'));
    // Sessions live in memory only: after a restart the task has none.
    await api.restart();
    fakes.splice(0);
    const since = query<{ updatedAt: string }>(
      api,
      'SELECT updatedAt FROM task_work WHERE taskId = ?',
      task.id,
    )[0]?.updatedAt;

    const { items } = await sessionList(api, task);
    expect(items).toEqual([
      {
        taskId: task.id,
        status: 'finished',
        reason: 'pull_request_open',
        message: null,
        exitCode: null,
        since,
        pullRequest: { number: row.prNumber, url: row.prUrl, state: 'open' },
        locked: true,
      },
    ]);
  });

  it('marks the list of an enabled project', async () => {
    const fake = await worker();
    const linked = await linkedTask(api, fake);
    const plain = await linkedTask(api, fake, { linked: false, relativePath: 'plain' });
    expect((await sessionList(api, linked.task)).doneByMerge).toBe(true);
    expect(Object.keys(await sessionList(api, plain.task))).toEqual(['items']);
  });

  it('stores and lists no prompt or output', async () => {
    const fake = await worker();
    // Every frame from the API, also those a helper takes.
    const frames: string[] = [];
    fake.socket.on('message', (data: Buffer) => frames.push(data.toString('utf8')));
    const linked = await linkedTask(api, fake);
    await startSession(fake, linked.task);
    const created = await createTask(api, linked.task, {
      title: 'Secret task',
      description: 'Use SECRET-TEXT here.',
    });
    expect((await moveTask(api, created, 'working')).statusCode).toBe(200);
    const runId = await startSession(fake, created);
    fake.send({
      type: 'session.output',
      payload: { sessionId: created.id, runId, data: 'The agent printed SECRET-TEXT.' },
    });
    await pushAndOpen(api, fake, created.id, commit('b'));
    endSession(fake, created, runId);
    await handled(fake);

    const rows = query<Record<string, unknown>>(api, 'SELECT * FROM task_work');
    expect(rows.map((row) => row.taskId)).toContain(created.id);
    expect(JSON.stringify(rows)).not.toContain('SECRET-TEXT');
    expect(api.logLines.join('\n')).not.toContain('SECRET-TEXT');
    const list = await sessionList(api, created);
    expect(list.items.map((item) => item.taskId)).toContain(created.id);
    expect(JSON.stringify(list)).not.toContain('SECRET-TEXT');
    // Only the session start carries the prompt to the Worker; no push does.
    const pushes = frames.filter((frame) => frame.includes('"type":"repository.push"'));
    expect(pushes.length).toBeGreaterThan(0);
    expect(pushes.join('\n')).not.toContain('SECRET-TEXT');
    expect(frames.filter((frame) => frame.includes('SECRET-TEXT'))).toHaveLength(1);
    expect(frames.find((frame) => frame.includes('SECRET-TEXT'))).toContain('"session.start"');
  });

  it('tells the Board each change of the push and the pull request', async () => {
    const fake = await worker();
    const { task } = await linkedTask(api, fake);
    const runId = await startSession(fake, task);
    endSession(fake, task, runId);
    await handled(fake);
    const board = await boardSocket(api, task);
    const reasons = () => board.messages.map((message) => message.reason);
    try {
      await until(() => reasons().includes('exited'), 'The first snapshot');
      reportWork(fake, task.id, commit('a'));
      const push = await nextPush(fake);
      await until(() => reasons().includes('pushing'), 'Pushing');
      pushResult(fake, push.commandId, { status: 'failed', code: 'push_rejected' });
      await until(() => reasons().includes('push_failed'), 'The failure');
      expect(board.messages.at(-1)).toMatchObject({ status: 'problem', message: 'push_rejected' });
      api.advance(60_000);
      api.tick();
      const retry = await nextPush(fake);
      pushResult(fake, retry.commandId, { status: 'succeeded', head: commit('a') });
      await until(() => reasons().includes('pull_request_open'), 'The open pull request');
      expect(board.messages.at(-1)).toMatchObject({ status: 'finished', state: 'exited' });
    } finally {
      board.close();
    }
  });
});
