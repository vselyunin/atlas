// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { makeProjectFixture, makeVersionFixture } from '@atlas/contracts';
import { App } from '../src/App';
import { readSelection } from '../src/lib/selection';

// The Board opens on the project and version it last showed in this browser.

const projects = [
  makeProjectFixture({ id: 'p1', name: 'First project' }),
  makeProjectFixture({ id: 'p2', name: 'Second project' }),
];
const versions: Record<string, ReturnType<typeof makeVersionFixture>[]> = {
  p1: [
    makeVersionFixture({ id: 'p1-a', projectId: 'p1', name: 'v0.1' }),
    makeVersionFixture({ id: 'p1-b', projectId: 'p1', name: 'v0.2' }),
  ],
  p2: [
    makeVersionFixture({ id: 'p2-a', projectId: 'p2', name: 'v1.0' }),
    makeVersionFixture({ id: 'p2-b', projectId: 'p2', name: 'v2.0' }),
  ],
};

function respond(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string) => {
      const path = input.replace('/api/v1', '');
      if (path === '/projects') return Promise.resolve(respond({ items: projects }));
      const project = /^\/projects\/(p\d)\/versions$/.exec(path)?.[1];
      if (project) return Promise.resolve(respond({ items: versions[project] }));
      if (path.endsWith('/tasks')) return Promise.resolve(respond({ items: [] }));
      if (path.endsWith('/sessions')) return Promise.resolve(respond({ items: [] }));
      if (path === '/workers') return Promise.resolve(respond({ items: [] }));
      return Promise.resolve(
        respond({ error: { code: 'not_found', message: 'API said not_found' } }, 404),
      );
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function open() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
}
const shown = (label: 'Project' | 'Version') => screen.getByRole('button', { name: label });
async function choose(label: 'Project' | 'Version', name: string) {
  const user = userEvent.setup();
  await user.click(shown(label));
  await user.click(await screen.findByRole('menuitemradio', { name }));
}

it('opens on the first project when nothing is saved', async () => {
  open();
  await waitFor(() => expect(shown('Project').textContent).toBe('First project'));
  await waitFor(() => expect(shown('Version').textContent).toBe('v0.1'));
});

it('opens on the project and version chosen before a reload', async () => {
  const first = open();
  await waitFor(() => expect(shown('Project').textContent).toBe('First project'));
  await choose('Project', 'Second project');
  await waitFor(() => expect(shown('Version').textContent).toBe('v1.0'));
  await choose('Version', 'v2.0');
  expect(readSelection()).toEqual({ projectId: 'p2', versions: { p2: 'p2-b' } });

  first.unmount();
  open();
  await waitFor(() => expect(shown('Project').textContent).toBe('Second project'));
  await waitFor(() => expect(shown('Version').textContent).toBe('v2.0'));
});

it('returns to the version last shown in each project', async () => {
  open();
  await waitFor(() => expect(shown('Version').textContent).toBe('v0.1'));
  await choose('Version', 'v0.2');
  await choose('Project', 'Second project');
  await waitFor(() => expect(shown('Version').textContent).toBe('v1.0'));
  await choose('Project', 'First project');
  await waitFor(() => expect(shown('Version').textContent).toBe('v0.2'));
});

it('falls back to the first project when the saved one is gone', async () => {
  localStorage.setItem(
    'atlas.selection',
    JSON.stringify({ projectId: 'deleted', versions: { deleted: 'x', p1: 'also-deleted' } }),
  );
  open();
  await waitFor(() => expect(shown('Project').textContent).toBe('First project'));
  await waitFor(() => expect(shown('Version').textContent).toBe('v0.1'));
});

it.each(['not json', '[]', '{"projectId":7,"versions":{"p1":3}}', '"p2"'])(
  'ignores a saved value that is not a selection: %s',
  async (stored) => {
    localStorage.setItem('atlas.selection', stored);
    expect(readSelection()).toEqual({ projectId: '', versions: {} });
    open();
    await waitFor(() => expect(shown('Project').textContent).toBe('First project'));
  },
);

it('keeps working when browser storage is blocked', async () => {
  vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
    throw new Error('blocked');
  });
  open();
  await waitFor(() => expect(shown('Project').textContent).toBe('First project'));
  await choose('Project', 'Second project');
  await waitFor(() => expect(shown('Project').textContent).toBe('Second project'));
  vi.restoreAllMocks();
});
