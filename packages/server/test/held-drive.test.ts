/**
 * The server while macOS holds every `open` on the external drive.
 *
 * On 17 and 18 December the Mac showed a "may read the external drive"
 * prompt. Until somebody answered it, the server's only JavaScript thread sat
 * in `openat`, and no board answered. Here the real `bin.ts` runs in a child
 * process whose opens under one folder wait on a pipe nobody writes to
 * (`harness/held-drive.preload.ts`). That folder holds the server's home
 * folder, a bound doc, a mounted folder and a mock.
 *
 * The evidence is order, not time: every answer must arrive before the hold
 * is let go. A timer lets go late, so a server that is stuck gives a failing
 * test rather than one that never ends.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { type ChildProcess, execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prose } from '@claude-workspaces/core';
import { DOC_METADATA_SCHEMA_PATH } from '../../core/src/doc-metadata-schema.ts';
import { type BootedBin, bootBin, stopBin } from './boot-bin.ts';
import { makeFifo, releaseFifo } from './fifo.ts';
import { HELD_DRIVE_CONTROL, HELD_DRIVE_ROOT } from './harness/held-drive.preload.ts';
import { waitFor, waitForFile } from './wait-for.ts';
import { type YPage, openYPage } from './y-page.ts';

const PRELOAD = join(import.meta.dir, 'harness', 'held-drive.preload.ts');
/** Lets go of a server that is stuck, long after one that is not has answered. */
const VALVE_MS = 40_000;

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'cw-held-drive-')));
const drive = join(scratch, 'drive');
const control = join(scratch, 'control');
const gate = join(control, 'gate');
const children: ChildProcess[] = [];

const project = join(drive, 'harborlight');
const mounted = join(project, 'docs', 'mocks');
const boundDoc = join(project, 'docs', 'notes.md');
/** Opened for the first time during a hold. */
const planDoc = join(project, 'docs', 'plan.md');
/** Not on the drive. */
const otherDoc = join(scratch, 'other.md');
const mock = join(drive, 'scratch', 'home.html');
/** A mock that is not HTML has no stored copy. */
const picture = join(drive, 'scratch', 'map.svg');

let booted: BootedBin;
let said = '';
let ws = '';
let fileId = '';

const git = (...args: string[]) =>
  execFileSync('git', ['-C', project, ...args], {
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
      GIT_AUTHOR_NAME: 'Alice',
      GIT_AUTHOR_EMAIL: 'alice@example.invalid',
      GIT_COMMITTER_NAME: 'Alice',
      GIT_COMMITTER_EMAIL: 'alice@example.invalid',
    },
  });

const boot = async () => {
  booted = await bootBin({
    dataDir: join(scratch, 'data'),
    children,
    preload: PRELOAD,
    env: { HOME: join(drive, 'home'), [HELD_DRIVE_ROOT]: drive, [HELD_DRIVE_CONTROL]: control },
  });
  booted.child.stderr?.on('data', (b: Buffer) => {
    said += b.toString();
  });
};

const ask = (path: string, init: RequestInit = {}) =>
  fetch(`${booted.base}${path}`, {
    ...init,
    headers: { host: `localhost:${booted.port}`, 'content-type': 'application/json' },
  });
const post = (path: string, body: unknown) =>
  ask(path, { method: 'POST', body: JSON.stringify(body) });

const holdOn = () => writeFileSync(join(control, 'on'), '');
let releasing: ReturnType<typeof setInterval> | undefined;
/** End the hold, and keep answering the pipe for any call that read the flag
 *  just before it went. */
const letGo = () => {
  if (existsSync(join(control, 'on'))) unlinkSync(join(control, 'on'));
  releasing ??= setInterval(() => releaseFifo(gate), 20);
};
const heldCalls = (kind: 'sync' | 'async') =>
  (existsSync(join(control, 'log')) ? readFileSync(join(control, 'log'), 'utf8') : '')
    .split('\n')
    .filter((l) => l.startsWith(`${kind} `));

