/**
 * A role that meets a share-visible row's rule (`route-role-rules.ts`) is let
 * through to the route, through the real share hostname and signed in as that
 * member. The harness names the sibling files.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  ROLES,
  ROLE_REFUSALS,
  type RoleRulesServer,
  type RouteCase,
  type Seed,
  allowedCases,
  inBatches,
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
    const send = async ({ row, method, role }: RouteCase, at: Seed) => {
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
    };
    const writes = (c: RouteCase) => c.method !== 'GET' && c.method !== 'HEAD';
    // Role by role: its reads, which change nothing, then its writes one at a
    // time. Reads and the commenter's writes go to the shared seed; each
    // editor write to a task, goal and item of its own, so an archive cannot
    // move a later answer.
    for (const role of ROLES) {
      const own = allowedCases().filter((c) => c.role === role);
      await inBatches(
        own.filter((c) => !writes(c)),
        (c) => send(c, server.shared),
      );
      for (const c of own.filter(writes)) {
        await send(c, role === 'edit' ? await server.freshSeed() : server.shared);
      }
    }
    expect(wrong).toEqual([]);
    expect(allowed).toBeGreaterThan(200);
  }, 120_000);
});
