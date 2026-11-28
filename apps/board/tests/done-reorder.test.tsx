// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { makeTaskFixture } from '@atlas/contracts';
import type { Task } from '@atlas/contracts';
import type * as DndCore from '@dnd-kit/core';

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

afterEach(() => {
  cleanup();
  droppables.length = 0;
});

const first = makeTaskFixture({ id: 'task:1', title: 'First done', status: 'done', position: 0 });
const second = makeTaskFixture({ id: 'task:2', title: 'Second done', status: 'done', position: 1 });
const working = makeTaskFixture({ id: 'task:3', title: 'In progress', status: 'working' });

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
      doneByMerge
    />,
  );
  return onMove;
}
const doneDisabled = () => droppables.filter((item) => item.id === 'column:done').at(-1)?.disabled;

it('refuses Done as a drop column while a card from another column is held', async () => {
  board([working, first]);
  expect(doneDisabled()).toBe(true);
  screen.getByRole('button', { name: 'In progress' }).focus();
  await userEvent.keyboard(' ');
  expect(doneDisabled()).toBe(true);
});

it('keeps Done a drop column while one of its own cards is held', async () => {
  board([first, second]);
  screen.getByRole('button', { name: 'First done' }).focus();
  await userEvent.keyboard(' ');
  expect(doneDisabled()).toBe(false);
});

it('reorders a card inside Done by keyboard', async () => {
  const onMove = board([first, second]);
  screen.getByRole('button', { name: 'First done' }).focus();
  await userEvent.keyboard(' {ArrowDown} ');
  expect(onMove).toHaveBeenCalledTimes(1);
  expect(onMove.mock.calls[0]?.[1]).toBe('done');
});
