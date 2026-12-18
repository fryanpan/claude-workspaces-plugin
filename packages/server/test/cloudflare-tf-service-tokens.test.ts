/**
 * Access service tokens under Terraform (`infra/cloudflare/service-tokens.ts`,
 * through `run.ts`): a token the config names and the account lacks is shown
 * by a plan, made by CI's apply with its pair sealed to the Mac
 * (`infra/handoff/`), and adopted by id once it exists. The Keychain writer
 * (what `handoff:pull` stores with) sends a value on stdin only, and replaces
 * an item only when asked to. A fake account and a fake terraform; nothing
 * here calls Cloudflare or reads the real Keychain.
 */
import { describe, expect, it } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type WrapperIo, runWrapper } from '../../../infra/cloudflare/run.ts';
import { keychainAdd, tokenServices } from '../../../infra/cloudflare/service-tokens.ts';
import { CONFIG_PATHS } from '../../../infra/cloudflare/vars.ts';
import { HandoffSink, openItems } from '../../../infra/handoff/items.ts';
import { generateHandoffKeys } from '../../../infra/handoff/seal.ts';
import type { CloudflareApi } from '../../../infra/project-machine/cloudflare.ts';

const ZONE = 'harborlight.test';
const ACCOUNT = 'a'.repeat(32);
const ZONE_ID = 'f'.repeat(32);
const TOKEN = 'fixture-token-Riverbend-0000000000';
/** What Cloudflare answers the create with: the only time it sends the secret. */
const NEW_ID = '33333333-2222-4333-8444-555555555555';
const NEW_CLIENT_ID = 'c0ffee0000000000riverbend.access';
const NEW_SECRET = 'feedface'.repeat(8);
const P = CONFIG_PATHS.prod;

const files = (tokens: string[]) => (rel: string) => {
  const all: Record<string, string> = {
    [P.router]: JSON.stringify({
      zone: ZONE,
      oneAddress: `workspaces.${ZONE}`,
      projects: { riverbend: `mac-origin.${ZONE}` },
    }),
    [P.access]: JSON.stringify({
      projects: {
        riverbend: { hosts: [`riverbend-workspaces.${ZONE}`], serviceTokens: tokens },
      },
    }),
    'infra/cloudflare/deploys/prod/terraform.tfvars':
      'name_prefix = ""\nrouter_script_name = "board-router"\nshare_link_script_name = "share-link-gate"\n',
  };
  return all[rel] ?? null;
};

interface World {
  io: WrapperIo;
  posts: Array<{ path: string; body: unknown }>;
  tf: string[][];
  state: Record<string, string>;
  out: string[];
  err: string[];
}

function world(opts: {
  tokens: string[];
  existing?: Array<{ id: string; name: string }>;
  sink?: HandoffSink | null;
  macKey?: string;
  /** The create that throws, counted from 1: Cloudflare failing part way. */
  failPost?: number;
}): World {
  const existing = [...(opts.existing ?? [])];
  const w: World = {
    posts: [],
    tf: [],
    state: {},
    out: [],
    err: [],
    io: undefined as never,
  };
  const answer = (path: string): unknown => {
    const p = path.split('?')[0] ?? '';
    if (p === '/zones') return [{ id: ZONE_ID, account: { id: ACCOUNT } }];
    if (p.endsWith('/ssl/certificate_packs')) return [{ hosts: [ZONE, `*.${ZONE}`] }];
    if (p.endsWith('/dns_records')) {
      return [{ id: 'm', type: 'CNAME', name: `mac-origin.${ZONE}`, content: 'x', proxied: true }];
    }
    if (p === `/accounts/${ACCOUNT}/access/service_tokens`) return existing;
    return [];
  };
  const api = (async (method: string, path: string, body?: unknown) => {
    if (method === 'POST' && path === `/accounts/${ACCOUNT}/access/service_tokens`) {
      w.posts.push({ path, body });
      if (w.posts.length === opts.failPost) throw new Error('Cloudflare API 500');
      existing.push({ id: NEW_ID, name: (body as { name: string }).name });
      return {
        id: NEW_ID,
        name: (body as { name: string }).name,
        client_id: NEW_CLIENT_ID,
        client_secret: NEW_SECRET,
      };
    }
    if (method !== 'GET') throw new Error(`unexpected ${method} ${path}`);
    return answer(path);
  }) as CloudflareApi;
  api.all = async <T>(path: string) => answer(path) as T[];
  w.io = {
    read: files(opts.tokens),
    env: { CLOUDFLARE_API_TOKEN: TOKEN },
    keychainHas: (n) => n === 'cloudflare-r2-tfstate',
    keychainRead: () => JSON.stringify({ accessKeyId: 'k', secretAccessKey: 's' }),
    api: () => api,
    writeState: (name, content) => {
      w.state[name] = content;
      return `/state/${name}`;
    },
    statePath: (name) => `/state/${name}`,
    terraform: (args) => {
      w.tf.push(args);
      return { status: 0, stdout: args[0] === 'show' ? '{"resource_changes":[]}' : '{}' };
    },
    macSink: opts.sink ?? null,
    macKey: () => {
      if (!opts.macKey) throw new Error('recipients.json has no key for mac');
      return opts.macKey;
    },
    out: (s) => w.out.push(s),
    err: (s) => w.err.push(s),
  };
  return w;
}

