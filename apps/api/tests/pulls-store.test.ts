import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/client.js';
import { projects, taskWork, tasks, versions } from '../src/db/schema.js';
import { TaskWorkStore } from '../src/pulls/store.js';

const STAMP = '2026-11-28T10:00:00.000Z';
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);

let database: ReturnType<typeof openDatabase>;
let store: TaskWorkStore;
beforeEach(() => {
  database = openDatabase(':memory:', () => STAMP);
  store = new TaskWorkStore({ db: database.db, now: () => STAMP });
});
afterEach(() => {
  database.close();
});

function addProject(id: string) {
  database.db
    .insert(projects)
    .values({
      id,
      name: id,
      repository: { mode: 'existing', gitUrl: 'https://example.test/repo.git' },
      state: 'ready',
      operationId: null,
      createdAt: STAMP,
      updatedAt: STAMP,
    })
    .run();
  database.db
    .insert(versions)
    .values({ id: `${id}-v`, projectId: id, name: 'v1', createdAt: STAMP })
    .run();
}

function addTask(projectId: string, id: string) {
  database.db
    .insert(tasks)
    .values({
      id,
      projectId,
      versionId: `${projectId}-v`,
      title: id,
      description: '',
      status: 'working',
      type: 'task',
      priority: 'medium',
      assigneeId: null,
      position: 0,
      revision: 1,
      createdAt: STAMP,
      updatedAt: STAMP,
    })
    .run();
}

describe('task work store', () => {
  it('creates the table by migration', () => {
    addProject('p1');
    addTask('p1', 't1');
    const full = {
      taskId: 't1',
      repositoryId: 7,
      reportedHead: HEAD_A,
      reportedAhead: 3,
      pushedHead: HEAD_B,
      lostHead: HEAD_A,
      pendingCommandId: 'c1',
      pendingWorkerId: 'atlas:w1',
      pendingHead: HEAD_A,
      pendingDeadline: STAMP,
      failures: 2,
      nextAttemptAt: STAMP,
      errorCode: 'push_lost' as const,
      errorAt: STAMP,
      prNumber: 12,
      prUrl: 'https://github.test/octo-org/repo/pull/12',
      prState: 'open' as const,
      prHead: HEAD_B,
      unreachableRounds: 1,
      updatedAt: STAMP,
    };
    database.db.insert(taskWork).values(full).run();
    expect(store.get('t1')).toEqual(full);
    expect(store.get('missing')).toBeUndefined();
  });

  it('creates a row with defaults and keeps unnamed columns on update', () => {
    addProject('p1');
    addTask('p1', 't1');
    expect(store.upsert('t1', 7, { reportedHead: HEAD_A })).toMatchObject({
      taskId: 't1',
      repositoryId: 7,
      reportedHead: HEAD_A,
      reportedAhead: 0,
      failures: 0,
      unreachableRounds: 0,
      pendingCommandId: null,
      updatedAt: STAMP,
    });
    const updated = store.upsert('t1', 7, { reportedAhead: 2 });
    expect(updated).toMatchObject({ reportedHead: HEAD_A, reportedAhead: 2 });
  });

  it('finds a row by its pending command', () => {
    addProject('p1');
    addTask('p1', 't1');
    addTask('p1', 't2');
    store.upsert('t1', 7, { pendingCommandId: 'c1' });
    store.upsert('t2', 7, { pendingCommandId: 'c2' });
    expect(store.byPendingCommand('c2')?.taskId).toBe('t2');
    expect(store.byPendingCommand('c3')).toBeUndefined();
  });

  it('lists pending pushes of one project only', () => {
    addProject('p1');
    addProject('p2');
    addTask('p1', 't1');
    addTask('p1', 't2');
    addTask('p2', 't3');
    store.upsert('t1', 7, { pendingCommandId: 'c1' });
    store.upsert('t2', 7, {});
    store.upsert('t3', 8, { pendingCommandId: 'c3' });
    expect(store.pendingInProject('p1').map((row) => row.taskId)).toEqual(['t1']);
    expect(store.pendingInProject('p2').map((row) => row.taskId)).toEqual(['t3']);
  });

  it('lists open pull requests', () => {
    addProject('p1');
    addTask('p1', 't1');
    addTask('p1', 't2');
    store.upsert('t1', 7, { prNumber: 1, prState: 'open' });
    store.upsert('t2', 7, { prNumber: 2, prState: 'merged' });
    expect(store.openPullRequests().map((row) => row.taskId)).toEqual(['t1']);
  });

  it('lists rows needing work', () => {
    addProject('p1');
    for (const id of ['t1', 't2', 't3', 't4', 't5']) addTask('p1', id);
    // Equal heads, pull request done.
    store.upsert('t1', 7, {
      reportedHead: HEAD_A,
      reportedAhead: 1,
      pushedHead: HEAD_A,
      prHead: HEAD_A,
    });
    // Differing heads, nothing ahead.
    store.upsert('t2', 7, {
      reportedHead: HEAD_B,
      reportedAhead: 0,
      pushedHead: HEAD_A,
      prHead: HEAD_A,
    });
    // Differing heads, two ahead.
    store.upsert('t3', 7, {
      reportedHead: HEAD_B,
      reportedAhead: 2,
      pushedHead: HEAD_A,
      prHead: HEAD_A,
    });
    // Pushed without a pull request head.
    store.upsert('t4', 7, { reportedHead: HEAD_A, reportedAhead: 1, pushedHead: HEAD_A });
    // Would need work, but a push is pending.
    store.upsert('t5', 7, {
      reportedHead: HEAD_B,
      reportedAhead: 2,
      pushedHead: HEAD_A,
      pendingCommandId: 'c5',
    });
    expect(
      store
        .needingWork()
        .map((row) => row.taskId)
        .sort(),
    ).toEqual(['t3', 't4']);
  });

  it('lists a first push that has no pushed head yet', () => {
    addProject('p1');
    addTask('p1', 't1');
    store.upsert('t1', 7, { reportedHead: HEAD_A, reportedAhead: 1 });
    expect(store.needingWork().map((row) => row.taskId)).toEqual(['t1']);
  });
});
