import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/client.js';
import { projects, tasks, versions } from '../src/db/schema.js';
import { TaskWorkStore } from '../src/pulls/store.js';

const STAMP = '2026-11-28T10:00:00.000Z';

let database: ReturnType<typeof openDatabase>;
let store: TaskWorkStore;
beforeEach(() => {
  database = openDatabase(':memory:', () => STAMP);
  store = new TaskWorkStore({ db: database.db, now: () => STAMP });
  for (const projectId of ['p1', 'p2']) {
    database.db
      .insert(projects)
      .values({
        id: projectId,
        name: projectId,
        repository: { mode: 'existing', gitUrl: 'https://example.test/repo.git' },
        state: 'ready',
        operationId: null,
        createdAt: STAMP,
        updatedAt: STAMP,
      })
      .run();
    database.db
      .insert(versions)
      .values({ id: `${projectId}-v`, projectId, name: 'v1', createdAt: STAMP })
      .run();
  }
  for (const [projectId, id] of [
    ['p1', 't1'],
    ['p1', 't2'],
    ['p2', 't3'],
  ] as const) {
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
});
afterEach(() => {
  database.close();
});

describe('pending pushes in the task work store', () => {
  it('lists the rows with a push pending in every project', () => {
    store.upsert('t1', 7, { pendingCommandId: 'c1' });
    store.upsert('t2', 7, { reportedHead: 'a'.repeat(40), reportedAhead: 1 });
    store.upsert('t3', 8, { pendingCommandId: 'c3' });
    expect(
      store
        .pending()
        .map((row) => row.taskId)
        .sort(),
    ).toEqual(['t1', 't3']);
    store.upsert('t1', 7, { pendingCommandId: null });
    expect(store.pending().map((row) => row.taskId)).toEqual(['t3']);
  });
});
