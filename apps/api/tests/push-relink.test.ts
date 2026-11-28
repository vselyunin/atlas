import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { REPOSITORY, resetStandIn } from './support/clone-api.js';
import type { FakeWorker } from './support/fake-worker.js';
import { startGithubStandIn } from './support/github-stand-in.js';
import type { GithubStandIn } from './support/github-stand-in.js';
import {
  commit,
  connectPushWorker,
  linkedTask,
  nextPush,
  reportWork,
  startPushApi,
} from './support/push-api.js';
import type { PushApi } from './support/push-api.js';

const OTHER = { ...REPOSITORY, id: 502, fullName: 'octo-org/other' };

let github: GithubStandIn;
let api: PushApi;
const fakes: FakeWorker[] = [];

beforeAll(async () => {
  github = await startGithubStandIn();
});
afterAll(async () => {
  await github.close();
});
beforeEach(async () => {
  resetStandIn(github);
  github.state.repositories.push({ ...OTHER });
  api = await startPushApi(github);
}, 30_000);
afterEach(async () => {
  for (const fake of fakes.splice(0)) await fake.close();
  await api.close();
});

describe('a push credential after a relink', { timeout: 30_000 }, () => {
  it('refuses a push sent before the project was linked to another repository', async () => {
    const fake = await connectPushWorker(api.app);
    fakes.push(fake);
    const { projectId, task } = await linkedTask(api, fake);
    reportWork(fake, task.id, commit('a'));
    const push = await nextPush(fake);

    const link = `/api/v1/projects/${projectId}/github-link`;
    const headers = { cookie: api.owner };
    const unlinked = await api.app.inject({ method: 'DELETE', url: link, headers, payload: {} });
    expect(unlinked.statusCode).toBe(204);
    const relinked = await api.app.inject({
      method: 'POST',
      url: link,
      headers,
      payload: { repositoryId: OTHER.id },
    });
    expect(relinked.statusCode).toBe(201);

    const minted = () =>
      github.state.requests.filter(
        (request) =>
          request.method === 'POST' &&
          request.path.endsWith('/access_tokens') &&
          JSON.stringify(request.body).includes('"contents"'),
      );
    expect(await fake.requestCredential(push.commandId)).toMatchObject({
      type: 'credential.refusal',
      payload: { code: 'repository_not_accessible' },
    });
    expect(minted()).toEqual([]);
    expect(api.logLines.join('\n')).toContain('"code":"repository_not_accessible"');
  });
});
