import type { User } from '@atlas/contracts';
import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ApiContext } from '../db/client.js';
import { users } from '../db/schema.js';
import type { AppFile } from '../github/app-file.js';
import { ApiError } from '../http/errors.js';
import { SESSION_COOKIE } from './sessions.js';
import type { SessionStore } from './sessions.js';

// Who may call a route while sign-in is on. A route without `access` requires a session.
// - public: anyone; the route reads the session itself if it needs one.
// - setup: anyone while the database has no owner, then the owner, or, while the App file is
//   missing, a browser that entered the owner code printed at start (a reconnect).
// - worker: anyone; the Worker socket keeps its own token check.
// - owner: the owner's session.
export type RouteAccess = 'public' | 'setup' | 'worker' | 'owner';

export interface RouteListEntry {
  method: string;
  url: string;
  access: string;
}

declare module 'fastify' {
  interface FastifyContextConfig {
    access?: RouteAccess;
  }
  interface FastifyRequest {
    user: User | null;
  }
  interface FastifyInstance {
    routeList: RouteListEntry[];
  }
}

// Records every route as it is added, so tests can check each route's access.
export function trackRoutes(app: FastifyInstance) {
  app.decorate('routeList', []);
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods)
      app.routeList.push({ method, url: route.url, access: route.config?.access ?? 'session' });
  });
}

export function hasOwner({ db }: ApiContext) {
  return db.select({ id: users.id }).from(users).where(eq(users.role, 'owner')).get() !== undefined;
}

// Reads the App file: an unreadable or invalid file is an error, never "not set up".
export function appFileExists(appFile: AppFile) {
  return appFile.read() !== null;
}

export function readSessionUser(request: FastifyRequest, sessions: SessionStore) {
  const rawId = request.cookies[SESSION_COOKIE];
  return rawId ? sessions.find(rawId) : null;
}

function requireOwner(user: User | null) {
  if (!user) return new ApiError(401, 'sign_in_required', 'Sign in to continue');
  if (user.role !== 'owner')
    return new ApiError(403, 'owner_required', 'Only the owner can do this');
  return undefined;
}

// Register after the cookie and CORS plugins: cookies are parsed and preflights answered by then.
export function registerAccess(
  app: FastifyInstance,
  context: ApiContext,
  sessions: SessionStore,
  appFile: AppFile | undefined,
  // Lets a request reach a `setup` route without the owner's session while an owner exists:
  // the owner code's reconnect path, used when the App file is missing.
  reconnect: (request: FastifyRequest) => boolean = () => false,
) {
  app.decorateRequest('user', null);
  if (!appFile) return;
  app.addHook('onRequest', (request, _reply, done) => {
    // An unknown path is answered "not found", signed in or not.
    if (request.is404) return done();
    const access = request.routeOptions.config.access;
    if (access === 'public' || access === 'worker') return done();
    try {
      request.user = readSessionUser(request, sessions);
      if (access === 'setup') {
        if (!hasOwner(context) || request.user?.role === 'owner' || reconnect(request))
          return done();
        return done(requireOwner(request.user));
      }
      if (!appFileExists(appFile))
        return done(new ApiError(409, 'setup_required', 'Atlas is not set up yet'));
      if (!request.user) return done(new ApiError(401, 'sign_in_required', 'Sign in to continue'));
      if (access === 'owner') return done(requireOwner(request.user));
      done();
    } catch (error) {
      done(error instanceof Error ? error : new Error('Access check failed'));
    }
  });
}
