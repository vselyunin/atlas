import { describe, expect, it } from 'vitest';
import {
  ApiToWorkerMessageSchema,
  RepositoryPushResultSchema,
  SessionListResponseSchema,
  SessionReasonSchema,
  SessionSummarySchema,
  TASK_BRANCH_PATTERN,
  WorkerRegisterSchema,
  WorkerToApiMessageSchema,
  makeRepositoryPushFixture,
  makeRepositoryPushResultFixture,
  makeSessionWorkFixture,
  taskBranchName,
} from '../src/index.js';

const envelope = { protocolVersion: 1, messageId: 'message:example' };

function register(capabilities: unknown) {
  return {
    ...envelope,
    type: 'worker.register',
    payload: {
      workerId: 'atlas:example',
      name: 'Atlas',
      workspaceRoot: '/workspace',
      capabilities,
    },
  };
}

const summary = {
  status: 'finished',
  reason: 'finished',
  message: null,
  exitCode: null,
  since: null,
};

describe('Worker capabilities', () => {
  it('accepts the five-capability list', () => {
    const result = WorkerRegisterSchema.safeParse(
      register([
        'repository.init',
        'agent.session',
        'repository.clone',
        'agent.session.status',
        'repository.push',
      ]),
    );
    expect(result.success).toBe(true);
  });

  it('rejects push without session status', () => {
    const result = WorkerRegisterSchema.safeParse(
      register(['repository.init', 'agent.session', 'repository.clone', 'repository.push']),
    );
    expect(result.success).toBe(false);
  });
});

describe('session.work', () => {
  it('parses session.work from the Worker only', () => {
    const work = makeSessionWorkFixture();
    expect(WorkerToApiMessageSchema.safeParse(work).success).toBe(true);
    expect(ApiToWorkerMessageSchema.safeParse(work).success).toBe(false);
    const withHead = (payload: object) => ({ ...work, payload: { ...work.payload, ...payload } });
    expect(WorkerToApiMessageSchema.safeParse(withHead({ head: null })).success).toBe(true);
    expect(WorkerToApiMessageSchema.safeParse(withHead({ head: 'main' })).success).toBe(false);
    expect(WorkerToApiMessageSchema.safeParse(withHead({ ahead: -1 })).success).toBe(false);
    expect(WorkerToApiMessageSchema.safeParse(withHead({ ahead: 1.5 })).success).toBe(false);
  });
});

describe('repository.push', () => {
  it('parses repository.push from the API only', () => {
    const push = makeRepositoryPushFixture();
    expect(ApiToWorkerMessageSchema.parse(push)).toEqual(push);
    expect(WorkerToApiMessageSchema.safeParse(push).success).toBe(false);
    const withPayload = (payload: object) => ({
      ...push,
      payload: { ...push.payload, ...payload },
    });
    expect(ApiToWorkerMessageSchema.safeParse(withPayload({ token: 'ghs_x' })).success).toBe(false);
    expect(ApiToWorkerMessageSchema.safeParse(withPayload({ branch: 'main' })).success).toBe(false);
    expect(
      ApiToWorkerMessageSchema.safeParse(withPayload({ branch: 'atlas/task-a/../b' })).success,
    ).toBe(false);
    expect(ApiToWorkerMessageSchema.safeParse(withPayload({ lastPushedHead: null })).success).toBe(
      true,
    );
  });

  it('parses the push result from the Worker only', () => {
    const result = makeRepositoryPushResultFixture();
    expect(WorkerToApiMessageSchema.parse(result)).toEqual(result);
    expect(ApiToWorkerMessageSchema.safeParse(result).success).toBe(false);
  });
});

describe('text fields', () => {
  it('rejects text fields in session.work and the push result', () => {
    const work = makeSessionWorkFixture();
    const failed = makeRepositoryPushResultFixture({
      payload: { status: 'failed', code: 'push_rejected' },
    });
    expect(WorkerToApiMessageSchema.safeParse(failed).success).toBe(true);
    for (const field of ['message', 'files', 'diff', 'output']) {
      const extra = { [field]: 'text' };
      expect(
        WorkerToApiMessageSchema.safeParse({ ...work, payload: { ...work.payload, ...extra } })
          .success,
      ).toBe(false);
      expect(
        RepositoryPushResultSchema.safeParse({
          ...failed,
          payload: { ...failed.payload, ...extra },
        }).success,
      ).toBe(false);
    }
    expect(
      RepositoryPushResultSchema.safeParse({
        ...failed,
        payload: { status: 'failed', code: 'free text' },
      }).success,
    ).toBe(false);
  });
});

describe('taskBranchName', () => {
  it('builds the task branch name', () => {
    const id = '3f2b6c1e-0000-4000-8000-000000000001';
    expect(taskBranchName(id)).toBe(`atlas/task-${id}`);
    expect(taskBranchName('a/b c')).toBe('atlas/task-abc');
    expect(taskBranchName(id)).toMatch(TASK_BRANCH_PATTERN);
    expect(taskBranchName('a/b c')).toMatch(TASK_BRANCH_PATTERN);
  });

  it('falls back to task when nothing is left', () => {
    expect(taskBranchName('///')).toBe('atlas/task-task');
  });
});

describe('session summary', () => {
  it('keeps the summary without a pull request valid and accepts one', () => {
    expect(SessionSummarySchema.safeParse(summary).success).toBe(true);
    const pullRequest = { number: 7, url: 'https://github.com/a/b/pull/7', state: 'open' };
    expect(SessionSummarySchema.safeParse({ ...summary, pullRequest, locked: true }).success).toBe(
      true,
    );
    expect(
      SessionSummarySchema.safeParse({
        ...summary,
        pullRequest: { ...pullRequest, state: 'draft' },
      }).success,
    ).toBe(false);
    expect(SessionSummarySchema.safeParse({ ...summary, locked: false }).success).toBe(false);
    const items = [{ taskId: 'task:example', ...summary }];
    expect(SessionListResponseSchema.safeParse({ items }).success).toBe(true);
    expect(SessionListResponseSchema.safeParse({ items, doneByMerge: true }).success).toBe(true);
    expect(SessionListResponseSchema.safeParse({ items, doneByMerge: false }).success).toBe(false);
  });

  it.each([
    'pushing',
    'push_failed',
    'pull_request_failed',
    'pull_request_open',
    'pull_request_merged',
    'pull_request_closed',
    'pull_request_unreachable',
    'nothing_committed',
  ])('accepts the reason %s', (reason) => {
    expect(SessionReasonSchema.safeParse(reason).success).toBe(true);
  });
});
