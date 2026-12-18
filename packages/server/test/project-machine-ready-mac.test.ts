/**
 * What `bun run machine:ready` reads on the Mac
 * (`infra/project-machine/ready-mac.ts`): Home's list and config, the org
 * relay's config and logs, and the signed release. Every file is a fixture in
 * a temp home and every server a function. No token and no message text may
 * come back.
 */
import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { relayPaths } from '../../../infra/org-relay/install.ts';
import { type MacIo, messagesBetween, readMac } from '../../../infra/project-machine/ready-mac.ts';
import { signChannel, tarballName } from '../../../infra/project-machine/release-manifest.ts';
import { generateAnswerKeys } from '../src/auth/home-answer-signature.ts';
import { GIT_RELAY_CONFIG } from '../src/git-relay/config.ts';

const tmp = mkdtempSync(join(tmpdir(), 'machine-ready-mac-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const BOARD = 'w-harbor';
const ORIGIN = 'origin.harborlight.example';
const ADDRESS = 'https://harborlight.example';
const HOME_TOKEN = 'at2.id.agent-team-lead.home-sekrit';
const RELAY_TOKEN = 'at2.id.agent-relay.relay-sekrit';
const BODY = 'the words of a held message';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

const release = generateKeyPairSync('ed25519');
const answer = generateAnswerKeys();
const COMMIT = 'b'.repeat(40);
const channel = signChannel(
  {
    schema: 1,
    commit: COMMIT,
    serial: 1994,
    tarball: tarballName(COMMIT),
    sha256: 'a'.repeat(64),
    size: 10,
    bun: '1.3.4',
    lockSha256: 'c'.repeat(64),
    publishedAt: '2026-12-18T00:00:00Z',
  },
  release.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
);

let home = '';
let asked: Array<{ url: string; bearer: string | null }> = [];

function put(path: string, value: unknown, mode = 0o600): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
  chmodSync(path, mode);
  return path;
}

const seat = (server: string, board: string, agentId: string) => ({
  server,
  board,
  agentId,
  outboxDoc: `task:${agentId}-out`,
  inboxDoc: `task:${agentId}-in`,
  crossOrganization: true,
});

const relayConfig = () => ({
  servers: {
    mac: {
      organization: 'home',
      baseUrl: 'http://127.0.0.1:8787',
      bearers: { 'w-river': RELAY_TOKEN },
    },
    harborlight: {
      organization: 'harborlight',
      baseUrl: ADDRESS,
      accessInFront: false,
      bearers: { [BOARD]: RELAY_TOKEN },
    },
  },
  seats: {
    workspaces: seat('mac', 'w-river', 'agent-workspaces'),
    'harborlight-lead': seat('harborlight', BOARD, 'agent-harborlight-lead'),
  },
});

const homeConfig = (keyPath?: string) => ({
  address: 'https://one.example',
  self: 'origin.mac.example',
  boardOrigins: { [ORIGIN]: [BOARD] },
  boardTokens: { [BOARD]: HOME_TOKEN },
  addresses: { [ORIGIN]: ADDRESS },
  ...(keyPath ? { answerKeys: { [ORIGIN]: keyPath } } : {}),
});

beforeEach(() => {
  home = mkdtempSync(join(tmp, 'home-'));
  asked = [];
});

function io(over: Partial<MacIo> = {}): MacIo {
  let t = 0;
  return {
    home,
    homeRemotes: undefined,
    clock: () => t,
    relayRunning: () => true,
    publicKey: () => release.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    fetch: async (url, init) => {
      asked.push({ url, bearer: new Headers(init?.headers).get('authorization') });
      t += 250;
      if (url.endsWith('/api/home-remotes'))
        return Response.json({ boards: [{ boardId: BOARD, reached: true, waiting: 2 }] });
      if (url.endsWith('/channel.json')) return new Response(channel);
      if (url.includes('/threads')) return Response.json({ threads: [] });
      return Response.json({ rows: [] });
    },
    ...over,
  };
}

describe('the Mac’s reads', () => {
  it('reads a healthy Mac, and gives back no token', async () => {
    const key = put(join(home, 'key.pem'), answer.privateKey);
    const homeRemotes = put(join(home, 'remotes.json'), homeConfig(key));
    put(relayPaths(home).config, relayConfig());
    const m = await readMac(io({ homeRemotes }), 'harborlight', BOARD);
    expect(m).toMatchObject({
      boards: [{ boardId: BOARD, reached: true }],
      homeConfig: {
        state: 'ok',
        listed: true,
        key: 'ok',
        // The same digests the machine makes of the same two public values.
        keySha: sha(answer.publicKey),
        addressSha: sha(ADDRESS),
      },
      publicPage: [250, 250, 250].map((ms) => ({ status: 200, ms })),
      relay: {
        state: 'ok',
        running: true,
        project: { id: 'harborlight-lead', board: BOARD, answered: true },
        workspaces: { id: 'workspaces', answered: true },
      },
      release: { commit: COMMIT, serial: 1994 },
    });
    expect(JSON.stringify(m)).not.toContain('sekrit');
    // A few requests, to the project's own address, with Home's token.
    const feed = asked.filter((a) => a.url.endsWith('/home-feed'));
    expect(feed).toHaveLength(3);
    expect(new Set(feed.map((a) => `${a.url} ${a.bearer}`))).toEqual(
      new Set([`${ADDRESS}/workspaces/${BOARD}/home-feed Bearer ${HOME_TOKEN}`]),
    );
  });

  it('times the board with the value Home renewed its token to', async () => {
    const homeRemotes = put(join(home, 'remotes.json'), homeConfig());
    put(relayPaths(home).homeRenewed, { [BOARD]: { value: 'at2.renewed', from: sha(HOME_TOKEN) } });
    await readMac(io({ homeRemotes }), 'harborlight', BOARD);
    expect(asked.find((a) => a.url.endsWith('/home-feed'))?.bearer).toBe('Bearer at2.renewed');
  });

  it('reports a key that is missing, or that others can read', async () => {
    const keyOf = async (path?: string) => {
      const homeRemotes = put(join(home, 'remotes.json'), homeConfig(path));
      const { homeConfig: c } = await readMac(io({ homeRemotes }), 'harborlight', BOARD);
      return c.state === 'ok' ? [c.key, c.keySha] : c.state;
    };
    expect(await keyOf()).toEqual(['none', null]);
    expect(await keyOf(put(join(home, 'open.pem'), answer.privateKey, 0o644))).toEqual([
      'refused',
      null,
    ]);
    expect(await keyOf(join(home, 'gone.pem'))).toEqual(['refused', null]);
  });

  it('reports a config it was not given, one it refuses, and a relay with none', async () => {
    const given = async (homeRemotes: string | undefined) =>
      (await readMac(io({ homeRemotes }), 'harborlight', BOARD)).homeConfig.state;
    expect(await given(undefined)).toBe('unset');
    expect(await given(put(join(home, 'open.json'), homeConfig(), 0o644))).toBe('refused');
    expect((await readMac(io(), 'harborlight', BOARD)).relay).toEqual({ state: 'absent' });
    put(relayPaths(home).config, relayConfig(), 0o644);
    expect((await readMac(io(), 'harborlight', BOARD)).relay).toEqual({ state: 'refused' });
  });

  it('finds no seat for a project the relay does not know', async () => {
    put(relayPaths(home).config, relayConfig());
    const { relay } = await readMac(io(), 'saltmarsh', BOARD);
    expect(relay).toMatchObject({ project: null, workspaces: { id: 'workspaces' } });
  });

  it('reads nothing as nothing when no server answers or the release is not signed by our key', async () => {
    put(relayPaths(home).config, relayConfig());
    const down = await readMac(
      io({
        fetch: async () => {
          throw new Error('refused');
        },
      }),
      'harborlight',
      BOARD,
    );
    expect(down).toMatchObject({
      boards: null,
      release: null,
      relay: { project: { answered: false }, workspaces: { answered: false } },
    });
    const other = generateKeyPairSync('ed25519').publicKey;
    const forged = await readMac(
      io({ publicKey: () => other.export({ type: 'spki', format: 'pem' }).toString() }),
      'harborlight',
      BOARD,
    );
    expect(forged.release).toBeNull();
  });
});

describe('a file on the Mac that cannot be read', () => {
  it('is unread for its own check, and the others are still read', async () => {
    // A folder where the file should be: there, and not readable as one.
    mkdirSync(join(home, 'remotes.json'));
    mkdirSync(relayPaths(home).config, { recursive: true });
    mkdirSync(join(home, GIT_RELAY_CONFIG), { recursive: true });
    const m = await readMac(io({ homeRemotes: join(home, 'remotes.json') }), 'harborlight', BOARD);
    expect(m).toMatchObject({
      relay: { state: 'unread' },
      homeConfig: { state: 'unread' },
      gitRepos: null,
      release: { commit: COMMIT },
    });
  });

  it('is unread when it is one of the relay’s logs', async () => {
    put(relayPaths(home).config, relayConfig());
    mkdirSync(join(relayPaths(home).stateDir, 'relay-log.jsonl'), { recursive: true });
    expect((await readMac(io(), 'harborlight', BOARD)).relay).toEqual({ state: 'unread' });
  });
});

describe('the repos the Mac’s git relay lists', () => {
  it('names the project’s own, and none when the file or the project is missing', async () => {
    const repos = async () => (await readMac(io(), 'harborlight', BOARD)).gitRepos;
    expect(await repos()).toEqual([]);
    const listed = (name: string) => ({
      projects: {
        [name]: {
          baseUrl: ADDRESS,
          workspaceId: BOARD,
          accessInFront: false,
          repos: [{ repo: 'alice/harborlight' }],
        },
      },
    });
    put(join(home, GIT_RELAY_CONFIG), listed('harborlight'));
    expect(await repos()).toEqual(['alice/harborlight']);
    put(join(home, GIT_RELAY_CONFIG), listed('saltmarsh'));
    expect(await repos()).toEqual([]);
  });
});

describe('the relay’s messages between the two seats', () => {
  const entry = (from: string, to: string, n: number, verdict: string) => ({
    ts: n,
    id: `${from}:t-${n}`,
    from,
    to,
    verdict,
    reason: BODY,
  });

  it('takes the last verdict each way, what is held, and what could not be delivered', () => {
    const out = messagesBetween('harborlight-lead', 'workspaces', {
      log: [
        entry('workspaces', 'harborlight-lead', 1, 'delivered'),
        entry('harborlight-lead', 'workspaces', 2, 'held'),
        entry('harborlight-lead', 'workspaces', 3, 'held'),
        entry('harborlight-lead', 'workspaces', 2, 'released'),
        // Another project's, which are none of this one's.
        entry('workspaces', 'saltmarsh-lead', 4, 'refused'),
      ],
      held: [
        { ...entry('harborlight-lead', 'workspaces', 2, 'held'), text: BODY },
        { ...entry('harborlight-lead', 'workspaces', 3, 'held'), text: BODY },
        { ...entry('saltmarsh-lead', 'workspaces', 5, 'held'), text: BODY },
      ],
      output: [
        '[relay] running: 3 seats on 3 servers',
        '[relay] delivery of workspaces:t-1 to harborlight-lead failed; will retry',
        '[relay] delivery of workspaces:t-9 to harborlight-lead failed; will retry',
        '[relay] delivery of workspaces:t-8 to saltmarsh-lead failed; will retry',
      ].join('\n'),
    });
    expect(out).toEqual({
      toProject: { id: 'workspaces:t-1', verdict: 'delivered' },
      toWorkspaces: { id: 'harborlight-lead:t-2', verdict: 'released' },
      held: ['harborlight-lead:t-3'],
      failing: ['workspaces:t-9'],
    });
    expect(JSON.stringify(out)).not.toContain(BODY);
  });

  it('has no last message where none has gone', () => {
    const out = messagesBetween('harborlight-lead', 'workspaces', {
      log: [],
      held: [],
      output: '',
    });
    expect(out).toEqual({ toProject: null, toWorkspaces: null, held: [], failing: [] });
  });
});
