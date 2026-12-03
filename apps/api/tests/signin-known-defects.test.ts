import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { BOARD_ORIGIN, buildAuthApp, signIn } from './support/auth-app.js';
import { startGithubStandIn } from './support/github-stand-in.js';
import type { GithubStandIn } from './support/github-stand-in.js';

// Sign-in defects that were known and left open when sign-in merged.

const START = '/api/v1/auth/github/start';
const CALLBACK = '/api/v1/auth/github/callback';
const SIGNIN_COOKIE = 'atlas_signin';
const SESSION_COOKIE = 'atlas_session';
const OWNER = { id: 101, login: 'the-owner' };

type Api = Awaited<ReturnType<typeof buildAuthApp>>;

let github: GithubStandIn;
let api: Api | undefined;
let logLines: string[];

beforeAll(async () => {
  github = await startGithubStandIn();
});
afterAll(async () => {
  await github.close();
});
afterEach(async () => {
  await api?.close();
  api = undefined;
});

async function build(): Promise<Api> {
  Object.assign(github.state, { users: {}, authorizeCode: null, failWith: null, requests: [] });
  logLines = [];
  api = await buildAuthApp(
    { logStream: { write: (line: string) => void logLines.push(line) } },
    {
      github,
      prepare: ({ appFile }) =>
        writeFileSync(appFile, JSON.stringify(github.secrets), { mode: 0o600 }),
    },
  );
  return api;
}

// What a browser sends for a link clicked on the Board, or an address typed by the person.
const FROM_THE_BOARD = {
  'sec-fetch-site': 'same-origin',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'document',
};

const MARK_COOKIE = 'atlas_setup_mark';

// Trades the owner code printed at start for a setup mark, as the sign-in page does.
async function setupMark(target: Api) {
  const response = await target.app.inject({
    method: 'POST',
    url: '/api/v1/setup/owner-code',
    payload: { code: target.ownerCodes[0] ?? '' },
  });
  const mark = response.cookies.find((entry) => entry.name === MARK_COOKIE)?.value;
  if (!mark) throw new Error('No setup mark');
  return mark;
}

async function start(
  target: Api,
  headers: Record<string, string>,
  cookies: Record<string, string> = {},
) {
  const response = await target.app.inject({ url: START, headers, cookies });
  return {
    response,
    location: String(response.headers.location),
    cookie: response.cookies.find((entry) => entry.name === SIGNIN_COOKIE)?.value,
  };
}

describe('a sign-in start that the person did not make', () => {
  it.each([
    ['a link on another website', { ...FROM_THE_BOARD, 'sec-fetch-site': 'cross-site' }],
    ['a page on another local port', { ...FROM_THE_BOARD, 'sec-fetch-site': 'same-site' }],
    [
      'an image on another website',
      { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' },
    ],
    ['a script request from the Board', { ...FROM_THE_BOARD, 'sec-fetch-mode': 'cors' }],
    ['a frame on the Board', { ...FROM_THE_BOARD, 'sec-fetch-dest': 'iframe' }],
  ])('leads to the Board and starts nothing: %s', async (_name, headers) => {
    const target = await build();
    const started = await start(target, headers);
    expect(started.response.statusCode).toBe(303);
    expect(started.location).toBe(`${BOARD_ORIGIN}/`);
    expect(started.cookie).toBeUndefined();
    expect(started.response.headers['cache-control']).toBe('no-store');
  });

  it.each([
    ['a link on the Board', FROM_THE_BOARD],
    ['an address the person typed', { ...FROM_THE_BOARD, 'sec-fetch-site': 'none' }],
    ['a client that sends no such headers', {}],
  ])('still starts for %s', async (_name, headers) => {
    const target = await build();
    const started = await start(target, headers);
    expect(started.response.statusCode).toBe(303);
    expect(started.location.startsWith(`${github.webUrl}/login/oauth/authorize?`)).toBe(true);
    expect(started.cookie).toBeTruthy();
  });

  it("cannot push a person's own sign-in out", async () => {
    const target = await build();
    const mark = { [MARK_COOKIE]: await setupMark(target) };
    const mine = await start(target, FROM_THE_BOARD, mark);
    // More than the number of sign-ins the API keeps pending.
    for (let index = 0; index < 150; index += 1) {
      await start(target, { ...FROM_THE_BOARD, 'sec-fetch-site': 'cross-site' });
    }
    const code = `mine-${randomBytes(6).toString('hex')}`;
    github.state.users[code] = { id: OWNER.id, login: OWNER.login, name: null, avatarUrl: null };
    const state = new URL(mine.location).searchParams.get('state') ?? '';
    const back = await target.app.inject({
      url: `${CALLBACK}?${new URLSearchParams({ code, state }).toString()}`,
      cookies: { ...mark, [SIGNIN_COOKIE]: mine.cookie ?? '' },
    });
    expect(back.cookies.find((entry) => entry.name === SESSION_COOKIE)?.value).toBeTruthy();
  });
});

describe('an address under /api/v1 that is no route', () => {
  it.each(['GET', 'POST', 'DELETE'] as const)('answers not found to %s', async (method) => {
    const target = await build();
    const response = await target.app.inject({
      method,
      url: '/api/v1/no-such-thing',
      headers: { origin: BOARD_ORIGIN },
      ...(method === 'GET' ? {} : { payload: {} }),
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Unknown route' } });
  });

  it('answers the same with a session, and a real route still asks for sign-in', async () => {
    const target = await build();
    const cookie = await signIn(target.app, OWNER, { [MARK_COOKIE]: await setupMark(target) });
    const signedIn = await target.app.inject({
      url: '/api/v1/no-such-thing',
      headers: { cookie },
    });
    expect(signedIn.statusCode).toBe(404);
    const guarded = await target.app.inject({ url: '/api/v1/projects' });
    expect(guarded.statusCode).toBe(401);
    expect(guarded.json()).toMatchObject({ error: { code: 'sign_in_required' } });
  });
});

describe('an App file that becomes unreadable while the API runs', () => {
  it.each([
    ['is no JSON', 'not json'],
    ['lacks its fields', JSON.stringify({ appId: 1 })],
  ])('is explained when it %s', async (_name, content) => {
    const target = await build();
    writeFileSync(target.appFile, content);
    const response = await target.app.inject({ url: '/api/v1/auth/state' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: {
        code: 'app_file_unreadable',
        message:
          'Atlas cannot read its GitHub App file. Check the file on the machine that runs the API',
      },
    });
    // The path goes to the log of that machine and not to the browser.
    expect(response.body).not.toContain(target.appFile);
    const logged = logLines.filter((line) => line.includes('GitHub App file unreadable'));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain(target.appFile);
    expect(logLines.join('')).not.toContain(content);
  });
});