const tfvars = (w: World) => JSON.parse(w.state['run.tfvars.json'] ?? '{}');

describe('service tokens in cf:plan and the CI apply', () => {
  it('a plan shows the missing token and the command that makes it, and makes nothing', async () => {
    const w = world({ tokens: ['agent harborlight'] });
    expect(await runWrapper('plan', { env: 'prod', ci: false }, w.io)).toBe(0);
    expect(w.tf.map((a) => a[0])).toEqual(['init', 'plan']);
    expect(w.posts).toEqual([]);
    expect(tfvars(w).service_token_ids).toEqual({});
    expect(w.out.join('')).toContain(
      '"agent harborlight" does not exist: the apply on main makes it',
    );
    expect(w.out.join('')).toContain('cw-agent-harborlight-access-secret');
  });

  it('a CI apply adopts an existing token by id and makes none', async () => {
    const w = world({
      tokens: ['agent harborlight'],
      existing: [{ id: 'token-1', name: 'agent harborlight' }],
    });
    expect(await runWrapper('apply', { env: 'prod', ci: true }, w.io)).toBe(0);
    expect(w.posts).toEqual([]);
    expect(tfvars(w).service_token_ids).toEqual({ 'agent harborlight': 'token-1' });
    expect(w.tf.map((a) => a[0])).toEqual(['init', 'plan', 'show', 'apply']);
  });

  it('a CI apply makes a missing token, seals its pair to the Mac, and adopts it by id', async () => {
    const mac = generateHandoffKeys();
    const sealed: string[] = [];
    const sink = new HandoffSink('mac', '/out/handoff.json');
    const flush = sink.flush.bind(sink);
    sink.flush = (key) => flush(key, (_p, t) => sealed.push(t));
    const w = world({ tokens: ['agent harborlight'], sink, macKey: mac.publicKey });
    expect(await runWrapper('apply', { env: 'prod', ci: true }, w.io)).toBe(0);
    expect(w.posts.map((p) => p.body)).toEqual([{ name: 'agent harborlight' }]);
    expect(tfvars(w).service_token_ids).toEqual({ 'agent harborlight': NEW_ID });
    expect(w.tf.map((a) => a[0])).toEqual(['init', 'plan', 'show', 'apply']);
    expect(sealed).toHaveLength(1);
    expect(sealed[0]).not.toContain(NEW_SECRET);
    expect(openItems(mac.privateKey, sealed[0] ?? '').items).toEqual([
      {
        kind: 'service-token',
        name: 'agent harborlight',
        clientId: NEW_CLIENT_ID,
        secret: NEW_SECRET,
        replace: false,
      },
    ]);
    const said = [...w.out, ...w.err, ...Object.values(w.state)].join('\n');
    expect(said).not.toContain(NEW_SECRET);
    expect(said).toContain('handoff:pull');
  });

  it('a create that throws part way still seals the pairs already made', async () => {
    const mac = generateHandoffKeys();
    const sealed: string[] = [];
    const sink = new HandoffSink('mac', '/out/handoff.json');
    const flush = sink.flush.bind(sink);
    sink.flush = (key) => flush(key, (_p, t) => sealed.push(t));
    const w = world({
      tokens: ['agent harborlight', 'agent riverbend'],
      sink,
      macKey: mac.publicKey,
      failPost: 2,
    });
    expect(await runWrapper('apply', { env: 'prod', ci: true }, w.io)).toBe(1);
    expect(w.posts).toHaveLength(2);
    expect(w.tf).toEqual([]);
    // Cloudflare sent the first token's secret once; it must reach the Mac.
    expect(sealed).toHaveLength(1);
    expect(openItems(mac.privateKey, sealed[0] ?? '').items).toEqual([
      {
        kind: 'service-token',
        name: 'agent harborlight',
        clientId: NEW_CLIENT_ID,
        secret: NEW_SECRET,
        replace: false,
      },
    ]);
    expect([...w.out, ...w.err].join('\n')).not.toContain(NEW_SECRET);
  });

  it('a CI apply makes no token where it cannot seal the pair: no sink, or no Mac key', async () => {
    const noSink = world({ tokens: ['agent harborlight'] });
    expect(await runWrapper('apply', { env: 'prod', ci: true }, noSink.io)).toBe(1);
    expect(noSink.err.join('')).toContain('CW_HANDOFF_OUT');
    const noKey = world({
      tokens: ['agent harborlight'],
      sink: new HandoffSink('mac', '/out/x.json'),
    });
    expect(await runWrapper('apply', { env: 'prod', ci: true }, noKey.io)).toBe(1);
    expect(noKey.err.join('')).toContain('no key for mac');
    for (const w of [noSink, noKey]) {
      expect(w.posts).toEqual([]);
      expect(w.tf).toEqual([]);
    }
  });

  it('CONTROL: a CI plan with a missing token still plans', async () => {
    const w = world({ tokens: ['agent harborlight'] });
    expect(await runWrapper('plan', { env: 'prod', ci: true }, w.io)).toBe(0);
    expect(w.tf.map((a) => a[0])).toEqual(['init', 'plan', 'show']);
  });
});

