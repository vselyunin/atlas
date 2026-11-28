// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { makeTaskFixture } from '@atlas/contracts';
import type { SessionSummary, Task } from '@atlas/contracts';
import type * as DndCore from '@dnd-kit/core';
import { installFakeWebSocket } from './support/session-doubles';

// A card whose pull request was merged, moved out of Done by mistake, may go back: by mouse,
// keyboard and the status list alike.

const droppables = vi.hoisted(() => [] as Array<{ id: string | number; disabled?: boolean }>);
vi.mock('@dnd-kit/core', async (importOriginal) => {
  const actual = await importOriginal<typeof DndCore>();
  return {
    ...actual,
    useDroppable: (args: Parameters<typeof actual.useDroppable>[0]) => {
      droppables.push({ id: args.id, disabled: args.disabled });
      return actual.useDroppable(args);
    },
  };
});
const { BoardDnd } = await import('../src/features/board/BoardDnd');
const { TaskDetails } = await import('../src/features/tasks/TaskDetails');

beforeEach(() => {
  installFakeWebSocket();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  droppables.length = 0;
});

const summary = (state: 'open' | 'merged' | 'closed'): SessionSummary => ({
  status: state === 'merged' ? 'finished' : 'needs_input',
  reason: state === 'merged' ? 'pull_request_merged' : 'pull_request_closed',
  message: null,
  exitCode: null,
  since: null,
  pullRequest: { number: 7, url: 'https://github.com/octo-org/repo/pull/7', state },
});
const merged = makeTaskFixture({ id: 'task:merged', title: 'Merged work', status: 'working' });
const closed = makeTaskFixture({ id: 'task:closed', title: 'Closed work', status: 'working' });
const sessions = new Map([
  [merged.id, summary('merged')],
  [closed.id, summary('closed')],
]);

function board(tasks: Task[]) {
  const onMove = vi.fn();
  render(
    <BoardDnd
      tasks={tasks}
      workers={[]}
      onOpen={vi.fn()}
      onCreate={vi.fn()}
      onMove={onMove}
      disabled={false}
      sessions={sessions}
      doneByMerge
    />,
  );
  return onMove;
}
const doneDisabled = () => droppables.filter((item) => item.id === 'column:done').at(-1)?.disabled;

async function pickUp(title: string) {
  screen.getByRole('button', { name: title }).focus();
  await userEvent.keyboard(' ');
}

describe('the board', () => {
  it('opens Done as a drop column while a merged card is held', async () => {
    board([merged]);
    expect(doneDisabled()).toBe(true);
    await pickUp('Merged work');
    expect(doneDisabled()).toBe(false);
  });

  it('keeps Done closed while a card without a merge is held', async () => {
    board([closed]);
    await pickUp('Closed work');
    expect(doneDisabled()).toBe(true);
  });

  it('moves a merged card into Done by keyboard', async () => {
    const onMove = board([merged]);
    await pickUp('Merged work');
    await userEvent.keyboard('{ArrowRight} ');
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onMove.mock.calls[0]?.[1]).toBe('done');
  });

  it('does not move a card without a merge into Done by keyboard', async () => {
    const onMove = board([closed]);
    await pickUp('Closed work');
    await userEvent.keyboard('{ArrowRight} ');
    expect(onMove).not.toHaveBeenCalled();
  });
});

describe('the task panel', () => {
  function values(task: Task) {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TaskDetails
          task={task}
          workers={[]}
          versions={[]}
          onClose={vi.fn()}
          onMove={vi.fn()}
          moving={false}
          summary={sessions.get(task.id)}
          doneByMerge
        />
      </QueryClientProvider>,
    );
    const select = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Status' });
    return Array.from(select.options).map((option) => option.value);
  }

  it('offers Done for a merged task', () => {
    expect(values(merged)).toContain('done');
  });

  it('does not offer Done for a task without a merge', () => {
    expect(values(closed)).not.toContain('done');
  });
});
