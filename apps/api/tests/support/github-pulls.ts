import { createServer, request as httpRequest } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startGithubStandIn } from './github-stand-in.js';
import type { GithubStandIn } from './github-stand-in.js';

// Pull request routes in front of the existing GitHub stand-in. Requests for
// `/repos/:owner/:repo/pulls` and `/repos/:owner/:repo/pulls/:number` are answered here; every
// other request is forwarded unchanged.

export type StandInPull = {
  number: number;
  repository: string;
  url: string;
  state: 'open' | 'closed';
  merged: boolean;
  title: string;
  body: string;
  head: string;
  base: string;
};

// A pull request call as it arrived. The token is never recorded.
export type PullsRequest = { method: string; path: string; body: unknown };

export type PullsControl = {
  list(): StandInPull[];
  // The pull request is closed and merged.
  merge(number: number): void;
  close(number: number): void;
  // Later reads answer 404.
  remove(number: number): void;
  // The next pull request call answers with this status and nothing else happens.
  failNext(status: number): void;
  requests: PullsRequest[];
};

const API_PREFIX = '/api';
const PULLS_ROUTE = /^\/repos\/([^/]+)\/([^/]+)\/pulls(?:\/(\d+))?$/;

export async function startGithubWithPulls(): Promise<GithubStandIn & { pulls: PullsControl }> {
  const inner = await startGithubStandIn();
  const innerOrigin = new URL(inner.webUrl);
  const pulls: StandInPull[] = [];
  const requests: PullsRequest[] = [];
  const failures: number[] = [];
  let nextNumber = 1;
  let origin = '';

  function send(response: ServerResponse, status: number, body?: unknown) {
    response.writeHead(status, body === undefined ? {} : { 'content-type': 'application/json' });
    response.end(body === undefined ? undefined : JSON.stringify(body));
  }

  function find(number: number): StandInPull | undefined {
    return pulls.find((pull) => pull.number === number);
  }

  function pullBody(pull: StandInPull) {
    return {
      number: pull.number,
      html_url: pull.url,
      state: pull.state,
      merged: pull.merged,
      title: pull.title,
      body: pull.body,
      head: { ref: pull.head },
      base: { ref: pull.base },
    };
  }

  function sameBranch(left: string, right: string): boolean {
    const branch = (value: string) => value.slice(value.indexOf(':') + 1);
    return branch(left) === branch(right);
  }

  function answer(
    method: string,
    url: URL,
    body: unknown,
    authorization: string | null,
    response: ServerResponse,
  ) {
    const path = url.pathname.slice(API_PREFIX.length);
    const match = PULLS_ROUTE.exec(path) as RegExpExecArray;
    const fullName = `${match[1]}/${match[2]}`;
    const number = match[3] === undefined ? undefined : Number(match[3]);
    requests.push({ method, path, body });

    const failure = failures.shift();
    if (failure !== undefined) return send(response, failure, { message: 'Failed' });

    const bearer = /^(?:Bearer|token) (.+)$/.exec(authorization ?? '')?.[1];
    const token = bearer ? inner.state.installationTokens.get(bearer) : undefined;
    if (!token || Date.parse(token.expiresAt) <= Date.now()) {
      return send(response, 401, { message: 'Bad credentials' });
    }
    const repository = inner.state.repositories.find(
      (candidate) => candidate.fullName.toLowerCase() === fullName.toLowerCase(),
    );
    if (!repository) return send(response, 404, { message: 'Not Found' });
    if (
      repository.installationId !== token.installationId ||
      (token.repositoryIds !== null && !token.repositoryIds.includes(repository.id))
    ) {
      return send(response, 403, { message: 'Resource not accessible by integration' });
    }
    const level = token.permissions.pull_requests;
    const allowed = method === 'POST' ? level === 'write' : level === 'read' || level === 'write';
    if (!allowed) return send(response, 403, { message: 'Resource not accessible by integration' });

    const repositoryPulls = pulls.filter(
      (pull) => pull.repository.toLowerCase() === fullName.toLowerCase(),
    );

    if (method === 'GET' && number === undefined) {
      const state = url.searchParams.get('state') ?? 'open';
      const head = url.searchParams.get('head');
      return send(
        response,
        200,
        repositoryPulls
          .filter((pull) => state === 'all' || pull.state === state)
          .filter((pull) => head === null || sameBranch(pull.head, head))
          .map(pullBody),
      );
    }

    if (method === 'GET' && number !== undefined) {
      const pull = repositoryPulls.find((candidate) => candidate.number === number);
      if (!pull) return send(response, 404, { message: 'Not Found' });
      return send(response, 200, pullBody(pull));
    }

    if (method === 'POST' && number === undefined) {
      const fields = (body ?? {}) as Record<string, unknown>;
      const { title, body: text, head, base } = fields;
      if (
        typeof title !== 'string' ||
        typeof head !== 'string' ||
        typeof base !== 'string' ||
        (text !== undefined && typeof text !== 'string')
      ) {
        return send(response, 422, { message: 'Validation Failed' });
      }
      if (base !== repository.defaultBranch) {
        return send(response, 422, {
          message: 'Validation Failed',
          errors: [{ resource: 'PullRequest', field: 'base', code: 'invalid' }],
        });
      }
      if (repositoryPulls.some((pull) => pull.state === 'open' && sameBranch(pull.head, head))) {
        return send(response, 422, {
          message: 'Validation Failed',
          errors: [
            {
              resource: 'PullRequest',
              code: 'custom',
              message: `A pull request already exists for ${fullName.split('/')[0]}:${head}.`,
            },
          ],
        });
      }
      const pull: StandInPull = {
        number: nextNumber,
        repository: repository.fullName,
        url: `${inner.webUrl}/${repository.fullName}/pull/${nextNumber}`,
        state: 'open',
        merged: false,
        title,
        body: text ?? '',
        head,
        base,
      };
      nextNumber += 1;
      pulls.push(pull);
      return send(response, 201, pullBody(pull));
    }

    return send(response, 404, { message: 'Not Found' });
  }

  function forward(request: IncomingMessage, response: ServerResponse, chunks: Buffer[]) {
    const upstream = httpRequest(
      {
        host: innerOrigin.hostname,
        port: innerOrigin.port,
        method: request.method,
        path: request.url,
        headers: { ...request.headers, host: innerOrigin.host },
      },
      (reply) => {
        response.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(response);
      },
    );
    upstream.on('error', () => {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
    upstream.end(Buffer.concat(chunks));
  }

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const url = new URL(request.url ?? '/', origin);
      const inApi = url.pathname.startsWith(`${API_PREFIX}/`);
      if (!inApi || !PULLS_ROUTE.test(url.pathname.slice(API_PREFIX.length))) {
        return forward(request, response, chunks);
      }
      const text = Buffer.concat(chunks).toString();
      let body: unknown = undefined;
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }
      answer(request.method ?? 'GET', url, body, request.headers.authorization ?? null, response);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const control: PullsControl = {
    list: () => pulls.map((pull) => ({ ...pull })),
    merge(number) {
      const pull = find(number);
      if (pull) Object.assign(pull, { state: 'closed', merged: true });
    },
    close(number) {
      const pull = find(number);
      if (pull) pull.state = 'closed';
    },
    remove(number) {
      const index = pulls.findIndex((pull) => pull.number === number);
      if (index !== -1) pulls.splice(index, 1);
    },
    failNext(status) {
      failures.push(status);
    },
    requests,
  };

  let closed: Promise<void> | undefined;
  return {
    ...inner,
    apiUrl: `${origin}${API_PREFIX}`,
    pulls: control,
    close() {
      closed ??= new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }).then(() => inner.close());
      return closed;
    },
  };
}
