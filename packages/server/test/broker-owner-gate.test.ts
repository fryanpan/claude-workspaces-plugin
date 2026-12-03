/**
 * The broker's policy write where admission lets a browser-marked loopback
 * write through (`requireSignInToWrite: false`). There the owner proof is
 * the only check left between a process on this machine and a policy, so
 * this is the case that fails if `refuseNonOwnerPage` stops asking for it.
 * `broker-routes.test.ts` covers the default server, where admission
 * refuses such a request first.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrokerTransport } from '../src/broker/google.ts';
import { type ServerHandle, createServer } from '../src/server.ts';

const OWNER_EMAIL = ['owner', 'harborlight.test'].join('@');
const POLICY = { enabled: true, perHour: 5, recipients: ['@harborlight.test'] };

const transport: BrokerTransport = {
  ready: () => true,
  perform: async () => ({ ok: true, result: {} }),
  secrets: () => [],
};

let handle: ServerHandle;
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'broker-open-'));
  handle = createServer({
    port: 0,
    dataDir: dir,
    requireSignInToWrite: false,
    ownerEmail: OWNER_EMAIL,
    brokerTransport: transport,
  });
});

afterAll(async () => {
  await handle.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('PUT /broker/policies/:verb with writes open to anyone signed out', () => {
  it('refuses a loopback caller carrying every mark of the owner’s page, and writes nothing', async () => {
    const host = `localhost:${handle.port}`;
    const res = await fetch(`http://127.0.0.1:${handle.port}/broker/policies/gmail.send_message`, {
      method: 'PUT',
      headers: {
        host,
        'content-type': 'application/json',
        origin: `http://${host}`,
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify(POLICY),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe('owner-proof-required');
    const read = await fetch(`http://127.0.0.1:${handle.port}/broker/policies`, {
      headers: { host },
    });
    expect(((await read.json()) as { policies: object }).policies).toEqual({});
  });
});