/** What must answer while the drive does not, each with its status. */
const statuses = async () => {
  const got: [name: string, status: number][] = [];
  for (const [name, path] of [
    ['health', '/api/deploy'],
    ['metrics', '/api/metrics'],
    ['Home', '/'],
    ['board', `/workspaces/${ws}`],
    ['board data', `/workspaces/${ws}?format=json`],
    ['another doc', `/workspaces/${ws}/docs/other?format=json`],
  ] as const) {
    got.push([name, (await ask(path)).status]);
  }
  return got;
};
let usual: Awaited<ReturnType<typeof statuses>> = [];

beforeAll(async () => {
  for (const d of [control, mounted, join(drive, 'scratch')]) mkdirSync(d, { recursive: true });
  const home = join(drive, 'home', '.claude');
  mkdirSync(join(home, 'claude-workspaces'), { recursive: true });
  mkdirSync(join(home, 'plugins'), { recursive: true });
  writeFileSync(join(home, 'plugins', 'installed_plugins.json'), '{"plugins":{}}');
  writeFileSync(
    join(home, 'claude-workspaces', 'server.json'),
    JSON.stringify({ port: 1, pid: process.pid }),
  );
  writeFileSync(otherDoc, '# Other\n\nRiverbend.\n');
  makeFifo(gate);

  writeFileSync(boundDoc, '---\nstatus: draft\n---\n\n# Notes\n\nThe first version.\n');
  mkdirSync(join(project, '.workspaces'));
  writeFileSync(join(project, DOC_METADATA_SCHEMA_PATH), '{"fields":[]}');
  writeFileSync(planDoc, '# Plan\n\nThe first plan.\n');
  writeFileSync(join(mounted, 'report.txt'), 'Saltmarsh report');
  writeFileSync(mock, '<!doctype html><title>Home</title><p>round one</p>');
  writeFileSync(picture, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  execFileSync('git', ['init', '-q', '-b', 'main', project]);
  git('remote', 'add', 'origin', 'https://github.example/user/harborlight.git');
  git('add', '.');
  git('commit', '-q', '-m', 'init');

  await boot();
  const made = await post('/workspaces', { name: 'Harborlight' });
  ws = ((await made.json()) as { workspace: { id: string } }).workspace.id;
  for (const doc of [
    { docId: 'notes', type: 'markdown', sourceUrl: boundDoc },
    { docId: 'plan', type: 'markdown', sourceUrl: planDoc },
    { docId: 'home', type: 'mockup', sourceUrl: mock },
    { docId: 'map', type: 'mockup', sourceUrl: picture },
    { docId: 'other', type: 'markdown', sourceUrl: otherDoc },
  ]) {
    expect((await post(`/workspaces/${ws}/docs`, doc)).status).toBe(200);
  }
  expect((await post('/api/mounts', { path: mounted })).status).toBe(200);
  const files = await ask(`/api/mounts/files?path=${encodeURIComponent(mounted)}`);
  fileId = ((await files.json()) as { files: { fileId: string }[] }).files[0]?.fileId ?? '';
  expect(fileId).not.toBe('');
  // The mock is opened once, so a stored copy of it exists.
  expect((await ask(`/workspaces/${ws}/mockups/home?cw-frame=1`)).status).toBe(200);
  expect((await ask(`/workspaces/${ws}/mockups/map?cw-frame=1`)).status).toBe(200);
  usual = await statuses();
  await stopBin(booted.child);
}, 120_000);

afterAll(async () => {
  letGo();
  for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
  clearInterval(releasing);
  rmSync(scratch, { recursive: true, force: true });
});

describe('the external drive holds every open', () => {
  it('leaves the rest of the server answering, and recovers when it ends', async () => {
    // A fresh server, so that nothing on the drive has been read yet.
    await boot();
    const notes = `/workspaces/${ws}/docs/notes`;
    const events: string[] = [];
    holdOn();
    // The server asks the drive once a second. From the first ask that is not
    // answered, a request waits at the door. A synchronous open in the moment
    // before it still stops the server, which is the part left over.
    await waitFor(() => heldCalls('async').length > 0, {
      describe: 'the server to ask the drive',
    });
    const valve = setTimeout(() => {
      events.push('let go');
      console.error('the server was stuck on:', heldCalls('sync'), heldCalls('async'));
      letGo();
    }, VALVE_MS);

    // What a person and an agent ask for from the drive itself.
    const onTheDrive = [
      `/workspaces/${ws}/mockups/home?cw-frame=1`,
      notes,
      `${notes}?format=json`,
      `${notes}/metadata`,
      `/mounts/${fileId}`,
      `/mounts/${fileId}/raw`,
      `/api/mounts/files?path=${encodeURIComponent(mounted)}`,
    ];
    const first = onTheDrive.map((path) => ask(path).then((r) => r.status));
    const during = await statuses();
    events.push('answered while the drive was being asked');

    await waitFor(() => said.includes('[held-drives] holding'), {
      timeout: 30_000,
      describe: 'the server to say that the drive is held',
    });
    await Promise.all(first);
    events.push('the drive’s own addresses answered');

    // Work that reads the drive in ways too rare to have been moved off the
    // main thread: it is refused now, not waited for.
    await post('/api/mounts', { path: join(project, 'docs') });
    await post(`/workspaces/${ws}/docs`, { docId: 'late', type: 'mockup', sourceUrl: mock });
    // Each says that the file cannot be had now, never that it is gone.
    const unavailable = [
      await post(`/workspaces/${ws}/docs/notes/reparse_from_disk`, {}),
      await ask(`/workspaces/${ws}/mockups/map?cw-frame=1`),
      await ask(`/api/mounts/files?path=${encodeURIComponent(mounted)}`),
      await ask(`/mounts/${fileId}/raw`),
    ];
    expect(unavailable.map((r) => r.status)).toEqual([503, 503, 503, 503]);
    const later = await statuses();
    events.push('answered with the drive known to be held');

    // The doc still has its words, and the mock shows its stored copy.
    expect(await (await ask(`${notes}/content`)).text()).toContain('first version');
    const shown = await ask(`/workspaces/${ws}/mockups/home?cw-frame=1`);
    expect(await shown.text()).toContain('round one');
    events.push('the mock showed its stored copy');

    clearTimeout(valve);
    writeFileSync(mock, '<!doctype html><title>Home</title><p>round two</p>');
    writeFileSync(boundDoc, '---\nstatus: draft\n---\n\n# Notes\n\nThe second version.\n');
    events.push('let go');
    letGo();

    // Nothing on the main thread asked the drive for anything.
    expect(heldCalls('sync')).toEqual([]);
    expect(events).toEqual([
      'answered while the drive was being asked',
      'the drive’s own addresses answered',
      'answered with the drive known to be held',
      'the mock showed its stored copy',
      'let go',
    ]);
    // Health is 501 in a test: this server has nothing to deploy with. The
    // answer still reads the drive, for who holds the discovery file.
    expect(usual.map(([, status]) => status)).toEqual([501, 200, 200, 200, 200, 200]);
    expect(during).toEqual(usual);
    expect(later).toEqual(usual);

    // Recovery: the same addresses, now with what is on the drive.
    await waitFor(
      async () =>
        (await (await ask(`/workspaces/${ws}/mockups/home?cw-frame=1`)).text()).includes(
          'round two',
        ),
      { timeout: 30_000, interval: 50, describe: 'the mock to show the file again' },
    );
    await waitFor(
      async () => (await (await ask(`${notes}/content`)).text()).includes('second version'),
      { timeout: 30_000, interval: 50, describe: 'the bound doc to read its file again' },
    );
    const again = await ask(`/api/mounts/files?path=${encodeURIComponent(mounted)}`);
    expect(((await again.json()) as { files: unknown[] }).files).toHaveLength(1);
    await waitFor(async () => (await ask(`/mounts/${fileId}/raw`)).status === 200, {
      timeout: 30_000,
      interval: 50,
      describe: 'the mounted file to be served again',
    });
    await stopBin(booted.child);
  }, 180_000);

  it('opens and takes edits over a doc’s socket, and saves them when it ends', async () => {
    clearInterval(releasing);
    releasing = undefined;
    rmSync(join(control, 'log'), { force: true });
    await boot();
    const pages: YPage[] = [];
    const openPage = async (docId: string) => {
      const page = openYPage(`ws://127.0.0.1:${booted.port}/workspaces/${ws}/docs/${docId}/y`);
      pages.push(page);
      await page.synced();
      return page;
    };
    const type = (page: YPage, words: string) =>
      prose.getProseFragment(page.ydoc).push(prose.parseMarkdownBlocks(`${words}\n`));
    const words = (page: YPage) =>
      prose.serializeFragmentToMarkdown(prose.getProseFragment(page.ydoc));

    const notes = await openPage('notes');
    const other = await openPage('other');
    type(notes, 'Alice before the hold.');
    // In the file, so the doc is bound to it.
    await waitForFile(boundDoc, (t) => t.includes('Alice before the hold.'), { timeout: 30_000 });

    const from = said.length;
    holdOn();
    await waitFor(() => said.slice(from).includes('[held-drives] holding'), {
      timeout: 30_000,
      describe: 'the server to say that the drive is held',
    });
    const events: string[] = [];
    const valve = setTimeout(() => {
      events.push('let go');
      console.error('MEASURE child exit code:', booted.child.exitCode);
      console.error('MEASURE last output:', said.slice(-1500));
      console.error('the server was stuck on:', heldCalls('sync'), heldCalls('async'));
      letGo();
    }, VALVE_MS);
    // The repository's settings change, so what the server remembers of them
    // is out of date and which project the doc is in cannot be read.
    git('config', 'harborlight.note', 'changed');

    const second = await openPage('notes');
    const plan = await openPage('plan');
    expect(words(second)).toContain('Alice before the hold.');
    expect(words(plan)).toContain('The first plan.');
    type(second, 'Bob during the hold.');
    type(plan, 'Alice during the hold.');
    await second.synced();
    await plan.synced();
    await waitFor(() => words(notes).includes('Bob during the hold.'), {
      describe: 'the edit to reach the page already open',
    });
    // A doc on the other disk is edited last and still saved, so the two
    // edits above have had their turn to be written too.
    type(other, 'Bob on the other disk.');
    await waitForFile(otherDoc, (t) => t.includes('Bob on the other disk.'), { timeout: 30_000 });
    expect(readFileSync(boundDoc, 'utf8')).not.toContain('during the hold');
    expect(readFileSync(planDoc, 'utf8')).not.toContain('during the hold');
    expect((await ask(`/workspaces/${ws}?format=json`)).status).toBe(200);
    expect(booted.child.exitCode).toBeNull();
    expect(heldCalls('sync')).toEqual([]);
    clearTimeout(valve);
    events.push('edited and answered');
    letGo();
    expect(events).toEqual(['edited and answered']);

    await waitForFile(boundDoc, (t) => t.includes('Bob during the hold.'), { timeout: 30_000 });
    await waitForFile(planDoc, (t) => t.includes('Alice during the hold.'), { timeout: 30_000 });
    expect(readFileSync(boundDoc, 'utf8')).toContain('second version');
    expect(readFileSync(planDoc, 'utf8')).toContain('The first plan.');
    for (const page of pages) page.close();
    await stopBin(booted.child);
  }, 180_000);
});
