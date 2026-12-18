/**
 * A role below a share-visible row's rule (`route-role-rules.ts`) gets the
 * level's 403 from the admission gate, through the real share hostname and
 * signed in as that member. The harness names the sibling files.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  ROLE_REFUSALS,
  type RoleRulesServer,
  inBatches,
  pathOf,
  refusedCases,
  roleRulesServer,
} from './role-rules-harness.ts';

describe('every route answers each role as its rule says', () => {
  let server: RoleRulesServer;

  beforeAll(async () => {
    server = await roleRulesServer();
  });

  afterAll(async () => {
    await server.stop();
  });

  it('refuses each role every share-visible route its rule puts above it', async () => {
    const wrong: string[] = [];
    let refused = 0;
    await inBatches(refusedCases(), async ({ row, method, role }) => {
      const got = await server.asMember(role, method, pathOf(row, server.shared));
      refused += 1;
      // Refused by the admission gate itself, not by a handler that
      // happens to check for itself: only admission stamps `gate`.
      if (got.status !== 403 || !ROLE_REFUSALS.has(got.error ?? '') || got.gate !== 'role-rules') {
        wrong.push(`${role} ${method} ${row.pattern} → ${got.status} ${got.error}`);
      }
    });
    expect(wrong).toEqual([]);
    expect(refused).toBeGreaterThan(100);
  }, 120_000);
});
