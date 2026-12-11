import type { FastifyInstance, FastifyRequest } from 'fastify';
import { toTrustedUserId, type TrustedUserId } from './identity.js';

export interface AuthContext {
  readonly userId: TrustedUserId;
}

declare module 'fastify' {
  interface FastifyRequest {
    /**
     * The authenticated user for this request, or null. Set only by the backend's own
     * authentication (B3: server-side session lookup), never from request input.
     */
    auth: AuthContext | null;
  }
}

export class IdentityAlreadySetError extends Error {
  constructor() {
    super('The request identity is already set');
    this.name = 'IdentityAlreadySetError';
  }
}

export function registerAuthContext(app: FastifyInstance): void {
  // A primitive default: each request starts unauthenticated.
  app.decorateRequest('auth', null);
}

/**
 * The one place a request becomes authenticated. Call it only with an id obtained from a
 * trusted server-side source (the session store in B3), never with a value from the body,
 * query string, URL parameters, cookies the server did not issue, or any request header.
 * An identity can be set once per request.
 */
export function setRequestIdentity(request: FastifyRequest, userId: TrustedUserId): void {
  if (request.auth !== null) throw new IdentityAlreadySetError();
  request.auth = Object.freeze({ userId: toTrustedUserId(userId) });
}
