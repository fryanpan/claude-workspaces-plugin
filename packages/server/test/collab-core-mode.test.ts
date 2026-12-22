/**
 * Which engine a server puts its boards on: the collab core unless something
 * says otherwise, and what a server upgraded from the old default does with
 * the files that default wrote (`collab-core-switch.ts`).
 *
 * The last case is CI's control. Until the old path is removed the suites
 * run twice, once on each engine (ci.yml), and a run that lost its
 * `CW_COLLAB_CORE_DEFAULT` would quietly test the shipped default twice. So
 * it boots a server with no option, as every other test does, and checks the
 * path a socket took against the engine the job's NAME promises.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collabCoreBoardsPath,
  collabCoreServerPath,
  parseCollabCoreDefault,
} from '../src/collab-core-switch.ts';
import { type ServerHandle, type ServerOptions, createServer } from '../src/server.ts';
import { engineOfJob } from './ci-engine.ts';
import { type Page, appendParagraph, openPage, proseText } from './collab-core-page.ts';
import { waitFor } from './wait-for.ts';
import { seedBoard } from './workspace-seed.ts';

const dirs: string[] = [];
const handles: ServerHandle[] = [];
const pages: Page[] = [];

afterEach(async () => {
  for (const p of pages.splice(0)) p.close();
  for (const h of handles.splice(0)) await h.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function freshDir(): string {
  const dataDir = mkdtempSync(join(tmpdir(), 'collab-core-mode-'));
  dirs.push(dataDir);
  return dataDir;
}

function boot(
  opts: Partial<ServerOptions> = {},
  dataDir = freshDir(),
): {
  handle: ServerHandle;
  base: string;
  dataDir: string;
} {
  const handle = createServer({ port: 0, dataDir, requireSignInToWrite: false, ...opts });
  handles.push(handle);
  return { handle, base: `http://127.0.0.1:${handle.port}`, dataDir };
}

const SWITCHES = ['CW_COLLAB_CORE', 'CW_COLLAB_CORE_DEFAULT'] as const;

/** Boot with exactly these switches in the environment, and no other. The
 *  server reads them once, while it is built. */
