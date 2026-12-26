/**
 * A doc's file changes while the doc holds an edit the file does not have
 * yet. The doc keeps the edit, and the open pages of the people who may edit
 * the doc are told so over their doc socket. The message names no path.
 * Commenters, viewers and read-only pages hear nothing.
 *
 * Every name here is invented.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { writeFileSync } from 'node:fs';
import * as decoding from 'lib0/decoding';
import {
  CF_RAY,
  MEMBERS,
  ROLES,
  type Role,
  type RoleRulesServer,
  SHARE_HOST,
  roleRulesServer,
} from './role-rules-harness.ts';
import { waitFor } from './wait-for.ts';

const MSG_PROBE = 3;
const MSG_FILE_CONFLICT = 5;

interface Page {
  ws: WebSocket;
  frames: Uint8Array[];
}

const ofKind = (p: Page, kind: number): Uint8Array[] => p.frames.filter((f) => f[0] === kind);

describe('who hears that a doc kept its words over a changed file', () => {
  let server: RoleRulesServer;
  const open: WebSocket[] = [];

  beforeAll(async () => {
    server = await roleRulesServer();
  });

  afterAll(async () => {
    for (const ws of open) ws.close();
    await server.stop();
  });

  const connect = async (headers: Record<string, string>, query = ''): Promise<Page> => {
    const { ws: board, docId } = server.shared;
    const ws = new WebSocket(
      `ws://127.0.0.1:${server.handle.port}/workspaces/${board}/docs/${docId}/y${query}`,
      { headers } as unknown as string[],
    );
    open.push(ws);
    ws.binaryType = 'arraybuffer';
    const frames: Uint8Array[] = [];
    ws.addEventListener('message', (e) => frames.push(new Uint8Array(e.data as ArrayBuffer)));
    const opened = await new Promise<boolean>((resolve) => {
      ws.addEventListener('open', () => resolve(true));
      ws.addEventListener('error', () => resolve(false));
    });
    expect(opened).toBe(true);
    return { ws, frames };
  };
  const member = async (role: Role): Promise<Page> =>
    connect({
      host: SHARE_HOST,
      ...CF_RAY,
      'cf-access-jwt-assertion': await server.tokenFor(MEMBERS[role]),
    });
  const local = () => ({ host: `localhost:${server.handle.port}` });

  /** Every frame sent to `p` before now has arrived. */
  const settled = async (p: Page): Promise<void> => {
    const before = ofKind(p, MSG_PROBE).length;
    p.ws.send(new Uint8Array([MSG_PROBE]));
    await waitFor(() => ofKind(p, MSG_PROBE).length > before, { describe: 'the probe echo' });
  };

  it('tells the owner and an editor, with no path, and nobody who may not edit', async () => {
    const { docStore } = server.handle;
    const { docId } = server.shared;
    const [viewer, commenter, editor] = await Promise.all(ROLES.map(member));
    const owner = await connect(local());
    const readOnly = await connect(local(), '?cw-via=mock-frame');
    const pages = { viewer, commenter, editor, owner, readOnly } as Record<string, Page>;
    // The control: every page is connected before the file changes.
    for (const p of Object.values(pages)) await settled(p);
    for (const p of Object.values(pages)) expect(ofKind(p, MSG_FILE_CONFLICT)).toHaveLength(0);

    const file = docStore.get(docId)?.meta.sourceUrl;
    if (!file) throw new Error('the seeded doc has no file');
    expect(
      docStore.docEdits.findAndReplace(docId, { find: 'Body.', replace: 'Body, edited live.' }).ok,
    ).toBe(true);
    writeFileSync(file, '# Harborlight notes\n\nBody, from Riverbend.\n');
    expect(docStore.bindings.reconcileNow(docId)).toBe('conflict');

    for (const p of Object.values(pages)) await settled(p);
    const heard = Object.fromEntries(
      Object.entries(pages).map(([who, p]) => [
        who,
        ofKind(p, MSG_FILE_CONFLICT).map((f) => {
          const dec = decoding.createDecoder(f);
          decoding.readVarUint(dec);
          return JSON.parse(decoding.readVarString(dec)) as unknown;
        }),
      ]),
    );
    // The whole body, so a path, a file name or a git detail would fail here.
    expect(heard).toEqual({
      viewer: [],
      commenter: [],
      editor: [{ backup: true }],
      owner: [{ backup: true }],
      readOnly: [],
    });
  });
});
