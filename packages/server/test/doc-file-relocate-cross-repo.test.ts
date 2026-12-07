/**
 * Moving a bound doc into ANOTHER git repository on this machine, over the
 * real route, two real repos and the real write-back.
 *
 * A peer drafts in a private repo and publishes from a public one, and a doc
 * moved between the two must keep its id, its open and resolved threads and
 * their anchors. The old file is left where it was: across repositories the
 * server writes the new file and never deletes the old one.
 *
 * The scope a destination must pass is the one the route already holds a
 * caller to: a walled lead may only reach paths under its own board's roots
 * (`leadWritable`). The refusal sits beside a success on the same server, so
 * it cannot be a check that never ran.
 *
 * All fixtures synthetic (Harborlight drafts, Riverbend publishes).
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prose } from '@claude-workspaces/core';
import { rootView } from '../src/bound-root-view.ts';
import { relocateDocFile } from '../src/doc-file-relocate.ts';
import { docKeyForPath } from '../src/doc-key.ts';
import { DEFAULT_DOC_STORE_TIMINGS, DOC_STORE_TIMINGS } from '../src/doc-store-timings.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { boundFiles } from '../src/slow-fs.ts';
import { pastWriteBack, waitFor } from './wait-for.ts';
import { seedBoard } from './workspace-seed.ts';

const AGENT = { id: 'agent:harborlight', name: 'Harborlight Agent', kind: 'agent' };
const ORIGINAL =
  '# Dock notes\n\nThe pier needs amber lamps before winter.\n\nPaint the bollards red.\n';

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  }).trim();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Make the move's read of `path` answer only after `before` resolves, the
 *  way a slow disk would, or answer that no file is there. Returns the undo. */
function holdReadOf(path: string, before: () => Promise<unknown> | 'missing'): () => void {
  const guards = boundFiles.guards;
  const real = guards.read;
  guards.read = async function (this: typeof guards, p: string) {
    if (p === path) {
      const wait = before();
      if (wait === 'missing') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      await wait;
    }
    return real.call(this, p);
  } as typeof guards.read;
  return () => {
    guards.read = real;
  };
}

type ThreadRow = {
  id: string;
  status?: string;
  comments: unknown[];
  anchor: { snippet?: { text: string } };
};