function bootWithEnv(
  env: Partial<Record<(typeof SWITCHES)[number], string>>,
  dataDir = freshDir(),
): ReturnType<typeof boot> {
  const before = SWITCHES.map((k) => [k, process.env[k]] as const);
  const put = (k: string, v: string | undefined) => {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  for (const k of SWITCHES) put(k, env[k]);
  try {
    return boot({}, dataDir);
  } finally {
    for (const [k, v] of before) put(k, v);
  }
}

/** The path a doc page's socket really took on this server. */
async function engineSeen(b: ReturnType<typeof boot>, ws: string, docId: string) {
  const doc = page(b.base, `/workspaces/${ws}/docs/${docId}/y`);
  await doc.ready;
  // Control: the socket is open on the doc whichever path serves it.
  expect(b.handle.docStore.peek(docId)?.conns.size).toBeGreaterThan(0);
  return b.handle.collabCore.path.openRooms().includes(docId) ? 'core' : 'old';
}

async function addDoc(base: string, dataDir: string, ws: string): Promise<string> {
  const path = join(dataDir, 'riverbend-notes.md');
  writeFileSync(path, '# Riverbend notes\n\nIntro paragraph.\n');
  const r = await fetch(`${base}/workspaces/${ws}/docs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ docId: 'riverbend-notes', type: 'markdown', sourceUrl: path }),
  });
  expect(r.status).toBe(200);
  return ((await r.json()) as { docId: string }).docId;
}

function page(base: string, path: string): Page {
  const p = openPage(`${base.replace('http', 'ws')}${path}`, base);
  pages.push(p);
  return p;
}

describe('core mode', () => {
  it('puts a new board and its docs on the core with no switch call', async () => {
    const { handle, base, dataDir } = boot({ collabCoreDefault: true });
    const ws = await seedBoard(base, { name: 'Harborlight' });
    const docId = await addDoc(base, dataDir, ws);
    expect(handle.collabCore.switch.usesCore(ws)).toBe(true);
    const board = page(base, `/workspaces/${ws}/y`);
    const doc = page(base, `/workspaces/${ws}/docs/${docId}/y`);
    await Promise.all([board.ready, doc.ready]);
    expect(handle.collabCore.path.openRooms().sort()).toEqual([docId, `ws:${ws}`].sort());
    const r = await fetch(`${base}/workspaces/${ws}?format=json`);
    const record = (await r.json()) as { collabCore?: { active?: boolean } };
    expect(record.collabCore?.active).toBe(true);
  });

  it('control: the same server without it keeps every board on the current code', async () => {
    const { handle, base, dataDir } = boot({ collabCoreDefault: false });
    const ws = await seedBoard(base, { name: 'Harborlight' });
    const docId = await addDoc(base, dataDir, ws);
    const doc = page(base, `/workspaces/${ws}/docs/${docId}/y`);
    await doc.ready;
    expect(handle.collabCore.switch.usesCore(ws)).toBe(false);
    expect(handle.collabCore.path.openRooms()).toEqual([]);
  });

  it('an environment that fixes the core off still wins', async () => {
    const { handle, base } = boot({ collabCoreDefault: true, collabCore: false });
    const ws = await seedBoard(base, { name: 'Harborlight' });
    expect(handle.collabCore.switch.usesCore(ws)).toBe(false);
  });

  it('runs on the engine its CI job names (the control of both modes)', async () => {
    const byEnv = parseCollabCoreDefault(process.env.CW_COLLAB_CORE_DEFAULT) ? 'core' : 'old';
    const b = boot();
    const ws = await seedBoard(b.base, { name: 'Harborlight' });
    const docId = await addDoc(b.base, b.dataDir, ws);
    const seen = await engineSeen(b, ws, docId);
    console.log(
      `[engine] job ${process.env.GITHUB_JOB ?? 'none'}: a server booted with no option served its doc on the ${seen} path`,
    );
    expect(seen).toBe(engineOfJob(process.env) ?? byEnv);
  });
});

describe('a server whose environment names no switch', () => {
  it('puts every board on the core, with nothing switched on by anybody', async () => {
    const b = bootWithEnv({});
    const ws = await seedBoard(b.base, { name: 'Harborlight' });
    const docId = await addDoc(b.base, b.dataDir, ws);
    expect(await engineSeen(b, ws, docId)).toBe('core');
    const r = await fetch(`${b.base}/workspaces/${ws}?format=json`);
    expect(((await r.json()) as { collabCore?: unknown }).collabCore).toEqual({
      active: true,
      on: true,
      serverWide: true,
      fixed: null,
    });
  });

  it.each([
    ['CW_COLLAB_CORE_DEFAULT', { CW_COLLAB_CORE_DEFAULT: 'off' }],
    ['CW_COLLAB_CORE', { CW_COLLAB_CORE: 'off' }],
  ] as const)('is told not to by %s=off', async (_name, env) => {
    const b = bootWithEnv(env);
    const ws = await seedBoard(b.base, { name: 'Harborlight' });
    const docId = await addDoc(b.base, b.dataDir, ws);
    expect(await engineSeen(b, ws, docId)).toBe('old');
  });
});

describe('a server upgraded from the old default, which was off', () => {
  /** A board and a doc made on the old path, by a server since stopped. */
  async function madeOnTheOldPath(): Promise<{ dataDir: string; ws: string; docId: string }> {
    const b = bootWithEnv({ CW_COLLAB_CORE_DEFAULT: 'off' });
    const ws = await seedBoard(b.base, { name: 'Riverbend' });
    const docId = await addDoc(b.base, b.dataDir, ws);
    const old = page(b.base, `/workspaces/${ws}/docs/${docId}/y`);
    await old.ready;
    expect(b.handle.collabCore.path.openRooms()).toEqual([]);
    appendParagraph(old.ydoc, 'Typed before the upgrade');
    const live = b.handle.docStore.peek(docId)?.ydoc;
    if (!live) throw new Error('no live doc');
    await waitFor(() => proseText(live).includes('Typed before the upgrade'), {
      describe: 'the edit on the old server',
    });
    old.close();
    handles.splice(handles.indexOf(b.handle), 1);
    await b.handle.stop();
    return { dataDir: b.dataDir, ws, docId };
  }

  it('moves its boards with their words, and starts their history', async () => {
    const { dataDir, ws, docId } = await madeOnTheOldPath();
    const b = bootWithEnv({}, dataDir);
    expect(b.handle.docHistory.versions(docId)).toEqual([]);
    const doc = page(b.base, `/workspaces/${ws}/docs/${docId}/y`);
    await doc.ready;
    expect(b.handle.collabCore.path.openRooms()).toEqual([docId]);
    expect(proseText(doc.ydoc)).toContain('Typed before the upgrade');
    appendParagraph(doc.ydoc, 'Typed after it');
    // The state it moved with first, then the change.
    await waitFor(() => b.handle.docHistory.versions(docId).length >= 2, {
      describe: 'the first change in its history',
    });
    expect(b.handle.docHistory.versions(docId)[0]?.kind).toBe('base');
  });

  it('keeps the server-wide off somebody saved', async () => {
    const { dataDir, ws, docId } = await madeOnTheOldPath();
    writeFileSync(collabCoreServerPath(dataDir), '{"on":false}\n');
    expect(await engineSeen(bootWithEnv({}, dataDir), ws, docId)).toBe('old');
  });

  it('moves a board the old file did not list as on', async () => {
    const { dataDir, ws, docId } = await madeOnTheOldPath();
    writeFileSync(collabCoreBoardsPath(dataDir), '{"boards":["harborlight"]}\n');
    expect(await engineSeen(bootWithEnv({}, dataDir), ws, docId)).toBe('core');
  });

  it('keeps a board in the off list on the old path', async () => {
    const { dataDir, ws, docId } = await madeOnTheOldPath();
    writeFileSync(collabCoreBoardsPath(dataDir), JSON.stringify({ boards: [], off: [ws] }));
    expect(await engineSeen(bootWithEnv({}, dataDir), ws, docId)).toBe('old');
  });
});

describe('engineOfJob', () => {
  it('reads the job, and refuses a ci.yml job it does not know', () => {
    const ci = (GITHUB_JOB: string) => ({ GITHUB_WORKFLOW: 'CI', GITHUB_JOB });
    expect(engineOfJob(ci('server'))).toBe('old');
    expect(engineOfJob(ci('server-core'))).toBe('core');
    expect(() => engineOfJob(ci('server-renamed'))).toThrow(/server-renamed/);
    expect(engineOfJob({})).toBe(null);
    expect(engineOfJob({ GITHUB_WORKFLOW: 'Renamed', GITHUB_JOB: 'server' })).toBe('old');
    expect(engineOfJob({ GITHUB_WORKFLOW: 'Nightly', GITHUB_JOB: 'ui' })).toBe(null);
  });
});
