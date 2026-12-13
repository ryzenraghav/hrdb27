import Fastify, { type FastifyPluginAsync } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { GoogleIdTokenVerifier, type GoogleVerifier } from './auth/google.js';
import { registerAuthContext } from './auth/requestContext.js';
import { PgSessionStore, type SessionStore } from './auth/sessionStore.js';
import type { AppConfig } from './config/env.js';
import { createLoginPool, createPool, type DbPool } from './db/pool.js';
import { buildLoggerOptions } from './lib/logger.js';
import { registerAuth } from './plugins/auth.js';
import { registerAuthz } from './plugins/authz.js';
import { registerDatabase } from './plugins/db.js';
import { registerConnectionDraining } from './plugins/draining.js';
import { registerErrorHandling } from './plugins/errors.js';
import { registerApiDocs } from './plugins/swagger.js';
import { apiRoutes } from './modules/api.routes.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import { pgProfileLoader, type ProfileLoader } from './modules/auth/profile.js';
import { healthRoutes } from './modules/health/health.routes.js';

/** A route as registered (method and full URL), recorded so tests can prove every route is documented. */
export interface RegisteredRoute {
  readonly method: string;
  readonly url: string;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** Every route registered on this app, in registration order (read-only snapshot). */
    registeredRoutes(): readonly RegisteredRoute[];
    /** Stage 7: the sign-in-only pool (login role), or null when LOGIN_DATABASE_URL is not set. */
    loginDb: DbPool | null;
  }
}

export interface BuildAppOptions {
  config: AppConfig;
  /** Tests may pass their own pool (or a stub); otherwise one is created from config.db. */
  pool?: DbPool;
  /** Tests may pass their own sign-in pool (or null); otherwise one is created from config.db.login. */
  loginPool?: DbPool | null;
  /**
   * Test-only: extra plugins registered after the built-in routes, before the app is ready.
   * Production code (server.ts) never passes this.
   */
  extraPlugins?: FastifyPluginAsync[];
  /** Test seams. Production uses the hrdb_auth functions, Google's keys and the users table. */
  sessionStore?: SessionStore;
  googleVerifier?: GoogleVerifier | null;
  profileLoader?: ProfileLoader;
}

/**
 * Builds the Fastify app without listening, so tests can use app.inject(). Does not touch the
 * database: the pool connects lazily. server.ts runs the startup role check before listening.
 */
/** Stage 8.1: Fastify's trustProxy for TRUST_PROXY (only a proxy on this machine is believed). */
export function trustProxyOption(config: Pick<AppConfig, 'trustProxy'>): string[] | false {
  return config.trustProxy === 'loopback' ? ['127.0.0.1', '::1'] : false;
}

export async function buildApp({
  config,
  pool,
  loginPool,
  extraPlugins = [],
  sessionStore,
  googleVerifier,
  profileLoader,
}: BuildAppOptions) {
  const app = Fastify({
    logger: buildLoggerOptions(config),
    // Stage 8.1: only a proxy on this machine may set the client address (TRUST_PROXY=loopback).
    trustProxy: trustProxyOption(config),
    bodyLimit: 1_048_576,
    requestTimeout: 30_000,
    return503OnClosing: true,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  const routeTable: RegisteredRoute[] = [];
  app.addHook('onRoute', (route) => {
    for (const method of [route.method].flat()) routeTable.push(Object.freeze({ method, url: route.url }));
  });
  app.decorate('registeredRoutes', () => [...routeTable]);

  registerErrorHandling(app);
  // Stage 8: API and sign-in responses carry personal data or session state: no browser, proxy or
  // CDN (for example a hosting provider's rewrite proxy) may store them.
  app.addHook('onSend', async (request, reply, payload) => {
    const path = request.url.split('?')[0] ?? '';
    if ((path.startsWith('/api/') || path.startsWith('/auth/') || path === '/api' || path === '/auth')
        && !reply.hasHeader('cache-control')) {
      reply.header('cache-control', 'no-store');
    }
    return payload;
  });
  registerConnectionDraining(app);
  registerAuthContext(app);
  registerDatabase(app, pool ?? createPool(config.db, app.log));
  registerAuthz(app);

  const signInPool =
    loginPool !== undefined ? loginPool : config.db.login === null ? null : createLoginPool(config.db, config.db.login, app.log);
  app.decorate('loginDb', signInPool);
  if (signInPool !== null) {
    app.addHook('onClose', async () => {
      await signInPool.end();
    });
  }

  const store = sessionStore ?? new PgSessionStore(app.db, signInPool);
  await registerAuth(app, { auth: config.auth, store });

  if (config.enableApiDocs) await registerApiDocs(app, { cookieName: config.auth.cookieName });

  await app.register(healthRoutes, {
    pool: app.db,
    expected: { role: config.db.expectedRole, database: config.db.database },
  });

  await app.register(authRoutes, {
    auth: config.auth,
    store,
    verifier:
      googleVerifier !== undefined
        ? googleVerifier
        : config.auth.googleClientId === null
          ? null
          : new GoogleIdTokenVerifier({ clientId: config.auth.googleClientId }),
    loadProfile: profileLoader ?? pgProfileLoader(app.db),
  });

  // Data routes live under /api (decision D1); /auth and /health stay at the root.
  await app.register(apiRoutes, { prefix: '/api' });

  for (const plugin of extraPlugins) await app.register(plugin);

  await app.ready();
  return app;
}

export type App = Awaited<ReturnType<typeof buildApp>>;
