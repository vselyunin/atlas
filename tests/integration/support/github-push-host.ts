import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import type { GithubStandIn } from '../../../apps/api/tests/support/github-stand-in.js';
import { startGitServer } from '../../../apps/worker/tests/support/git-server.js';
import { remoteRef } from '../../../apps/worker/tests/support/push-remote.js';

// A Git host for end-to-end tests that also takes pushes. It is the host of
// `github-git-server.ts` written again with `git-receive-pack`: a fetch is answered for an
// installation token that the GitHub stand-in issued, has not revoked, and that is limited to
// this repository with the Contents read or write right; a push only when that right is write.
// The repositories come from the Worker tests' Git server, which sits behind this one with a
// secret of its own.

export type GitService = 'git-upload-pack' | 'git-receive-pack';

export interface PushHostRequest {
  method: string;
  repository: string;
  service: GitService;
  // `anonymous` carried no credentials, `refused` carried a token the stand-in does not accept for
  // this repository and service, `accepted` carried a valid one.
  credentials: 'anonymous' | 'refused' | 'accepted';
}

export interface PushHost {
  /** Loopback HTTP base address that the Worker's `gitHostUrl` is set to. */
  url: string;
  /** Creates a repository `owner/name` with one commit holding these files. */
  addRepository(fullName: string, files: Record<string, string>): Promise<void>;
  /** Every request, in order. Holds no token. */
  requests: PushHostRequest[];
  /** The tokens that accepted requests of this service carried, for checks against the stand-in. */
  acceptedTokens(service: GitService): string[];
  /** The commit a branch of the repository points at on the host, or null. */
  branchHead(fullName: string, branch: string): Promise<string | null>;
  close(): Promise<void>;
}

// `info/refs?service=…` names the service in its query, the other two in their path.
const REPOSITORY_PATH =
  /^\/([^/]+)\/([^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)(?:\?(.*))?$/;

function serviceOf(path: string, query: string | undefined): GitService | null {
  if (path === 'git-upload-pack' || path === 'git-receive-pack') return path;
  const named = new URLSearchParams(query ?? '').get('service');
  return named === 'git-upload-pack' || named === 'git-receive-pack' ? named : null;
}

export async function startPushHost(github: GithubStandIn): Promise<PushHost> {
  const innerToken = randomBytes(16).toString('hex');
  const inner = await startGitServer({ token: innerToken });
  const innerAddress = new URL(inner.url);
  const innerAuthorization = `Basic ${Buffer.from(`x-access-token:${innerToken}`).toString('base64')}`;
  const requests: PushHostRequest[] = [];
  const accepted: Record<GitService, Set<string>> = {
    'git-upload-pack': new Set(),
    'git-receive-pack': new Set(),
  };
  const sockets = new Set<Socket>();

  function credentialsFor(
    request: IncomingMessage,
    fullName: string,
    service: GitService,
  ): { kind: 'anonymous' | 'refused' | 'accepted'; token?: string } {
    const header = request.headers.authorization;
    if (!header) return { kind: 'anonymous' };
    const [scheme, encoded] = header.split(' ');
    if (scheme !== 'Basic' || !encoded) return { kind: 'refused' };
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    const separator = decoded.indexOf(':');
    const user = decoded.slice(0, separator);
    const token = decoded.slice(separator + 1);
    const record = github.state.installationTokens.get(token);
    const repository = github.state.repositories.find(
      (candidate) => candidate.fullName.toLowerCase() === fullName.toLowerCase(),
    );
    const rights = service === 'git-receive-pack' ? ['write'] : ['read', 'write'];
    const valid =
      user === 'x-access-token' &&
      record !== undefined &&
      repository !== undefined &&
      Date.parse(record.expiresAt) > Date.now() &&
      record.installationId === repository.installationId &&
      record.repositoryIds?.includes(repository.id) === true &&
      rights.includes(record.permissions.contents ?? '');
    return valid ? { kind: 'accepted', token } : { kind: 'refused' };
  }

  function handle(request: IncomingMessage, response: ServerResponse) {
    const match = REPOSITORY_PATH.exec(request.url ?? '');
    const service = match ? serviceOf(match[3] ?? '', match[4]) : null;
    if (!match || !service) {
      response.writeHead(404).end();
      return;
    }
    const fullName = `${match[1]}/${match[2]}`;
    const method = request.method ?? '';
    const credentials = credentialsFor(request, fullName, service);
    requests.push({ method, repository: fullName, service, credentials: credentials.kind });
    if (credentials.kind !== 'accepted') {
      response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="atlas-test"' }).end();
      return;
    }
    if (credentials.token) accepted[service].add(credentials.token);
    const upstream = httpRequest(
      {
        host: innerAddress.hostname,
        port: Number(innerAddress.port),
        method,
        path: request.url,
        headers: { ...request.headers, authorization: innerAuthorization, host: innerAddress.host },
      },
      (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
      },
    );
    upstream.on('error', () => {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
    request.pipe(upstream);
  }

  const server = createServer(handle);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');

  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    addRepository: (fullName, files) => inner.addRepository(fullName, files),
    acceptedTokens: (service) => [...accepted[service]],
    // Asks the inner server directly, so this read is not one of the recorded requests.
    branchHead: (fullName, branch) =>
      remoteRef(inner, innerToken, fullName, `refs/heads/${branch}`),
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await inner.close();
    },
  };
}
