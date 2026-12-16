/**
 * A bound-file sync to an https board with no Access application in front
 * (`"access": false`, parsed to `access: null`) sends the board agent token
 * and no `cf-access-*` header, on the renew and on each doc's socket. The
 * control: the same config with an Access client sends both headers.
 *
 * The network is stood in for: `globalThis.fetch` answers the renew, and the
 * socket opener records the headers it is handed.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUNDLE_FORMAT, type BoardManifest } from '../../../infra/project-machine/board-bundle.ts';
import { syncConfig } from '../../../infra/project-machine/move-board.ts';
import { startBoardSync } from '../src/bound-file-sync/board-sync.ts';
import type { MirrorSocket } from '../src/bound-file-sync/doc-mirror.ts';
import { type SyncConfig, parseSyncConfig } from '../src/bound-file-sync/sync-config.ts';
import { waitFor } from './wait-for.ts';

const realFetch = globalThis.fetch;
const cleanups: (() => void)[] = [];
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const c of cleanups.splice(0)) c();
});

/** Every header set the sync sent, by where it went. */
async function sentHeaders(access: SyncConfig['access']) {
  const dir = mkdtempSync(join(tmpdir(), 'cw-sync-no-access-'));
  const path = join(dir, 'plan.md');
  writeFileSync(path, '# Plan\n');
  const renews: Record<string, string>[] = [];
  const sockets: Record<string, string>[] = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    renews.push({ ...(init?.headers as Record<string, string>) });
    return new Response(JSON.stringify({ token: 'at2.renewed.x.y.1.m' }), { status: 200 });
  }) as typeof fetch;
  const socket = (_url: string, headers: Record<string, string>): MirrorSocket => {
    sockets.push({ ...headers });
    return {
      binaryType: 'arraybuffer',
      readyState: 0,
      send: () => {},
      close: () => {},
      addEventListener: () => {},
    };
  };
  const s = startBoardSync({
    config: {
      baseUrl: 'https://harborlight-workspaces.example.test',
      workspaceId: 'w-Harbor1',
      boardToken: 'at2.x.y.z.1.m',
      access,
      docs: [{ docId: 'd-plan', path }],
    },
    stateDir: join(dir, 'state'),
    log: () => {},
    socket,
    pollMs: 50,
  });
  cleanups.push(() => {
    s.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  await s.ready;
  await waitFor(() => (sockets.length > 0 ? true : null), {
    timeout: 5_000,
    describe: 'the doc socket opening',
  });
  return { renews, sockets };
}

const accessHeaders = (h: Record<string, string>) =>
  Object.keys(h).filter((k) => k.toLowerCase().startsWith('cf-access-'));

describe('a bound-file sync to a board with no Access application', () => {
  it('sends the board token alone, on the renew and the socket', async () => {
    const { renews, sockets } = await sentHeaders(null);
    expect(renews.length).toBeGreaterThan(0);
    for (const h of [...renews, ...sockets]) {
      expect(accessHeaders(h)).toEqual([]);
      expect(h.authorization).toMatch(/^Bearer at2\./);
    }
  });

  it('CONTROL: with an Access client it sends both Access headers', async () => {
    const { renews, sockets } = await sentHeaders({ clientId: 'abc.access', clientSecret: 'acc' });
    for (const h of [...renews, ...sockets]) {
      expect(accessHeaders(h).sort()).toEqual(['cf-access-client-id', 'cf-access-client-secret']);
    }
  });
});

describe('machine:move-board --no-access writes a config the sync takes once it is turned on', () => {
  const manifest: BoardManifest = {
    format: BUNDLE_FORMAT,
    boardId: 'w-Harbor1',
    boardName: 'Harborlight',
    exportedAt: 0,
    docIds: ['d-plan'],
    files: [],
    merges: {},
    bindings: [{ docId: 'd-plan', path: '/repo/plan.md' }],
  };
  const secret = (s: string) => (s === 'cw-harborlight-board-sync-token' ? 'at2.x.y.z.1.m' : '');
  const turnedOn = (noAccess: boolean) =>
    JSON.stringify({
      ...syncConfig(
        manifest,
        'https://harborlight-workspaces.example.test',
        'harborlight',
        noAccess,
      ),
      enabled: true,
    });

  it('with the flag, it parses with no Access client and nothing to edit by hand', () => {
    expect(parseSyncConfig(turnedOn(true), secret)).toMatchObject({
      workspaceId: 'w-Harbor1',
      access: null,
      docs: [{ docId: 'd-plan', path: '/repo/plan.md' }],
    });
  });

  it('CONTROL: without it, the Access placeholder still has to be filled in', () => {
    expect(parseSyncConfig(turnedOn(false), secret)).toHaveProperty('error');
  });
});
