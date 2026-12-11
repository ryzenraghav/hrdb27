import { describe, expect, it } from 'vitest';
import { evaluateRole, type RoleFacts } from '../../src/db/roleGuard.js';

const SAFE: RoleFacts = {
  currentUser: 'hrdb_app',
  sessionUser: 'hrdb_app',
  isSuperuser: false,
  bypassRls: false,
  rowSecurity: 'on',
  identitySet: false,
};

describe('evaluateRole', () => {
  it('accepts the restricted application role', () => {
    expect(evaluateRole(SAFE, 'hrdb_app')).toEqual([]);
  });

  it.each<[string, Partial<RoleFacts>, string]>([
    ['a different current role', { currentUser: 'postgres' }, 'unexpected_role'],
    ['a different session role', { sessionUser: 'postgres' }, 'unexpected_role'],
    ['a superuser', { isSuperuser: true }, 'superuser'],
    ['a role that bypasses RLS', { bypassRls: true }, 'bypass_rls'],
    ['row security switched off', { rowSecurity: 'off' }, 'row_security_off'],
    ['an identity left on the session', { identitySet: true }, 'identity_already_set'],
  ])('refuses %s', (_label, change, problem) => {
    expect(evaluateRole({ ...SAFE, ...change }, 'hrdb_app')).toContain(problem);
  });

  it('reports every problem at once', () => {
    const facts: RoleFacts = { ...SAFE, currentUser: 'postgres', sessionUser: 'postgres', isSuperuser: true, bypassRls: true };
    expect(evaluateRole(facts, 'hrdb_app')).toEqual(['unexpected_role', 'superuser', 'bypass_rls']);
  });
});
