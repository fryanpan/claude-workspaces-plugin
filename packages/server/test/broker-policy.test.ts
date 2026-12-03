/**
 * The broker's argument parser, its policy parser and its policy check, and
 * the signed policy store, driven directly. The routes over them are
 * `broker-routes.test.ts`.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Broker, REDACTED, redact } from '../src/broker/broker.ts';
import { type BrokerArgs, parseArgs } from '../src/broker/catalog.ts';
import type { BrokerTransport } from '../src/broker/google.ts';
import { BrokerPolicyStore } from '../src/broker/policy-store.ts';
import { checkPolicy, parsePolicy } from '../src/broker/policy.ts';

const ALICE = ['alice', 'harborlight.test'].join('@');
const BOB = ['bob', 'riverbend.example'].join('@');
const dirs: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'broker-policy-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const args = (verb: Parameters<typeof parseArgs>[0], raw: unknown): BrokerArgs => {
  const p = parseArgs(verb, raw);
  if (!p.ok) throw new Error(p.reason);
  return p.args;
};

describe('parseArgs', () => {
  it('refuses an unknown argument, a header-splitting subject and a non-address recipient', () => {
    const base = { to: [ALICE], subject: 'Hi', body: 'Hello' };
    expect(parseArgs('gmail.send_message', { ...base, bcc: [BOB] })).toMatchObject({ ok: false });
    expect(parseArgs('gmail.send_message', { ...base, subject: 'Hi\r\nBcc: x' })).toMatchObject({
      ok: false,
    });
    expect(parseArgs('gmail.send_message', { ...base, to: ['Alice <a@b.c>'] })).toMatchObject({
      ok: false,
    });
    expect(parseArgs('gmail.send_message', base)).toMatchObject({ ok: true });
  });

  it('refuses a calendar window that ends before it starts', () => {
    const raw = {
      calendarId: 'primary',
      timeMin: '2026-12-02T00:00:00Z',
      timeMax: '2026-12-01T00:00:00Z',
    };
    expect(parseArgs('calendar.list_events', raw)).toMatchObject({ ok: false });
  });
});

describe('parsePolicy', () => {
  it('refuses a field the verb does not take, and a calendar verb turned on with no calendar', () => {
    expect(
      parsePolicy('gmail.get_thread', { enabled: true, perHour: 5, recipients: [] }),
    ).toMatchObject({ ok: false });
    expect(parsePolicy('calendar.list_events', { enabled: true, perHour: 5 })).toMatchObject({
      ok: false,
    });
    expect(parsePolicy('calendar.list_events', { enabled: false, perHour: 5 })).toMatchObject({
      ok: true,
    });
    expect(parsePolicy('gmail.send_message', { enabled: true, perHour: 0 })).toMatchObject({
      ok: false,
    });
  });
});

describe('checkPolicy', () => {
  it('admits only listed recipients, by address or by domain; an empty list admits none', () => {
    const msg = (to: string[]) => args('gmail.create_draft', { to, subject: 'S', body: 'B' });
    const policy = { enabled: true, perHour: 5, recipients: ['@harborlight.test'] };
    expect(checkPolicy(policy, msg([ALICE])).ok).toBe(true);
    expect(checkPolicy(policy, msg([ALICE, BOB])).ok).toBe(false);
    expect(checkPolicy({ enabled: true, perHour: 5 }, msg([ALICE])).ok).toBe(false);
    // A look-alike domain and a subdomain are not the listed one.
    expect(checkPolicy(policy, msg(['x@evilharborlight.test'])).ok).toBe(false);
    expect(checkPolicy(policy, msg(['x@sub.harborlight.test'])).ok).toBe(false);
    // Case does not matter, on either side.
    expect(checkPolicy(policy, msg(['Alice@HarborLight.TEST'])).ok).toBe(true);
    const exact = { enabled: true, perHour: 5, recipients: [ALICE.toUpperCase()] };
    const parsed = parsePolicy('gmail.create_draft', exact);
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(checkPolicy(parsed.policy, msg([ALICE])).ok).toBe(true);
    expect(checkPolicy(parsed.policy, msg([BOB])).ok).toBe(false);
  });

  it('gives a read with no count the policy’s cap', () => {
    const verdict = checkPolicy(
      { enabled: true, perHour: 5, maxResults: 7 },
      args('gmail.search_threads', { query: 'q' }),
    );
    expect(verdict).toMatchObject({ ok: true, args: { maxResults: 7 } });
  });
});

describe('BrokerPolicyStore', () => {
  it('reads back what the owner set, and refuses it under another server key', () => {
    const dir = tempDir();
    const store = new BrokerPolicyStore(dir, 'a'.repeat(64));
    store.set('gmail.get_thread', { enabled: true, perHour: 9 }, 'owner');
    expect(store.get('gmail.get_thread')?.policy).toEqual({ enabled: true, perHour: 9 });
    const other = new BrokerPolicyStore(dir, 'b'.repeat(64));
    expect(other.get('gmail.get_thread')).toBeNull();
    expect(other.read().tampered).toEqual(['gmail.get_thread']);
  });
});

describe('redact', () => {
  it('replaces secrets in keys and values at any depth, and leaves short strings alone', () => {
    const secret = 'fake-secret-value-riverbend';
    expect(redact({ [secret]: [{ a: `x ${secret} y` }], n: 3 }, [secret, 'abc'])).toEqual({
      [REDACTED]: [{ a: `x ${REDACTED} y` }],
      n: 3,
    });
  });
});

describe('Broker', () => {
  it('refuses a call when the service is not set up, without calling it', async () => {
    const store = new BrokerPolicyStore(tempDir(), 'a'.repeat(64));
    store.set('gmail.get_thread', { enabled: true, perHour: 9 }, 'owner');
    let performed = 0;
    const transport: BrokerTransport = {
      ready: () => false,
      perform: async () => {
        performed += 1;
        return { ok: true, result: {} };
      },
      secrets: () => [],
    };
    const lines: string[] = [];
    const broker = new Broker({ policies: store, transport, log: (l) => lines.push(l) });
    const res = await broker.call('agent-harborlight', 'gmail.get_thread', { threadId: 'abc123' });
    expect(res.status).toBe(503);
    expect(performed).toBe(0);
    expect(lines).toEqual(['[broker] agent-harborlight gmail.get_thread: not-set-up']);
  });
});
