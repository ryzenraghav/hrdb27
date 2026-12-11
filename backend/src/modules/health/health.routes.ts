import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { DbPool } from '../../db/pool.js';
import { checkDatabase, type ReadinessExpectations } from './health.service.js';

export interface HealthRoutesOptions {
  pool: DbPool;
  expected: ReadinessExpectations;
}

const LivenessResponse = z
  .object({
    status: z.literal('ok'),
    uptimeSeconds: z.number().nonnegative(),
  })
  .meta({ id: 'Liveness' });

const DatabaseCheckSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('up'), latencyMs: z.number().nonnegative() }),
  z.object({
    status: z.literal('down'),
    reason: z.enum(['unreachable', 'query_failed', 'wrong_database', 'unsafe_role']),
  }),
]);

const ReadinessResponse = z
  .object({
    status: z.enum(['ready', 'not_ready']),
    checks: z.object({ database: DatabaseCheckSchema }),
  })
  .meta({ id: 'Readiness' });

/**
 * GET /health        liveness: the process is up and serving. Never touches the database.
 * GET /health/ready  readiness: a real round trip to hrdb27 as hrdb_app. 200 when usable, 503 when not.
 * Both are unauthenticated and return no versions, host names, role names or error text.
 */
export const healthRoutes: FastifyPluginAsyncZod<HealthRoutesOptions> = async (app, opts) => {
  app.addHook('onSend', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
  });

  app.get(
    '/health',
    {
      schema: {
        tags: ['health'],
        summary: 'Liveness check (no database access)',
        response: { 200: LivenessResponse },
      },
    },
    async () => ({ status: 'ok' as const, uptimeSeconds: Math.floor(process.uptime()) }),
  );

  app.get(
    '/health/ready',
    {
      schema: {
        tags: ['health'],
        summary: 'Readiness check (verifies a real connection to the database)',
        response: { 200: ReadinessResponse, 503: ReadinessResponse },
      },
    },
    async (request, reply) => {
      const database = await checkDatabase(opts.pool, opts.expected, request.log);
      if (database.status === 'up') {
        return reply.status(200).send({ status: 'ready', checks: { database } });
      }
      return reply.status(503).send({ status: 'not_ready', checks: { database } });
    },
  );
};
