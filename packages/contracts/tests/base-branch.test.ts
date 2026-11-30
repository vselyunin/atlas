import { describe, expect, it } from 'vitest';
import {
  RepositoryPushSchema,
  SessionStartPayloadSchema,
  isBaseBranchName,
  makeRepositoryPushFixture,
} from '../src/index.js';

const start = {
  sessionId: 'task-1',
  runId: 'run-1',
  projectId: 'project-1',
  relativePath: 'repo',
  prompt: '',
  cols: 80,
  rows: 24,
};

describe('the base branch name', () => {
  it.each(['main', 'master', 'trunk', 'release/1.2', 'dev_2', 'a'])('accepts %s', (name) => {
    expect(isBaseBranchName(name)).toBe(true);
  });

  it.each([
    '',
    '-main',
    '.hidden',
    '/main',
    'main/',
    'main.',
    'a..b',
    'a//b',
    'a/.b',
    'main.lock',
    'a.lock/b',
    'two words',
    'tab\tname',
    'a~1',
    'a^',
    'a:b',
    'a@{1}',
    'né',
    'atlas/task-1',
    'Atlas/task-1',
    'HEAD',
    'x'.repeat(201),
  ])('refuses %j', (name) => {
    expect(isBaseBranchName(name)).toBe(false);
  });

  it('is optional in a session start and checked when present', () => {
    expect(SessionStartPayloadSchema.safeParse(start).success).toBe(true);
    expect(SessionStartPayloadSchema.safeParse({ ...start, baseBranch: 'main' }).success).toBe(
      true,
    );
    expect(SessionStartPayloadSchema.safeParse({ ...start, baseBranch: '--force' }).success).toBe(
      false,
    );
  });

  it('is optional in a push and checked when present', () => {
    const push = makeRepositoryPushFixture();
    expect(push.payload).not.toHaveProperty('baseBranch');
    const withBase = (baseBranch: string) =>
      RepositoryPushSchema.safeParse({ ...push, payload: { ...push.payload, baseBranch } });
    expect(withBase('main').success).toBe(true);
    expect(withBase('atlas/task-1').success).toBe(false);
  });
});
