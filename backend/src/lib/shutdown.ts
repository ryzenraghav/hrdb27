import type { FastifyBaseLogger } from 'fastify';

interface Closable {
  close(): Promise<unknown>;
}

export interface ShutdownOptions {
  app: Closable;
  log: FastifyBaseLogger;
  timeoutMs: number;
  /** Injected for tests; defaults to process.exit. */
  exit?: (code: number) => void;
}

/**
 * Returns an idempotent shutdown function. On the first call it:
 *  1. stops accepting connections and waits for in-flight requests (app.close()),
 *  2. which then closes the database pool (onClose hook in plugins/db.ts),
 *  3. and exits 0, or 1 if closing failed.
 * If closing takes longer than timeoutMs, it exits 1 so a hung request cannot block shutdown.
 * Later calls return the same promise.
 */
export function createShutdown({ app, log, timeoutMs, exit = process.exit }: ShutdownOptions) {
  let running: Promise<void> | undefined;

  return (reason: string): Promise<void> => {
    running ??= (async () => {
      log.info({ reason }, 'shutting down');
      const timer = setTimeout(() => {
        log.error({ timeoutMs }, 'shutdown timed out; forcing exit');
        exit(1);
      }, timeoutMs);
      timer.unref();
      try {
        await app.close();
        log.info('shutdown complete');
        clearTimeout(timer);
        exit(0);
      } catch (err) {
        clearTimeout(timer);
        log.error({ err }, 'error during shutdown');
        exit(1);
      }
    })();
    return running;
  };
}
