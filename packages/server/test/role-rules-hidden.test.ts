/**
 * Every route that is not share-visible is refused to an editor, a commenter
 * and a read-only member alike, by the host guard, through the real share
 * hostname. The harness names the sibling files.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  type RoleRulesServer,
  hiddenCases,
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

  it('refuses all three every route that is not share-visible', async () => {
    const wrong: string[] = [];
    let checked = 0;
    await inBatches(hiddenCases(server.shared), async ({ row, method, role }) => {
      const got = await server.asMember(role, method, pathOf(row, server.shared));
      checked += 1;
      if (got.status < 400) wrong.push(`${role} ${method} ${row.pattern} → ${got.status}`);
    });
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThan(300);
  }, 120_000);
});
