// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { makeTaskFixture } from '@atlas/contracts';
import type { SessionSummary, Task } from '@atlas/contracts';
import { BoardDnd } from '../src/features/board/BoardDnd';
import { TaskDetails } from '../src/features/tasks/TaskDetails';
import { installFakeWebSocket } from './support/session-doubles';

beforeEach(() => {
  installFakeWebSocket();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const summary = (overrides: Partial<SessionSummary> = {}): SessionSummary => ({
  status: 'working',
  reason: 'working',
  message: null,
  exitCode: null,
  since: null,
  ...overrides,
});
const working = makeTaskFixture({ id: 'task:working', title: 'In progress', status: 'working' });
const todo = makeTaskFixture({ id: 'task:todo', title: 'Waiting', status: 'todo' });

function board(
  tasks: Task[],
  options: { sessions?: Map<string, SessionSummary>; doneByMerge?: boolean } = {},
) {
  const onMove = vi.fn();
  render(
    <BoardDnd
      tasks={tasks}
      workers={[]}
      onOpen={vi.fn()}
      onCreate={vi.fn()}
      onMove={onMove}
      disabled={false}
      {...options}
    />,
  );
  return onMove;
}
// Space picks the card up, the arrow chooses the column, Space drops it.
async function moveRight(title: string) {
  const user = userEvent.setup();
  screen.getByRole('button', { name: title }).focus();
  await user.keyboard(' {ArrowRight} ');
}

describe('a locked card', () => {
  const locked = new Map([[working.id, summary({ locked: true })]]);

  it('does not let a locked card be picked up', async () => {
    const onMove = board([working], { sessions: locked });
    expect(screen.getByRole('button', { name: 'In progress' }).getAttribute('aria-disabled')).toBe(
      'true',
    );
    await moveRight('In progress');
    expect(onMove).not.toHaveBeenCalled();
  });

  it('lets an unlocked card move', async () => {
    const onMove = board([working], { sessions: new Map([[working.id, summary()]]) });
    expect(
      screen.getByRole('button', { name: 'In progress' }).getAttribute('aria-disabled'),
    ).toBeNull();
    await moveRight('In progress');
    expect(onMove).toHaveBeenCalledTimes(1);
  });

  it('still opens a locked card', async () => {
    const onOpen = vi.fn();
    render(
      <BoardDnd
        tasks={[working]}
        workers={[]}
        onOpen={onOpen}
        onCreate={vi.fn()}
        onMove={vi.fn()}
        disabled={false}
        sessions={locked}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'In progress' }));
    expect(onOpen).toHaveBeenCalledWith(working);
  });
});

describe('a project where only a merge reaches Done', () => {
  it('offers no Done target from Working', async () => {
    const onMove = board([working], { doneByMerge: true });
    await moveRight('In progress');
    expect(onMove).not.toHaveBeenCalled();
  });

  it('still moves a Todo card to Working', async () => {
    const onMove = board([todo], { doneByMerge: true });
    await moveRight('Waiting');
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onMove.mock.calls[0]?.[1]).toBe('working');
  });

  it('keeps Done as a target otherwise', async () => {
    const onMove = board([working]);
    await moveRight('In progress');
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onMove.mock.calls[0]?.[1]).toBe('done');
  });
});

describe('the task panel', () => {
  function panel(task: Task, props: { summary?: SessionSummary; doneByMerge?: boolean }) {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TaskDetails
          task={task}
          workers={[]}
          versions={[]}
          onClose={vi.fn()}
          onMove={vi.fn()}
          moving={false}
          {...props}
        />
      </QueryClientProvider>,
    );
    return screen.getByRole<HTMLSelectElement>('combobox', { name: 'Status' });
  }
  const values = (select: HTMLSelectElement) =>
    Array.from(select.options).map((option) => option.value);

  it("omits Done from the panel's status list", () => {
    const select = panel(todo, { doneByMerge: true });
    expect(values(select)).toEqual(['backlog', 'todo', 'working']);
  });

  it('keeps Done in the list for a task that is already there', () => {
    const select = panel(makeTaskFixture({ status: 'done' }), { doneByMerge: true });
    expect(values(select)).toEqual(['backlog', 'todo', 'working', 'done']);
  });

  it('disables the status list for a locked task', () => {
    expect(panel(working, { summary: summary({ locked: true }) }).disabled).toBe(true);
  });

  it('leaves the status list on for an unlocked task', () => {
    expect(panel(working, { summary: summary() }).disabled).toBe(false);
  });
});
