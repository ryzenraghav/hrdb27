import type { FastifyInstance } from 'fastify';

/**
 * Connection draining for graceful shutdown.
 *
 * app.close() stops accepting connections and closes keep-alive sockets that are idle at that
 * moment. A socket that is busy then (an in-flight request) would otherwise be kept alive after
 * its response, and the server would wait on it until the shutdown timeout forced an exit.
 * Once shutdown starts, every response therefore carries "Connection: close", so each socket
 * ends as soon as its last response has been sent.
 */
export function registerConnectionDraining(app: FastifyInstance): void {
  let closing = false;
  app.addHook('preClose', async () => {
    closing = true;
  });
  app.addHook('onSend', async (_request, reply) => {
    if (closing) reply.header('connection', 'close');
  });
}