describe('tokenServices', () => {
  it('names both Keychain services from the token name', () => {
    expect(tokenServices('agent harborlight')).toEqual({
      clientId: 'cw-agent-harborlight-access-client-id',
      secret: 'cw-agent-harborlight-access-secret',
    });
    expect(tokenServices('staging Relay  Riverbend').secret).toBe(
      'cw-staging-relay-riverbend-access-secret',
    );
  });
});

describe('keychainAdd', () => {
  /** A stand-in `security` that records its arguments and stdin. */
  function fakeSecurity(has: boolean): { bin: string; log: string } {
    const dir = mkdtempSync(join(tmpdir(), 'fake-security-'));
    const log = join(dir, 'log');
    const flag = join(dir, 'stored');
    if (has) writeFileSync(flag, '');
    const bin = join(dir, 'security');
    writeFileSync(
      bin,
      `#!/bin/sh
echo "args: $*" >> "${log}"
if [ "$1" = "find-generic-password" ]; then [ -f "${flag}" ]; exit $?; fi
echo "stdin: $(cat)" >> "${log}"
touch "${flag}"
`,
    );
    chmodSync(bin, 0o755);
    return { bin, log };
  }

  it('sends the value on stdin, never as an argument, and refuses to replace an item', () => {
    const { bin, log } = fakeSecurity(false);
    keychainAdd('cw-agent-harborlight-access-secret', NEW_SECRET, 'secret', bin);
    const lines = readFileSync(log, 'utf8').split('\n');
    expect(lines.filter((l) => l.startsWith('args:')).join('\n')).not.toContain(NEW_SECRET);
    expect(lines).toContainEqual(
      `stdin: add-generic-password -a claude-workspaces -s cw-agent-harborlight-access-secret -w "${NEW_SECRET}"`,
    );
    const taken = fakeSecurity(true);
    expect(() =>
      keychainAdd('cw-agent-harborlight-access-secret', NEW_SECRET, 'secret', taken.bin),
    ).toThrow('already holds');
  });

  it('replaces an existing item with -U only when asked, still on stdin', () => {
    const taken = fakeSecurity(true);
    keychainAdd('cw-agent-harborlight-access-secret', NEW_SECRET, 'secret', taken.bin, true);
    const lines = readFileSync(taken.log, 'utf8').split('\n');
    expect(lines.filter((l) => l.startsWith('args:')).join('\n')).not.toContain(NEW_SECRET);
    expect(lines).toContainEqual(
      `stdin: add-generic-password -U -a claude-workspaces -s cw-agent-harborlight-access-secret -w "${NEW_SECRET}"`,
    );
  });

  it('stores a rotated secret that carries _ and -, as a rotation hands back', () => {
    // A rotated "agent harborlight" secret on 30 Nov carried underscores; the old
    // letters-and-digits shape refused it after Cloudflare had already rotated.
    const { bin, log } = fakeSecurity(true);
    const rotated = `${'Riverbend_0'.repeat(4)}-Harborlight`;
    keychainAdd('cw-agent-harborlight-access-secret', rotated, 'secret', bin, true);
    expect(readFileSync(log, 'utf8').split('\n')).toContainEqual(
      `stdin: add-generic-password -U -a claude-workspaces -s cw-agent-harborlight-access-secret -w "${rotated}"`,
    );
  });

  it('refuses a value that could break out of the quoted argument, without naming it', () => {
    const { bin } = fakeSecurity(false);
    const hostile = `${NEW_SECRET}" -T /bin/sh "`;
    let message = '';
    try {
      keychainAdd('cw-agent-harborlight-access-secret', hostile, 'secret', bin);
    } catch (e) {
      message = e instanceof Error ? e.message : '';
    }
    expect(message).toContain('not shaped like an Access secret');
    expect(message).not.toContain(NEW_SECRET);
    expect(() => keychainAdd('cw-x-access-client-id', 'not-an-id', 'id', bin)).toThrow('client id');
  });
});
