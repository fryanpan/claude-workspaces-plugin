/**
 * The tarball `packKit` writes, packed once for the three questions below.
 *
 * What it holds: every entry point the manifest exports, the prebuilt page
 * client among them, and none of this repo's tests or dev-only dependencies.
 *
 * Whether it works: a Worker app outside this repo installs the packed kit
 * and uses `./do` and `./markdown-file` with no shims. It typechecks under a
 * plain tsconfig (no DOM lib, no `allowImportingTsExtensions`), the program it
 * typechecks holds none of the page's DOM code, and neither does its server
 * bundle, which holds no Web Awesome either.
 *
 * Whether a person's agent can use such an app: the second Worker in
 * `fixtures/outside-app/` runs in workerd from the packed kit, and a guest
 * with no login makes a link that connects an agent, which reads the room and
 * adds a note, and is refused what its rights do not include.
 *
 * The app's dependencies are linked from this repo's install, so nothing is
 * fetched. Web Awesome is not linked: a server import of it fails the build.
 */
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { packKit } from '../scripts/pack.ts';
import { until } from './poll.ts';
import { type LocalWorker, startWorker } from './workerd-harness.ts';

const PKG_ROOT = join(import.meta.dirname, '..');
const LINKED = ['yjs', 'lib0', 'y-protocols', '@cloudflare/workers-types'];

let dir: string;
let tarball: string;
let listing: string[];
let app: string;

