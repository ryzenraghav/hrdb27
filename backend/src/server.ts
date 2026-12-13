import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildApp } from './app.js';
import { ConfigError, loadConfig } from './config/env.js';
import { assertSafeRole } from './db/roleGuard.js';
import { createShutdown } from './lib/shutdown.js';

// backend/.env (one level above src/ and dist/). Holds settings only, never the database password.
// Variables already set in the environment win over the file.
const envFile = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }

  const app = await buildApp({ config });
  const closeApp = createShutdown({ app, log: app.log, timeoutMs: config.shutdownTimeoutMs });

  // Housekeeping: delete sessions that ended more than 7 days ago, hourly.
  const cleanup = setInterval(() => {
    app.sessionStore
      .cleanup()
      .then((deleted) => {
        if (deleted > 0) app.log.info({ deleted }, 'expired sessions cleaned up');
      })
      .catch((err: unknown) => app.log.warn({ err }, 'session cleanup failed'));
  }, 60 * 60 * 1000);
  cleanup.unref();
  const shutdown: typeof closeApp = (reason) => {
    clearInterval(cleanup);
    return closeApp(reason);
  };

  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
  if (process.platform === 'win32') signals.push('SIGBREAK');
  for (const signal of signals) process.once(signal, () => void shutdown(signal));

  process.on('unhandledRejection', (reason) => {
    app.log.fatal({ err: reason }, 'unhandled promise rejection');
    void shutdown('unhandledRejection');
  });
  process.on('uncaughtException', (err) => {
    app.log.fatal({ err }, 'uncaught exception');
    void shutdown('uncaughtException');
  });

  // Refuse to serve unless the pool really is the restricted role on the expected database.
  try {
    const facts = await assertSafeRole(app.db, config.db.expectedRole);
    app.log.info(
      { role: facts.currentUser, database: config.db.database, host: config.db.host, port: config.db.port },
      'database connection verified (restricted role, row security on)',
    );
    // Stage 7: the sign-in pool must be its own restricted role too.
    if (app.loginDb !== null && config.db.login !== null) {
      await assertSafeRole(app.loginDb, config.db.login.user);
      app.log.info({ role: config.db.login.user }, 'sign-in database connection verified (restricted role)');
    }
  } catch (err) {
    app.log.fatal({ err }, 'startup database check failed; not starting');
    await app.close().catch(() => undefined);
    process.exit(1);
  }

  if (config.auth.googleClientId === null) {
    app.log.warn('GOOGLE_CLIENT_ID is not set: Google sign-in answers 503 until it is configured');
  }


  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (err) {
    app.log.fatal({ err }, 'could not start listening');
    await app.close().catch(() => undefined);
    process.exit(1);
  }
}

main().catch((err: unknown) => {
  const code = err instanceof Error ? (err as Error & { code?: unknown }).code : undefined;
  process.stderr.write(
    `Fatal startup error: ${err instanceof Error ? err.name : 'unknown'}${typeof code === 'string' ? ` (${code})` : ''}\n`,
  );
  process.exit(1);
});
