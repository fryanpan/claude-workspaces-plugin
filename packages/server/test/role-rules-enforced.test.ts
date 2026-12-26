/**
 * How the role levels hold outside a plain request: what level a member reads
 * as, each Yjs frame kind sent as each role (`socket-role-rules.ts`), and
 * report-only mode. It also checks that the three files that send the routes
 * (`role-rules-harness.ts` names them) leave out no row, method or role.
 *
 * Every name here is invented.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import * as encoding from 'lib0/encoding';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { SHARE_VISIBLE_GATES } from '../src/middleware/host-guard.ts';
import { roleMeets } from '../src/route-role-rules.ts';
import { ROUTE_TABLE } from '../src/route-table-rows.ts';
import { YJS_FRAME_RULES } from '../src/socket-role-rules.ts';
import {
  CF_RAY,
  MEMBERS,
  ROLES,
  type Role,
  type RoleRulesServer,
  type RouteCase,
  SHARE_HOST,
  allowedCases,
  hiddenCases,
  notSentBecause,
  refusedCases,
  roleRulesServer,
} from './role-rules-harness.ts';
import { waitFor } from './wait-for.ts';

describe('every route answers each role as its rule says', () => {
  let server: RoleRulesServer;

  beforeAll(async () => {
    server = await roleRulesServer();
  });

  afterAll(async () => {
    await server.stop();
  });

  it('reads a member who never had a level as an editor', () => {
    expect(server.handle.shareLinks.accessRoleOf(server.shared.ws, MEMBERS.edit)).toBe('edit');
    expect(server.handle.shareLinks.accessRoleOf(server.shared.ws, MEMBERS.comment)).toBe(
      'comment',
    );
    expect(server.handle.shareLinks.accessRoleOf(server.shared.ws, MEMBERS.view)).toBe('view');
  });

  it('sends every row, method and role from one of the three files, or says why not', () => {
    const key = (c: RouteCase) => `${c.role} ${c.method} ${c.row.pattern}`;
    const sent = [...refusedCases(), ...allowedCases(), ...hiddenCases(server.shared)].map(key);
    // Two rows may share a pattern, so count each key rather than a set of them.
    const counts = new Map<string, number>();
    for (const k of sent) counts.set(k, (counts.get(k) ?? 0) + 1);
    const missed: string[] = [];
    for (const row of ROUTE_TABLE) {
      for (const method of row.methods) {
        const why = SHARE_VISIBLE_GATES.has(row.gate)
          ? null
          : notSentBecause(row, method, server.shared);
        if (why !== null) continue;
        for (const role of ROLES) {
          const k = key({ row, method, role });
          const left = counts.get(k) ?? 0;
          if (left === 0) missed.push(k);
          else counts.set(k, left - 1);
        }
      }
    }
    expect(missed).toEqual([]);
    // And nothing is sent that the table does not name, or sent twice.
    expect([...counts].filter(([, left]) => left > 0)).toEqual([]);
  });

  it('sends every Yjs frame kind as each role, and keeps only what the role may send', async () => {
    const kindOf = (f: Uint8Array) => f[0];
    const live = () => {
      const doc = server.handle.docStore.get(server.shared.docId);
      if (!doc) throw new Error('no live doc');
      return doc.ydoc;
    };
    const frame = (kind: number, write: (enc: encoding.Encoder) => void) => {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, kind);
      write(enc);
      return encoding.toUint8Array(enc);
    };
    /** A doc edit: the root `key` set to `role`, in a text and in component state. */
    const edit = (key: string, role: string, step: 'step2' | 'update') => {
      const d = new Y.Doc();
      Y.applyUpdate(d, Y.encodeStateAsUpdate(live()));
      const before = Y.encodeStateVector(d);
      d.transact(() => {
        d.getText(key).insert(0, role);
        d.getMap('components').set(`${key}-${role}`, { zoom: 3 });
      });
      const update = Y.encodeStateAsUpdate(d, before);
      return frame(0, (enc) =>
        step === 'step2'
          ? syncProtocol.writeSyncStep2(enc, d, before)
          : syncProtocol.writeUpdate(enc, update),
      );
    };
    const sent: Record<string, (role: Role) => Uint8Array> = {
      'sync-step1': () => frame(0, (enc) => syncProtocol.writeSyncStep1(enc, new Y.Doc())),
      'sync-step2': (role) => edit('frames-step2', role, 'step2'),
      'sync-update': (role) => edit('frames-update', role, 'update'),
      awareness: () => {
        const a = new awarenessProtocol.Awareness(new Y.Doc());
        a.setLocalState({ cursor: null });
        return frame(1, (enc) =>
          encoding.writeVarUint8Array(
            enc,
            awarenessProtocol.encodeAwarenessUpdate(a, [a.clientID]),
          ),
        );
      },
      probe: () => frame(3, () => {}),
      reset: () => frame(2, () => {}),
      access: () => frame(4, (enc) => encoding.writeVarString(enc, '{"role":"owner"}')),
      'file-conflict': () => frame(5, (enc) => encoding.writeVarString(enc, '{"backup":true}')),
    };
    expect(Object.keys(sent).sort()).toEqual(Object.keys(YJS_FRAME_RULES).sort());

    for (const role of ROLES) {
      const ws = new WebSocket(
        `ws://127.0.0.1:${server.handle.port}/workspaces/${server.shared.ws}/docs/${server.shared.docId}/y`,
        {
          headers: {
            host: SHARE_HOST,
            ...CF_RAY,
            'cf-access-jwt-assertion': await server.tokenFor(MEMBERS[role]),
          },
        } as unknown as string[],
      );
      ws.binaryType = 'arraybuffer';
      const frames: Uint8Array[] = [];
      ws.addEventListener('message', (e) => frames.push(new Uint8Array(e.data as ArrayBuffer)));
      const opened = await new Promise<boolean>((resolve) => {
        ws.addEventListener('open', () => resolve(true));
        ws.addEventListener('error', () => resolve(false));
      });
      expect(opened, role).toBe(true);
      for (const [name, build] of Object.entries(sent)) {
        const probes = frames.filter((f) => kindOf(f) === 3).length;
        ws.send(build(role));
        ws.send(sent.probe?.(role) as Uint8Array);
        // The probe's echo means the frame before it was handled.
        await waitFor(
          () => frames.filter((f) => kindOf(f) === 3).length > probes + (name === 'probe' ? 1 : 0),
          {
            describe: `${role} ${name}: the probe echo`,
          },
        );
      }
      const mayWrite = roleMeets(role, YJS_FRAME_RULES['sync-update'] ?? 'owner');
      for (const key of ['frames-step2', 'frames-update']) {
        expect(live().getText(key).toString().includes(role), `${role} ${key}`).toBe(mayWrite);
        expect(live().getMap('components').has(`${key}-${role}`), `${role} ${key}`).toBe(mayWrite);
      }
      // Step 1 is a read every role may make: it is answered with a step 2.
      expect(
        frames.some((f) => kindOf(f) === 0),
        role,
      ).toBe(true);
      ws.close();
    }
  });

  it('report-only: a narrow role’s refusal is logged, not enforced', async () => {
    server.handle.shareLinks.setRolesMode(server.shared.ws, 'report-only');
    try {
      const got = await server.asMember(
        'view',
        'POST',
        `/workspaces/${server.shared.ws}/goals/add`,
      );
      expect(got.error).not.toBe('view_only');
      // An owner-only route still refuses.
      const owner = await server.asMember(
        'edit',
        'PUT',
        `/workspaces/${server.shared.ws}/settings`,
      );
      expect(owner.status).toBe(403);
    } finally {
      server.handle.shareLinks.setRolesMode(server.shared.ws, 'enforce');
    }
  });
});