describe('move_doc_file into another git repository', () => {
  let handle: ServerHandle;
  let dataDir: string;
  let drafts: string;
  let published: string;
  let plain: string;
  let WS = '';

  const send = (method: string, path: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${handle.port}${path}`, {
      method,
      headers: { host: `localhost:${handle.port}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const ok = async (res: Response): Promise<Record<string, unknown>> => {
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  };
  const docPath = (docId: string, rest = '') =>
    `/workspaces/${WS}/docs/${encodeURIComponent(docId)}${rest}`;
  const moveFile = (docId: string, path: unknown, mode: unknown) =>
    send('POST', docPath(docId, '/move-file'), { path, mode });
  const bind = async (name: string, file: string): Promise<string> => {
    const created = await ok(
      await send('POST', `/workspaces/${WS}/docs`, {
        docId: name,
        type: 'markdown',
        sourceUrl: file,
        title: name,
      }),
    );
    return String((created.meta as { docId?: string } | undefined)?.docId ?? created.docId);
  };
  const thread = async (docId: string, find: string, text: string): Promise<string> => {
    const found = await ok(
      await send('POST', docPath(docId, '/threads/by_find'), { author: AGENT, text, find }),
    );
    return String((found.thread as { id: string }).id);
  };
  const threads = async (docId: string): Promise<ThreadRow[]> =>
    ((await ok(await send('GET', docPath(docId, '/threads')))) as { threads: ThreadRow[] }).threads;

  beforeEach(async () => {
    // A loaded CI runner took 437ms over one poll stat, past the scaled 300ms
    // deadline; the file was quarantined and the move answered "unreadable"
    // (server-core (3), 7 Dec). No case here is about slow files, so pool
    // calls get the production deadline.
    boundFiles.deadlineMs = DEFAULT_DOC_STORE_TIMINGS.boundReadDeadlineMs;
    dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'cw-xrepo-data-')));
    drafts = realpathSync(mkdtempSync(join(tmpdir(), 'cw-xrepo-drafts-')));
    published = realpathSync(mkdtempSync(join(tmpdir(), 'cw-xrepo-public-')));
    plain = realpathSync(mkdtempSync(join(tmpdir(), 'cw-xrepo-plain-')));
    for (const repo of [drafts, published]) {
      git(repo, 'init', '-q');
      writeFileSync(join(repo, 'README.md'), '# Readme\n');
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'base');
    }
    writeFileSync(join(drafts, 'dock-notes.md'), ORIGINAL);
    handle = createServer({ port: 0, dataDir });
    WS = await seedBoard(`http://127.0.0.1:${handle.port}`, { name: 'Harborlight' });
  });

  afterEach(async () => {
    boundFiles.deadlineMs = DOC_STORE_TIMINGS.boundReadDeadlineMs;
    await handle.stop();
    for (const dir of [dataDir, drafts, published, plain])
      rmSync(dir, { recursive: true, force: true });
  });

  it('move: keeps the id, open and resolved threads and their anchors, and leaves the old file in place', async () => {
    const oldFile = join(drafts, 'dock-notes.md');
    const docId = await bind('dock-notes', oldFile);
    const open = await thread(docId, 'amber lamps', 'Which supplier carries amber lamps?');
    const done = await thread(docId, 'bollards red', 'Red or ochre?');
    await ok(await send('POST', docPath(docId, `/threads/${done}/resolve`), { author: AGENT }));
    const before = await threads(docId);
    // CONTROL: both threads exist, one of them resolved, before the move.
    const statusOf = (rows: ThreadRow[]) => Object.fromEntries(rows.map((t) => [t.id, t.status]));
    expect(statusOf(before)).toEqual({ [open]: 'open', [done]: 'resolved' });
    const oldKey = handle.docStore.repos.primaryKeyFor(docId);
    expect(oldKey).toBeDefined();

    const newFile = join(published, 'posts', 'dock-notes.md');
    const moved = await ok(await moveFile(docId, newFile, 'move'));
    expect(moved).toMatchObject({
      ok: true,
      docId,
      mode: 'move',
      path: newFile,
      previousPath: oldFile,
      relPath: 'posts/dock-notes.md',
    });
    expect(readFileSync(newFile, 'utf8')).toContain('amber lamps');
    // Never hard-deleted: the old file stays, as it was.
    expect(readFileSync(oldFile, 'utf8')).toBe(ORIGINAL);
    // The repo+path address is the new repository's, and the old one still
    // opens this doc.
    const newKey = handle.docStore.repos.primaryKeyFor(docId);
    expect(newKey?.endsWith('posts/dock-notes.md')).toBe(true);
    expect(newKey).not.toBe(oldKey);
    expect(handle.docStore.repos.docIdFor(oldKey ?? '')).toBe(docId);

    await handle.stop();
    handle = createServer({ port: 0, dataDir });

    const meta = (await ok(await send('GET', docPath(docId, '?format=json')))).meta as {
      sourceUrl?: string;
    };
    expect(meta.sourceUrl).toBe(newFile);
    const after = await threads(docId);
    expect(after).toHaveLength(before.length);
    const anchors = Object.fromEntries(after.map((t) => [t.id, t.anchor.snippet?.text]));
    expect(anchors).toEqual({ [open]: 'amber lamps', [done]: 'bollards red' });
    expect(statusOf(after)).toEqual({ [open]: 'open', [done]: 'resolved' });

    // An anchored edit lands in the new file, and the old file is left alone.
    await ok(
      await send('POST', docPath(docId, `/threads/${open}/rewrite_region`), {
        replacement: 'sodium lamps',
      }),
    );
    await waitFor(() => readFileSync(newFile, 'utf8').includes('sodium lamps'), {
      describe: 'the anchored edit reaching the file in the other repository',
    });
    // timed: past the write-back window, the old binding wrote nothing.
    await sleep(pastWriteBack());
    expect(readFileSync(oldFile, 'utf8')).toBe(ORIGINAL);
  });

  it('move: an edit not yet on disk goes to the new file and leaves the old file as it was', async () => {
    const oldFile = join(drafts, 'dock-notes.md');
    const docId = await bind('dock-notes', oldFile);
    const doc = handle.docStore.get(docId);
    if (!doc) throw new Error('no doc');
    const fragment = prose.getProseFragment(doc.ydoc);
    const md = prose.serializeFragmentToMarkdown(fragment);
    doc.ydoc.transact(() =>
      prose.applyMarkdownToFragment(fragment, `${md}\nHarborlight adds a second pier.\n`),
    );
    // CONTROL: the edit is armed, not yet written.
    expect(handle.docStore.fileMoves.pendingWrite(docId)).toBe(true);

    // The read of the old file outlasts the save's debounce, as a slow disk
    // makes it do. The armed save used to fire then and write the old file.
    const newFile = join(published, 'dock-notes.md');
    const undo = holdReadOf(oldFile, () => sleep(pastWriteBack()));
    try {
      await ok(await moveFile(docId, newFile, 'move'));
    } finally {
      undo();
    }
    expect(readFileSync(newFile, 'utf8')).toContain('second pier');
    // timed: past the write-back window, nothing reached the old file.
    await sleep(pastWriteBack());
    expect(readFileSync(oldFile, 'utf8')).toBe(ORIGINAL);
  });

  // Guards the hold against losing an edit; it passes on main too, so it is
  // not the proof of the fix (the two "edit not yet on disk" cases are).
  it('move: a move refused after an edit still saves the edit to the old file', async () => {
    const oldFile = join(drafts, 'dock-notes.md');
    const docId = await bind('dock-notes', oldFile);
    const doc = handle.docStore.get(docId);
    if (!doc) throw new Error('no doc');
    const fragment = prose.getProseFragment(doc.ydoc);
    const md = prose.serializeFragmentToMarkdown(fragment);
    doc.ydoc.transact(() =>
      prose.applyMarkdownToFragment(fragment, `${md}\nSaltmarsh moves the ferry.\n`),
    );
    expect(handle.docStore.fileMoves.pendingWrite(docId)).toBe(true);

    const newFile = join(published, 'dock-notes.md');
    const undo = holdReadOf(oldFile, () => 'missing');
    let res: Response;
    try {
      res = await moveFile(docId, newFile, 'move');
    } finally {
      undo();
    }
    // CONTROL: the move was refused at the read, after the save was held.
    expect(res.status).not.toBe(200);
    expect(await res.text()).toContain('source-missing');
    expect(existsSync(newFile)).toBe(false);
    await waitFor(() => readFileSync(oldFile, 'utf8').includes('ferry'), {
      describe: 'the held save reaching the old file once the move gave up',
    });
  });

  it('repoint: an edit not yet on disk does not put the moved-away file back', async () => {
    const oldFile = join(drafts, 'dock-notes.md');
    const docId = await bind('dock-notes', oldFile);
    const newFile = join(published, 'dock-notes.md');
    writeFileSync(newFile, ORIGINAL);
    rmSync(oldFile);
    const doc = handle.docStore.get(docId);
    if (!doc) throw new Error('no doc');
    const fragment = prose.getProseFragment(doc.ydoc);
    const md = prose.serializeFragmentToMarkdown(fragment);
    doc.ydoc.transact(() =>
      prose.applyMarkdownToFragment(fragment, `${md}\nRiverbend tars the hull.\n`),
    );
    // CONTROL: the edit is armed against the old path.
    expect(handle.docStore.fileMoves.pendingWrite(docId)).toBe(true);

    const undo = holdReadOf(newFile, () => sleep(pastWriteBack()));
    try {
      await ok(await moveFile(docId, newFile, 'repoint'));
    } finally {
      undo();
    }
    await waitFor(() => readFileSync(newFile, 'utf8').includes('tars the hull'), {
      describe: 'the edit reaching the repointed file',
    });
    expect(existsSync(oldFile)).toBe(false);
  });

  it('two overlapping moves: the first to finish does not lift the other’s hold', async () => {
    const oldFile = join(drafts, 'dock-notes.md');
    const docId = await bind('dock-notes', oldFile);
    const doc = handle.docStore.get(docId);
    if (!doc) throw new Error('no doc');
    const moves = handle.docStore.fileMoves;
    const first = moves.holdWrites(docId);
    const second = moves.holdWrites(docId);
    first();
    first();
    const fragment = prose.getProseFragment(doc.ydoc);
    const md = prose.serializeFragmentToMarkdown(fragment);
    doc.ydoc.transact(() =>
      prose.applyMarkdownToFragment(fragment, `${md}\nHarborlight dredges the channel.\n`),
    );
    // CONTROL: the edit is owed while the second hold stands.
    expect(moves.pendingWrite(docId)).toBe(true);
    // timed: past the write-back window, the old file was not written.
    await sleep(pastWriteBack());
    expect(readFileSync(oldFile, 'utf8')).toBe(ORIGINAL);
    second();
    await waitFor(() => readFileSync(oldFile, 'utf8').includes('dredges'), {
      describe: 'the owed save once the last hold lifted',
    });
  });

  // The copy's stamp is taken from the descriptor that wrote it. It used to
  // be a stat of the new path afterwards, which recorded an outside write
  // landing in between as the server's own: the poll never read it in. The
  // outside write goes in at the first point after the copy is on disk: the
  // guard's `covers` check that a stat of the new path starts with, or, when
  // nothing stats it, the hand-off to the binding.
  it('move: an outside write right after the copy is read in, not recorded as the copy', async () => {
    const oldFile = join(drafts, 'dock-notes.md');
    const docId = await bind('dock-notes', oldFile);
    const newFile = join(published, 'dock-notes.md');
    let injected = false;
    const inject = () => {
      if (injected || !existsSync(newFile)) return;
      injected = true;
      writeFileSync(newFile, `${ORIGINAL}\nRiverbend saved this paragraph after the copy.\n`);
    };
    const guards = boundFiles.guards;
    // CONTROL: a stat of the new path asks `rootView()`, and the hook below
    // only sees it while that IS the guards object. Split the two and the
    // old code's gap goes unprobed while the `follow` hook still passes.
    expect(rootView()).toBe(guards);
    const moves = handle.docStore.fileMoves;
    const realCovers = guards.covers;
    const realFollow = moves.follow;
    guards.covers = function (this: typeof guards, p: string) {
      if (p === newFile) inject();
      return realCovers.call(this, p);
    };
    moves.follow = (doc, absPath, preread) => {
      inject();
      realFollow(doc, absPath, preread);
    };
    try {
      await ok(await moveFile(docId, newFile, 'move'));
    } finally {
      guards.covers = realCovers;
      moves.follow = realFollow;
    }
    // CONTROL: the outside write went in.
    expect(injected).toBe(true);
    await waitFor(
      () => handle.docStore.getDoc(docId)?.plainText.includes('Riverbend saved this paragraph'),
      { describe: 'the poll to read the outside write into the moved doc' },
    );
  });

  it('repoint: follows a copy already placed in the other repository', async () => {
    const oldFile = join(drafts, 'dock-notes.md');
    const docId = await bind('dock-notes', oldFile);
    const open = await thread(docId, 'amber lamps', 'Which supplier carries amber lamps?');
    const newFile = join(published, 'dock-notes.md');
    writeFileSync(newFile, ORIGINAL);

    await ok(await moveFile(docId, newFile, 'repoint'));
    expect(handle.docStore.boundPathOf(docId)).toBe(newFile);
    const after = await threads(docId);
    expect(after.map((t) => [t.id, t.anchor.snippet?.text])).toEqual([[open, 'amber lamps']]);
    expect(readFileSync(oldFile, 'utf8')).toBe(ORIGINAL);
  });

  it('refuses a destination the board’s lead may not write, and writes nothing there', async () => {
    const oldFile = join(drafts, 'dock-notes.md');
    const docId = await bind('dock-notes', oldFile);
    const newFile = join(published, 'dock-notes.md');
    const rq = { docId, path: newFile, mode: 'move' };
    // A lead whose board holds only the drafts repository.
    const refused = await relocateDocFile(
      { docStore: handle.docStore },
      { ...rq, leadWritable: (p) => p.startsWith(`${drafts}/`) },
    );
    expect(refused).toMatchObject({ ok: false, error: 'out-of-lead-scope' });
    expect(existsSync(newFile)).toBe(false);
    expect(handle.docStore.boundPathOf(docId)).toBe(oldFile);
    // CONTROL: the same move by a lead whose board holds both repositories.
    const allowed = await relocateDocFile(
      { docStore: handle.docStore },
      {
        ...rq,
        leadWritable: (p) => p.startsWith(`${drafts}/`) || p.startsWith(`${published}/`),
      },
    );
    expect(allowed).toMatchObject({ ok: true, docId, path: newFile });
  });

  it('refuses a repository another board’s lead is walled into, and writes nothing there', async () => {
    // A server with board sockets, so a folder can be registered for a board.
    await handle.stop();
    const socketRoot = mkdtempSync(
      process.platform === 'darwin' ? '/private/tmp/xrepo-' : join(tmpdir(), 'xrepo-'),
    );
    try {
      handle = createServer({ port: 0, dataDir, boardSocketDir: join(socketRoot, 'boards') });
      const riverbend = await seedBoard(`http://127.0.0.1:${handle.port}`, { name: 'Riverbend' });
      const walled = join(plain, 'riverbend-repo');
      mkdirSync(walled);
      git(walled, 'init', '-q');
      writeFileSync(join(walled, 'README.md'), '# Readme\n');
      git(walled, 'add', '-A');
      git(walled, 'commit', '-q', '-m', 'base');
      // CONTROL: before it is registered, the folder is a repository like any other.
      expect(docKeyForPath(join(walled, 'dock-notes.md'))).not.toBeNull();
      await ok(await send('PUT', `/api/board-sockets/${riverbend}/roots`, { roots: [walled] }));
      const docId = await bind('dock-notes', join(drafts, 'dock-notes.md'));

      const refused = await moveFile(docId, join(walled, 'dock-notes.md'), 'move');
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as { error: string }).error).toBe('outside-root');
      expect(existsSync(join(walled, 'dock-notes.md'))).toBe(false);
      // CONTROL: the same doc moves into a repository no board is walled into.
      await ok(await moveFile(docId, join(published, 'dock-notes.md'), 'move'));
    } finally {
      await handle.stop();
      handle = createServer({ port: 0, dataDir });
      rmSync(socketRoot, { recursive: true, force: true });
    }
  });

  it('refuses a destination outside any git repository, and a file that already exists', async () => {
    const docId = await bind('dock-notes', join(drafts, 'dock-notes.md'));
    const notRepo = await moveFile(docId, join(plain, 'dock-notes.md'), 'move');
    expect(notRepo.status).toBe(400);
    expect(((await notRepo.json()) as { error: string }).error).toBe('outside-root');
    expect(existsSync(join(plain, 'dock-notes.md'))).toBe(false);

    const taken = await moveFile(docId, join(published, 'README.md'), 'move');
    expect(taken.status).toBe(409);
    expect(((await taken.json()) as { error: string }).error).toBe('target-exists');
    expect(readFileSync(join(published, 'README.md'), 'utf8')).toBe('# Readme\n');
    // CONTROL: the same doc moves to a free path in that repository.
    await ok(await moveFile(docId, join(published, 'dock-notes.md'), 'move'));
  });
});
