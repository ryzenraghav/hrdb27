import pgpass from 'pgpass';
import type { DbConnectionTarget } from '../config/env.js';

/**
 * Reads the database password from the PostgreSQL password file each time the pool opens a new
 * connection. File: PGPASSFILE if set, else %APPDATA%\postgresql\pgpass.conf on Windows
 * (~/.pgpass elsewhere). The password is handed straight to pg and never stored or logged here.
 *
 * pg 8 can read this file by itself, but that path is deprecated and goes away in pg 9; this is
 * the replacement pg recommends (an async password function that calls pgpass).
 */
export class PasswordFileError extends Error {
  constructor(target: DbConnectionTarget) {
    super(
      `No entry for role "${target.user}" on ${target.host}:${target.port}/${target.database} ` +
        'in the PostgreSQL password file (see scripts/db/set-pgpass.ps1).',
    );
    this.name = 'PasswordFileError';
  }
}

export function lookupPassword(target: DbConnectionTarget): Promise<string | undefined> {
  return new Promise((resolve) => {
    pgpass(
      { host: target.host, port: target.port, database: target.database, user: target.user },
      (password) => resolve(password),
    );
  });
}

export function createPasswordResolver(target: DbConnectionTarget): () => Promise<string> {
  return async () => {
    const password = await lookupPassword(target);
    if (password === undefined || password === '') throw new PasswordFileError(target);
    return password;
  };
}
