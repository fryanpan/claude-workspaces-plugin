/**
 * Every address, socket frame and agent tool a board member can reach has a
 * declared role rule, and an address without one is refused.
 *
 * The three lists are read from the code that serves them: the route table
 * (`route-table-rows.ts`), the socket kinds and Yjs message kinds
 * (`socket-handlers.ts`, `yjs-protocol.ts`), and the MCP's `TOOL_LIST`. A new
 * entry in any of them fails here until it has a rule.
 */
import { describe, expect, it } from 'bun:test';
import * as coreProbe from '@claude-workspaces/core/ws-probe';
import { TOOL_LIST } from '../../mcp/src/tool-schemas.ts';
import { AGENT_TOOLS, AGENT_TOOL_NEED } from '../src/agent-tool-rules.ts';
import { SHARE_VISIBLE_GATES, shareScopeAllows } from '../src/middleware/host-guard.ts';
import { widgetDoorRoute } from '../src/middleware/widget-door.ts';
import {
  ROUTE_ROLE_RULES,
  WIDGET_DOOR_ROLE_RULES,
  roleMeets,
  roleNeedFor,
  staleRules,
  unruledRoutes,
} from '../src/route-role-rules.ts';
import { ROUTE_TABLE } from '../src/route-table-rows.ts';
import { exampleFor, gated } from '../src/route-table.ts';
import { SOCKET_KINDS } from '../src/socket-handlers.ts';
import { SOCKET_ROLE_RULES, YJS_FRAME_RULES, YJS_MSG_FRAMES } from '../src/socket-role-rules.ts';
import * as yjsProtocol from '../src/yjs-protocol.ts';

describe('every HTTP route has a role rule', () => {
  it('names a rule for every method of every share-visible row', () => {
    expect(unruledRoutes(ROUTE_TABLE)).toEqual([]);
  });

  it('names no rule for an address no share-visible row answers', () => {
    expect(staleRules(ROUTE_TABLE)).toEqual([]);
  });

  it('fails on a share-visible row added without a rule, and refuses it', () => {
    const planted = gated('share-scope', {
      pattern: '/workspaces/:ws/planted-without-a-rule',
      methods: ['POST'],
      module: 'routes/planted.ts',
      example: exampleFor('/workspaces/:ws/planted-without-a-rule'),
    });
    expect(unruledRoutes([...ROUTE_TABLE, planted])).toEqual([
      'POST /workspaces/:ws/planted-without-a-rule',
    ]);
    // The admission gate's own lookup: no rule is a refusal for every role.
    const need = roleNeedFor('/workspaces/w-1/planted-without-a-rule', 'POST');
    expect(need).toBe('deny');
    for (const role of ['owner', 'edit', 'comment', 'view']) {
      expect(roleMeets(role, need)).toBe(false);
    }
  });

  it('keeps every other row away from members: the host guard refuses them', () => {
    const memberUnreachable = ROUTE_TABLE.filter((r) => !SHARE_VISIBLE_GATES.has(r.gate));
    expect(memberUnreachable.length).toBeGreaterThan(100);
    for (const row of memberUnreachable) {
      if (row.pattern === '*') continue;
      for (const method of row.methods) {
        const admitted = shareScopeAllows(row.example, method, { workspaceId: 'w-shared' }, () => [
          'w-shared',
        ]);
        // A share-visible row with the same address may admit it; then that
        // row's own rule applies, which the first test checks exists.
        if (admitted) {
          expect(roleNeedFor(row.example, method), `${method} ${row.pattern}`).not.toBe('deny');
        }
      }
    }
  });

  it('refuses an unknown role, and a role below the need, everywhere', () => {
    for (const [pattern, byMethod] of Object.entries(ROUTE_ROLE_RULES)) {
      for (const need of Object.values(byMethod)) {
        if (need === undefined) continue;
        expect(roleMeets('admin', need), pattern).toBe(false);
        expect(roleMeets(undefined, need), pattern).toBe(false);
        expect(roleMeets('owner', need), pattern).toBe(true);
      }
    }
  });
});

describe('every address the widget door admits has a role rule', () => {
  it('rules each kind of request the door lets past its allowlist', () => {
    const doc = '/workspaces/w-1/docs/d-1';
    const admitted: Array<[string, string]> = [
      ['GET', '/api/auth/session'],
      ['GET', '/api/auth/widget-session'],
      ['GET', `${doc}/y`],
      ['GET', `${doc}/voice`],
      ['GET', `${doc}/voice-feedback/seg-12.wav`],
      ['GET', `${doc}/threads`],
      ['POST', `${doc}/threads`],
      ...['comments', 'answer', 'resolve', 'reopen', 'edit-comment', 'reanchor'].map(
        (verb): [string, string] => ['POST', `${doc}/threads/t-1/${verb}`],
      ),
    ];
    for (const [method, path] of admitted) {
      // The door admits it (the list above is not stale), and a rule names it.
      expect(widgetDoorRoute(path, method), `${method} ${path}`).not.toBeNull();
      expect(roleNeedFor(path, method, WIDGET_DOOR_ROLE_RULES), `${method} ${path}`).not.toBe(
        'deny',
      );
    }
  });
});

describe('every socket kind and frame kind has a role rule', () => {
  it('names a rule for every socket kind the server opens', () => {
    for (const kind of SOCKET_KINDS) expect(SOCKET_ROLE_RULES[kind], kind).toBeDefined();
    expect(Object.keys(SOCKET_ROLE_RULES).sort()).toEqual([...SOCKET_KINDS].sort());
  });

  it('names a rule for every Yjs message kind', () => {
    const kinds = [
      ...Object.keys(yjsProtocol).filter((k) => k.startsWith('MSG_')),
      ...Object.keys(coreProbe).filter((k) => k.startsWith('MSG_')),
    ].sort();
    expect(kinds.length).toBeGreaterThanOrEqual(5);
    expect(Object.keys(YJS_MSG_FRAMES).sort()).toEqual(kinds);
    for (const kind of kinds) {
      for (const frame of YJS_MSG_FRAMES[kind] ?? []) {
        expect(YJS_FRAME_RULES[frame], `${kind} ${frame}`).toBeDefined();
      }
    }
  });
});

describe('every agent tool has a role rule', () => {
  it('declares every tool the MCP lists, and no tool it does not', () => {
    const listed = TOOL_LIST.tools.map((t) => t.name).sort();
    expect([...AGENT_TOOLS].sort()).toEqual(listed);
  });

  it('needs edit, which a commenter and a read-only member do not hold', () => {
    expect(roleMeets('edit', AGENT_TOOL_NEED)).toBe(true);
    expect(roleMeets('comment', AGENT_TOOL_NEED)).toBe(false);
    expect(roleMeets('view', AGENT_TOOL_NEED)).toBe(false);
  });
});
