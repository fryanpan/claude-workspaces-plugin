/**
 * A role that meets a share-visible row's rule (`route-role-rules.ts`) is let
 * through to the route, through the real share hostname and signed in as that
 * member. The harness names the sibling files.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  ROLE_REFUSALS,
  type RoleRulesServer,
  allowedCases,
  pathOf,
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

  it('lets each role through every share-visible route its rule allows', async () => {
    const wrong: string[] = [];
    let allowed = 0;
    // Reads and the commenter's writes on the shared seed; each editor write
    // on a task, goal and item of its own, so an archive cannot move a later
    // answer.
    for (const { row, method, role } of allowedCases()) {
      const writes = method !== 'GET' && method !== 'HEAD';
      const at = writes && role === 'edit' ? await server.freshSeed() : server.shared;
      const got = await server.asMember(role, method, pathOf(row, at));
      allowed += 1;
      // Not refused, and not a crash either: a 500 would pass a refusal
      // check while proving nothing about the route.
      if (
        ROLE_REFUSALS.has(got.error ?? '') ||
        got.error === 'out_of_share_scope' ||
        got.status >= 500
      ) {
        wrong.push(`${role} ${method} ${row.pattern} → ${got.status} ${got.error}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(allowed).toBeGreaterThan(200);
  }, 120_000);
});