function readFromTarball(path: string): string {
  const r = spawnSync('tar', ['-xzOf', tarball, `package/${path}`], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout;
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'app-kit-pack-test-'));
  tarball = packKit(dir);
  const r = spawnSync('tar', ['-tzf', tarball], { encoding: 'utf8' });
  listing = r.stdout
    .split('\n')
    .filter(Boolean)
    .map((p) => p.replace(/^package\//, ''));
  app = join(dir, 'app');
  const kit = join(app, 'node_modules/@claude-workspaces/app-kit');
  mkdirSync(kit, { recursive: true });
  const untar = spawnSync('tar', ['-xzf', tarball, '-C', kit, '--strip-components=1'], {
    encoding: 'utf8',
  });
  if (untar.status !== 0) throw new Error(untar.stderr);
  for (const name of LINKED) {
    const target = join(app, 'node_modules', name);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(realpathSync(join(PKG_ROOT, 'node_modules', name)), target, 'dir');
  }
  mkdirSync(join(app, 'src'));
  for (const file of ['worker.ts', 'agent-connect-worker.ts']) {
    copyFileSync(join(PKG_ROOT, 'test/fixtures/outside-app', file), join(app, 'src', file));
  }
  writeFileSync(
    join(app, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'bundler',
        lib: ['ES2022'],
        types: ['@cloudflare/workers-types'],
        strict: true,
        // `tsc --init`'s default. Yjs's own declarations name DOM types.
        skipLibCheck: true,
        noEmit: true,
      },
      include: ['src'],
    }),
  );
}, 120_000);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('the packed kit', () => {
  it('holds a file for every export the manifest names', () => {
    const manifest = JSON.parse(readFromTarball('package.json')) as {
      exports: Record<string, string | Record<string, string>>;
    };
    const missing = Object.values(manifest.exports)
      .flatMap((t) => (typeof t === 'string' ? [t] : Object.values(t)))
      .map((p) => p.replace(/^\.\//, ''))
      .filter((p) => !listing.includes(p));
    expect(missing).toEqual([]);
    expect(listing).toContain('dist/cw-collab.js');
    expect(listing).toContain('dist/cw-collab.mjs');
  });

  it('ships compiled JavaScript and declarations, with no TypeScript source', () => {
    expect(listing.filter((p) => p.endsWith('.ts') && !p.endsWith('.d.ts'))).toEqual([]);
    expect(listing).toContain('lib/do/index.js');
    expect(listing).toContain('lib/do/index.d.ts');
    expect(listing).toContain('lib/access/index.js');
    expect(listing).toContain('lib/do/durable-presence.js');
    // Relative imports name the compiled files, in the code and its types.
    expect(readFromTarball('lib/markdown-file/markdown-file.js')).toMatch(
      /from ["']\.\.\/text\/splice\.js["']/,
    );
    expect(readFromTarball('lib/markdown-file/index.d.ts')).toMatch(
      /from ["']\.\/markdown-file\.js["']/,
    );
  });

  it('carries no tests and no dev-only dependencies', () => {
    expect(listing.filter((p) => p.endsWith('.test.ts'))).toEqual([]);
    const manifest = JSON.parse(readFromTarball('package.json')) as Record<string, unknown>;
    expect(manifest.devDependencies).toBeUndefined();
    expect(manifest.scripts).toBeUndefined();
    expect(Object.keys(manifest.dependencies as object)).not.toContain('@claude-workspaces/core');
  });
});

describe('a Worker app outside this repo', () => {
  it('typechecks against the packed kit with a plain tsconfig, reading no page code', () => {
    const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
    const run = spawnSync(process.execPath, [tsc, '-p', app, '--listFiles'], { encoding: 'utf8' });
    const kit = run.stdout.split('\n').filter((p) => p.includes('@claude-workspaces/app-kit/'));
    expect(run.stderr).toBe('');
    expect(run.stdout).not.toContain('error TS');
    expect(run.status).toBe(0);
    expect(kit.some((p) => p.endsWith('/markdown-file/index.d.ts'))).toBe(true);
    expect(kit.some((p) => p.endsWith('/agent-connect/index.d.ts'))).toBe(true);
    expect(kit.filter((p) => p.includes('/client/'))).toEqual([]);
  }, 60_000);

  it('bundles for workerd with no page code and no Web Awesome', async () => {
    const out = await build({
      entryPoints: [join(app, 'src/worker.ts')],
      absWorkingDir: app,
      bundle: true,
      format: 'esm',
      platform: 'neutral',
      mainFields: ['module', 'main'],
      conditions: ['workerd', 'worker', 'import'],
      write: false,
      metafile: true,
      logLevel: 'silent',
    });
    const inputs = Object.keys(out.metafile.inputs);
    const kit = inputs.filter((p) => p.includes('@claude-workspaces/app-kit/'));
    expect(kit.some((p) => p.includes('/markdown-file/'))).toBe(true);
    expect(kit.filter((p) => p.includes('/client/'))).toEqual([]);
    expect(inputs.filter((p) => p.includes('webawesome'))).toEqual([]);
  }, 60_000);

  it('installs without Web Awesome, which only the theme needs', () => {
    const manifest = JSON.parse(
      readFileSync(join(app, 'node_modules/@claude-workspaces/app-kit/package.json'), 'utf8'),
    ) as {
      dependencies: Record<string, string>;
      peerDependenciesMeta?: Record<string, { optional?: boolean }>;
    };
    expect(Object.keys(manifest.dependencies)).not.toContain('@awesome.me/webawesome');
    expect(manifest.peerDependenciesMeta?.['@awesome.me/webawesome']?.optional).toBe(true);
  });
});

describe('an app with no login, on the packed kit', { timeout: 20_000 }, () => {
  let worker: LocalWorker;

  const start = (stayMs: number, code = 'tide', persist?: string): Promise<LocalWorker> =>
    startWorker(
      'agent-connect-worker.ts',
      { ROOM: 'HarborlightRoom' },
      {
        dir: join(app, 'src'),
        bindings: {
          APP_SECRET: 'harborlight test words, not a real secret',
          GROUP_CODE: code,
          STAY_MS: String(stayMs),
        },
        persist,
      },
    );

  beforeAll(async () => {
    worker = await start(60 * 60_000);
  }, 60_000);

  afterAll(() => worker?.dispose());

  /** A browser that has joined with the group code. */
  async function guest(name?: string, on = worker) {
    const joined = await fetch(`${on.http}/join`, {
      method: 'POST',
      body: JSON.stringify({ code: 'tide', name }),
    });
    const cookie = (joined.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const send = (method: string, path: string, body?: string, origin = on.http) =>
      fetch(`${on.http}${path}`, { method, headers: { cookie, origin }, body });
    const link = async () =>
      ((await (await send('POST', '/my-agent')).json()) as { url: string }).url;
    const paste = async () =>
      ((await (await send('POST', '/my-agent')).json()) as { paste: string }).paste;
    const agentState = async () =>
      ((await (await send('GET', '/my-agent')).json()) as { state: string }).state;
    return { cookie, send, link, paste, agentState };
  }

  /** An agent that knows only the link: it follows the redeem's reply. */
  async function agent(link: string) {
    const res = await fetch(link, { method: 'POST' });
    expect(res.status, await res.clone().text()).toBe(201);
    type Call = { method: string; url: string };
    const reply = (await res.json()) as { key: string; firstRead: Call; calls: Call[] };
    const headers = { authorization: `Bearer ${reply.key}` };
    const send = (method: string, url: string, body?: string) =>
      fetch(new URL(url, link), { method, headers, body });
    return { ...reply, headers, send };
  }

  /** A socket the agent watches the room on, and the code it closed with. */
  function watch(on: LocalWorker, headers: Record<string, string>) {
    // Node's own WebSocket takes headers, which the DOM's type leaves out.
    const Socket = WebSocket as unknown as new (
      url: string,
      init: { headers: Record<string, string> },
    ) => WebSocket;
    const ws = new Socket(`${on.ws}/ws`, { headers });
    const seen = { opened: false, closedWith: 0 };
    ws.addEventListener('open', () => {
      // Ask for the doc, as every client of a room does (an empty sync step
      // 1). A client that never sends learns of a close up to 10s late here.
      ws.send(new Uint8Array([0, 0, 1, 0]));
    });
    ws.addEventListener('message', () => {
      seen.opened = true;
    });
    ws.addEventListener('close', (e) => {
      seen.closedWith = e.code;
    });
    return seen;
  }

  const roomOf = async (res: Response) =>
    (await res.json()) as { text: string; notes: Record<string, { by: string; text: string }> };

  it('takes an agent from a link to reading the room and adding a note', async () => {
    const alice = await guest('Alice');
    await alice.send('PUT', '/text', 'Tide at noon.');
    const link = await alice.link();
    const page = await (await fetch(link)).text();
    expect(page).toContain(`curl -sS -X POST '${link}'`);
    expect(await alice.agentState()).toBe('none');
    const a = await agent(link);
    expect(await alice.agentState()).toBe('waiting');
    const read = await a.send(a.firstRead.method, a.firstRead.url);
    expect((await roomOf(read)).text).toBe('Tide at noon.');
    expect(await alice.agentState()).toBe('connected');
    const [add] = a.calls;
    if (!add) throw new Error('the reply names no way to add a note');
    const noted = await a.send(add.method, add.url, JSON.stringify({ text: 'High water 12:04.' }));
    expect(noted.status).toBe(200);
    const bob = await guest('Bob');
    const { notes } = await roomOf(await bob.send('GET', '/room'));
    expect(Object.values(notes)).toContainEqual({
      by: "Alice's agent",
      text: 'High water 12:04.',
    });
  });

  it('gives the person a request to paste, not a bare link', async () => {
    const paste = await (await guest('Alice')).paste();
    const [said, link] = paste.split(': http');
    expect(said).toBe(
      'Connect to Harborlight as my agent. Open this link and follow the steps on it',
    );
    expect((await fetch(`http${link}`)).status).toBe(200);
  });

  it('refuses the agent an edit, and the text stays', async () => {
    const alice = await guest('Alice');
    await alice.send('PUT', '/text', 'Tide at dusk.');
    const a = await agent(await alice.link());
    const res = await a.send('PUT', '/text', 'Gone.');
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      error: 'right_missing',
      message: expect.stringContaining('Ask your person'),
    });
    expect((await roomOf(await alice.send('GET', '/room'))).text).toBe('Tide at dusk.');
  });

  it('refuses the agent an erase, even of its own note', async () => {
    const alice = await guest('Alice');
    const a = await agent(await alice.link());
    const note = await a.send('POST', '/notes', JSON.stringify({ text: 'Bring a lamp.' }));
    const { id } = (await note.json()) as { id: string };
    const res = await a.send('DELETE', `/notes/${id}`);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'right_missing' });
    expect((await roomOf(await alice.send('GET', '/room'))).notes[id]?.text).toBe('Bring a lamp.');
    // The control: a person can.
    expect((await alice.send('DELETE', `/notes/${id}`)).status).toBe(200);
    expect((await roomOf(await alice.send('GET', '/room'))).notes[id]).toBeUndefined();
  });

  it('closes the agent’s socket and refuses its key when the person disconnects', async () => {
    const alice = await guest();
    const a = await agent(await alice.link());
    const socket = watch(worker, a.headers);
    await until('the socket to open', () => socket.opened);
    expect(await (await alice.send('DELETE', '/my-agent')).json()).toEqual({ ended: true });
    await until('the socket to close', () => socket.closedWith !== 0);
    expect(socket.closedWith).toBe(1008);
    expect((await a.send('GET', '/room')).status).toBe(401);
    expect(await alice.agentState()).toBe('none');
  });

  it('closes the agent’s socket when the person’s own access runs out', async () => {
    // The stay is real time, because the object's alarm is. A loaded runner
    // can outlast a short one before the socket opens; that attempt tested
    // nothing, so try again with a longer stay.
    let closedWith = 0;
    for (const stayMs of [2_000, 8_000, 32_000]) {
      const short = await start(stayMs);
      try {
        const alice = await guest('Alice', short);
        const made = await alice.send('POST', '/my-agent');
        if (made.status !== 201) continue;
        const redeemed = await fetch(((await made.json()) as { url: string }).url, {
          method: 'POST',
        });
        if (redeemed.status !== 201) continue;
        const { key } = (await redeemed.json()) as { key: string };
        const socket = watch(short, { authorization: `Bearer ${key}` });
        await until('the socket to open or fail', () => socket.opened || socket.closedWith !== 0);
        if (!socket.opened) continue;
        await until('the alarm to close it', () => socket.closedWith !== 0, stayMs + 10_000);
        closedWith = socket.closedWith;
        break;
      } finally {
        await short.dispose();
      }
    }
    expect(closedWith).toBe(1008);
  }, 90_000);

  it('ends every guest, link and agent when the group code changes', async () => {
    const persist = join(dir, 'kept-storage');
    const restart = (code: string) => start(60 * 60_000, code, persist);
    let on = await restart('tide');
    try {
      const alice = await guest('Alice', on);
      const a = await agent(await alice.link());
      const bobsLink = new URL(await (await guest('Bob', on)).link()).pathname;
      const statuses = async () => ({
        agent: (await fetch(`${on.http}/room`, { headers: a.headers })).status,
        guest: (await fetch(`${on.http}/room`, { headers: { cookie: alice.cookie } })).status,
        link: (await fetch(`${on.http}${bobsLink}`)).status,
      });
      // The same code after a restart: everything was kept.
      await on.dispose();
      on = await restart('tide');
      expect(await statuses()).toEqual({ agent: 200, guest: 200, link: 200 });
      await on.dispose();
      on = await restart('ebb');
      expect(await statuses()).toEqual({ agent: 401, guest: 401, link: 410 });
    } finally {
      await on.dispose();
    }
  }, 60_000);

  it('makes no link for a page on another site', async () => {
    const alice = await guest('Alice');
    const res = await alice.send('POST', '/my-agent', undefined, 'https://saltmarsh.example');
    expect(res.status).toBe(403);
  });
});
