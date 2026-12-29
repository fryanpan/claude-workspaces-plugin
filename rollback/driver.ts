/**
 * Temporary, for the branch measure/one-engine-rollback only. Runs the server
 * after the change (NEW) and the one before it (OLD) on one data folder, in
 * turn, and compares what each shows and what is on disk.
 *
 *   bun rollback-driver.ts <new checkout> <old checkout> <work dir>
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as Y from 'yjs';
import { DiskHistoryStore, HistoryLog } from '../src/doc-history/log.ts';
import { versionAt } from '../src/doc-history/replay.ts';
import { type Page, openPage, proseText } from './collab-core-page.ts';

const [NEW, OLD, WORK] = process.argv.slice(2) as [string, string, string];
type Side = 'NEW' | 'OLD';
const ROOT: Record<Side, string> = { NEW, OLD };
const ALICE = { id: 'known-alice', name: 'Alice', kind: 'known', color: '#2e7dd7' };
const BOB = { id: 'known-bob', name: 'Bob', kind: 'known', color: '#d7632e' };
/** The production windows, ms (doc-store-timings.ts, board-timings.ts). */
const WINDOW = { state: 200, tasks: 200, file: 800 };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let block = 0;
/** One paragraph with a block id, as the editor writes it. A block with none
 *  is given one when a server next loads the doc, on either version. */
function appendParagraph(ydoc: Y.Doc, words: string, id = true): void {
  ydoc.transact(() => {
    const p = new Y.XmlElement('paragraph');
    const t = new Y.XmlText();
    p.insert(0, [t]);
    if (id) p.setAttribute('cwId', `rb${++block}-0`);
    t.insert(0, words);
    ydoc.getXmlFragment('prose').push([p]);
  });
}
let bad = 0;
const check = (ok: boolean, what: string) => {
  if (!ok) bad++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${what}`);
};
const say = (s: string) => console.log(`\n=== ${s}`);
const stable = (v: unknown): string =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)))
      : x,
  ) ?? 'undefined';
async function until<T>(what: string, f: () => T | Promise<T>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(25);
  }
}

interface Srv {
  side: Side;
  base: string;
  child: ChildProcess;
  err: () => string;
}
const children: ChildProcess[] = [];
async function start(side: Side, dataDir: string): Promise<Srv> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: join(WORK, 'home'),
    NODE_ENV: 'production',
    CW_COLLAB_CORE: 'on',
    CW_COLLAB_CORE_DEFAULT: 'on',
    CW_REQUIRE_SIGNIN_TO_WRITE: '0',
    CW_SUMMARIES: '0',
  };
  mkdirSync(env.HOME!, { recursive: true });
  const child = spawn(
    'bun',
    ['packages/server/src/bin.ts', '--port', '0', '--host', '127.0.0.1', '--data-dir', dataDir],
    { cwd: ROOT[side], env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  children.push(child);
  let out = '';
  let err = '';
  child.stdout?.on('data', (b) => {
    out += b;
  });
  child.stderr?.on('data', (b) => {
    err += b;
  });
  const port = await until(
    `${side} to listen`,
    () => {
      if (child.exitCode !== null)
        throw new Error(`${side} exited ${child.exitCode}\n${out}\n${err}`);
      return out.match(/listening on :(\d+)\r?\n/)?.[1];
    },
    60_000,
  );
  console.log(`  ${side} listening, pid ${child.pid}`);
  return { side, base: `http://127.0.0.1:${port}`, child, err: () => err };
}
async function stop(s: Srv, sig: 'SIGTERM' | 'SIGKILL' = 'SIGTERM'): Promise<void> {
  const gone = new Promise<string>((r) => s.child.once('exit', (c, g) => r(String(c ?? g))));
  s.child.kill(sig);
  console.log(`  ${s.side} stopped by ${sig}: ${await gone}`);
  const lines = s
    .err()
    .split('\n')
    .filter((l) => /error|fail|corrupt|refus|conflict/i.test(l));
  for (const l of lines.slice(0, 8)) console.log(`    ${s.side} stderr: ${l.slice(0, 220)}`);
}

async function call(s: Srv, method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${s.base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok)
    throw new Error(`${s.side} ${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}
const page = async (s: Srv, path: string): Promise<Page> => {
  const p = openPage(`${s.base.replace('http', 'ws')}${path}`, s.base);
  await Promise.race([
    p.ready,
    wait(10_000).then(() => {
      throw new Error(`${s.side}: no sync on ${path}`);
    }),
  ]);
  return p;
};

interface Ids {
  ws: string;
  bound: string;
  file: string;
  taskA: string;
  taskB: string;
  body: string;
  sketch: string;
  thread: string;
}
const docY = (i: Ids, d: string) => `/workspaces/${i.ws}/docs/${encodeURIComponent(d)}/y`;
const threadsAt = (i: Ids, d: string) =>
  `/workspaces/${i.ws}/docs/${encodeURIComponent(d)}/threads`;
const docsOf = (i: Ids) => [i.bound, i.body, i.sketch];
const newTask = async (s: Srv, ws: string, title: string, author: unknown): Promise<string> => {
  const r = await call(s, 'POST', `/workspaces/${ws}/tasks`, { title, author });
  const id = r.task?.id ?? r.tasks?.[0]?.id ?? r.id;
  if (typeof id !== 'string') throw new Error(`no task id in ${JSON.stringify(r).slice(0, 300)}`);
  return id;
};
const move = (s: Srv, i: { ws: string }, task: string, to: string) =>
  call(s, 'POST', `/workspaces/${i.ws}/tasks/${task}/transition`, {
    to,
    author: ALICE,
    workspaceId: i.ws,
  });

async function engine(s: Srv, ws: string): Promise<void> {
  const has = existsSync(join(ROOT[s.side], 'packages/server/src/collab-core-switch.ts'));
  check(
    has === (s.side === 'OLD'),
    `${s.side} runs from a checkout ${has ? 'with' : 'without'} collab-core-switch.ts`,
  );
  // The switch's route is the difference a client can see: gone on NEW.
  const res = await fetch(`${s.base}/workspaces/${ws}/collab-core`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  const text = (await res.text()).slice(0, 160);
  check(
    (res.status === 404) === (s.side === 'NEW'),
    `${s.side} answers the switch route ${res.status} ${text}`,
  );
}

async function populate(s: Srv, tag: string): Promise<Ids> {
  const made = await call(s, 'POST', '/workspaces', { name: 'Harborlight', author: ALICE });
  const ws: string = made.workspace.id;
  const dir = join(WORK, `docs-${tag}`);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'riverbend.md');
  writeFileSync(file, '# Riverbend\n\nThe first line, from the file.\n\n- one\n- two\n');
  const bound: string = (
    await call(s, 'POST', `/workspaces/${ws}/docs`, {
      docId: 'riverbend-notes',
      type: 'markdown',
      sourceUrl: file,
    })
  ).docId;
  const taskA = await newTask(s, ws, 'Alice can read the tide table', ALICE);
  const taskB = await newTask(s, ws, 'Bob can print the tide table', BOB);
  const sketch: string = (
    await call(s, 'POST', `/workspaces/${ws}/whiteboards`, { title: 'Saltmarsh', author: ALICE })
  ).docId;
  const i: Ids = { ws, bound, file, taskA, taskB, body: `task:${taskA}`, sketch, thread: '' };
  await call(s, 'POST', `/workspaces/${ws}/docs/${encodeURIComponent(sketch)}/whiteboard`, {
    shapes: [{ kind: 'box', id: 'pier', x: 10, y: 10, w: 80, h: 40 }],
    author: ALICE,
  });
  // Two pages on each prose doc, editing in turn, so both sockets merge.
  for (const d of [bound, i.body]) {
    const a = await page(s, docY(i, d));
    const b = await page(s, docY(i, d));
    appendParagraph(a.ydoc, `Alice wrote this on ${d}.`);
    await until('b to see a', () => proseText(b.ydoc).includes('Alice wrote this'));
    appendParagraph(b.ydoc, `Bob wrote this on ${d}.`);
    await until('a to see b', () => proseText(a.ydoc).includes('Bob wrote this'));
    a.close();
    b.close();
  }
  for (const d of docsOf(i)) {
    const t = await call(s, 'POST', threadsAt(i, d), {
      author: ALICE,
      text: `A comment on ${d}`,
      anchor: { kind: 'subject' },
    });
    if (d === bound) i.thread = t.thread.id;
    await call(s, 'POST', `${threadsAt(i, d)}/${t.thread.id}/comments`, {
      author: BOB,
      text: `A reply on ${d}`,
    });
  }
  await move(s, i, taskA, 'in-progress');
  await move(s, i, taskB, 'in-progress');
  await move(s, i, taskB, 'todo');
  await settled(s.side, i);
  return i;
}
/** Past every stated window, with the file and state seen on disk by reading. */
async function settled(_side: Side, _i: Ids): Promise<void> {
  await wait(3500);
}

type Shot = Record<string, unknown>;
const roots = (y: Y.Doc) => ({
  prose: proseText(y),
  meta: y.getMap('meta').toJSON(),
  threads: y.getMap('threads').toJSON(),
  heldThreads: y.getMap('heldThreads').toJSON(),
  elements: y.getMap('elements').toJSON(),
});
const vector = (y: Y.Doc) =>
  Object.fromEntries([...Y.decodeStateVector(Y.encodeStateVector(y))].map(([c, n]) => [c, n]));
async function live(s: Srv, i: Ids): Promise<Shot> {
  const out: Shot = {};
  for (const d of docsOf(i)) {
    const p = await page(s, docY(i, d));
    for (const [k, v] of Object.entries(roots(p.ydoc))) out[`${d} | socket ${k}`] = v;
    out[`${d} | socket vector`] = vector(p.ydoc);
    p.close();
    out[`${d} | REST threads`] = await call(s, 'GET', threadsAt(i, d));
  }
  const b = await page(s, `/workspaces/${i.ws}/y`);
  await until('the board rows', () => b.ydoc.getMap('tasks').size >= 2);
  out['board | socket tasks'] = b.ydoc.getMap('tasks').toJSON();
  out['board | socket vector'] = vector(b.ydoc);
  b.close();
  out['board | REST tasks'] = await call(s, 'GET', `/workspaces/${i.ws}/tasks?format=json`);
  return out;
}
const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex').slice(0, 16);
function disk(dataDir: string, i: Ids): Shot {
  const out: Shot = { 'bound file | bytes': readFileSync(i.file, 'utf8') };
  for (const d of [...docsOf(i), `ws:${i.ws}`]) {
    const recs = HistoryLog.open(new DiskHistoryStore(dataDir), d).records();
    out[`${d} | history`] = recs.map((r) =>
      [r.seq, r.at, r.kind, r.author.kind, r.author.name ?? r.author.via ?? '', sha(r.update)].join(
        ' ',
      ),
    );
    const last = recs.at(-1);
    out[`${d} | history end text`] = last ? proseText(versionAt(recs, last.seq)) : null;
  }
  return out;
}
/** Names that differ. A vector may gain, never lose; a history may only grow. */
function differ(a: Shot, b: Shot, print = true): string[] {
  const out: string[] = [];
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const [x, y] = [a[k], b[k]];
    let ok: boolean;
    let note = '';
    if (k.endsWith('vector')) {
      const [v, w] = [x, y] as [Record<string, number>, Record<string, number>];
      ok = Object.entries(v).every(([c, n]) => (w[c] ?? 0) >= n);
      const grew = Object.keys(w).filter((c) => (w[c] ?? 0) > (v[c] ?? 0)).length;
      note = `${Object.keys(v).length} writers, ${grew} with more`;
    } else if (k.endsWith('| history')) {
      const [v, w] = [x, y] as [string[], string[]];
      ok = v.every((r, n) => w[n] === r) && v.length > 0;
      note = `${v.length} records, then ${w.length}`;
      for (const r of w.slice(v.length)) note += `; added: ${r.split(' ').slice(2, 5).join(' ')}`;
    } else {
      ok = stable(x) === stable(y);
      note = `${stable(x).length} chars`;
    }
    if (!ok) out.push(k);
    if (print || !ok) console.log(`    ${ok ? 'same' : 'DIFF'}  ${k}  (${note})`);
    if (!ok && !k.endsWith('history') && !k.endsWith('vector')) {
      const [p, q] = [stable(x), stable(y)];
      let n = 0;
      while (n < p.length && p[n] === q[n]) n++;
      console.log(`          before …${p.slice(Math.max(0, n - 60), n + 100)}`);
      console.log(`          after  …${q.slice(Math.max(0, n - 60), n + 100)}`);
    }
  }
  return out;
}
const stateOf = (dataDir: string, d: string): Y.Doc => {
  const y = new Y.Doc();
  const p = join(dataDir, `${d}.ydoc`);
  if (existsSync(p)) Y.applyUpdate(y, readFileSync(p));
  return y;
};

/** Edits on every doc over sockets, then waits until each is on disk. */
async function edit(s: Srv, dataDir: string, i: Ids, words: string): Promise<void> {
  for (const d of [i.bound, i.body]) {
    const a = await page(s, docY(i, d));
    const b = await page(s, docY(i, d));
    appendParagraph(a.ydoc, `${words} on ${d}.`);
    await until('the other page', () => proseText(b.ydoc).includes(words));
    a.close();
    b.close();
    await until(`${d} state on disk`, () => proseText(stateOf(dataDir, d)).includes(words));
    check(true, `${s.side} saved a socket edit to the state file of ${d}`);
  }
  await until('the bound file', () => readFileSync(i.file, 'utf8').includes(words));
  check(true, `${s.side} wrote the socket edit to the bound file`);
  const k = await page(s, docY(i, i.sketch));
  const els = k.ydoc.getMap('elements');
  const [first] = [...els.values()] as [unknown];
  const copy = JSON.parse(
    JSON.stringify(first instanceof Y.AbstractType ? first.toJSON() : first),
  ) as Record<string, unknown>;
  const id = `shape-${sha(words)}`;
  els.set(id, { ...copy, id });
  await until('the sketch on disk', () => stateOf(dataDir, i.sketch).getMap('elements').has(id));
  check(true, `${s.side} saved a shape drawn over a socket`);
  k.close();
  const board = await page(s, `/workspaces/${i.ws}/y`);
  await call(s, 'POST', `${threadsAt(i, i.bound)}/${i.thread}/comments`, {
    author: BOB,
    text: `${words}, in a reply`,
  });
  const t = await newTask(s, i.ws, `${words}, as a task`, BOB);
  await move(s, i, t, 'in-progress');
  await until('the board page', () =>
    JSON.stringify(board.ydoc.getMap('tasks').get(t) ?? null)?.includes('in-progress'),
  );
  check(true, `${s.side} showed a new task and its move on an open board page`);
  board.close();
  await settled(s.side, i);
}
const holds = (shot: Shot, i: Ids, words: string, side: string) => {
  check(
    String(shot[`${i.bound} | socket prose`]).includes(words),
    `${side} shows the bound-doc edit`,
  );
  check(
    String(shot[`${i.body} | socket prose`]).includes(words),
    `${side} shows the task-body edit`,
  );
  check(
    stable(shot[`${i.sketch} | socket elements`]).includes(`shape-${sha(words)}`),
    `${side} shows the drawn shape`,
  );
  check(
    stable(shot[`${i.bound} | REST threads`]).includes(`${words}, in a reply`),
    `${side} shows the reply`,
  );
  check(
    stable(shot['board | REST tasks']).includes(`${words}, as a task`),
    `${side} shows the task`,
  );
};

async function clean(): Promise<void> {
  const dataDir = join(WORK, 'data-clean');
  mkdirSync(dataDir, { recursive: true });
  say('1. NEW server on an empty folder: make everything');
  let s = await start('NEW', dataDir);
  const i = await populate(s, 'clean');
  await engine(s, i.ws);
  const newLive = await live(s, i);
  await stop(s);
  const newDisk = disk(dataDir, i);
  const before = { ...newLive, ...newDisk };
  console.log(
    `  bound file now:\n${String(newDisk['bound file | bytes']).replace(/^/gm, '    | ')}`,
  );

  say('2. CONTROL: one saved doc changed between the two starts must show as different');
  const copy = join(WORK, 'data-control');
  cpSync(dataDir, copy, { recursive: true });
  const y = stateOf(copy, i.body);
  appendParagraph(y, 'A line nobody typed.');
  writeFileSync(join(copy, `${i.body}.ydoc`), Y.encodeStateAsUpdate(y));
  const fileBefore = statSync(i.file).mtimeMs;
  s = await start('OLD', copy);
  const red = differ(before, { ...(await live(s, i)), ...disk(copy, i) }, false);
  await stop(s);
  check(red.includes(`${i.body} | socket prose`), 'the comparison goes red on the changed doc');
  check(
    red.every((k) => k.startsWith(i.body)),
    `and on nothing else (${red.join('; ')})`,
  );
  check(
    statSync(i.file).mtimeMs === fileBefore &&
      readFileSync(i.file, 'utf8') === newDisk['bound file | bytes'],
    'the control left the bound file alone',
  );

  say('3. OLD server on the same folder: identical?');
  s = await start('OLD', dataDir);
  await engine(s, i.ws);
  const oldLive = await live(s, i);
  await settled('OLD', i);
  const diffs = differ(before, { ...oldLive, ...disk(dataDir, i) });
  check(diffs.length === 0, `OLD shows what NEW saved (${diffs.length} differences)`);

  say('4. OLD server: edit each, over sockets');
  await edit(s, dataDir, i, 'Bob on the old server');
  const oldAfter = await live(s, i);
  holds(oldAfter, i, 'Bob on the old server', 'OLD');
  await stop(s);
  const oldAll = { ...oldAfter, ...disk(dataDir, i) };

  say('5. NEW server again: are the edits made on OLD there?');
  s = await start('NEW', dataDir);
  await engine(s, i.ws);
  const again = await live(s, i);
  await settled('NEW', i);
  holds(again, i, 'Bob on the old server', 'NEW');
  const d2 = differ(oldAll, { ...again, ...disk(dataDir, i) });
  check(d2.length === 0, `NEW shows what OLD saved (${d2.length} differences)`);
  await edit(s, dataDir, i, 'Alice back on the new server');
  await stop(s);
}

interface Block {
  id: string | null;
  text: string;
}
const ID = / cwId="([^"]*)"/g;
/** Every element of a doc's prose in order: its id, and itself without ids. */
function blocks(y: Y.Doc): Block[] {
  const out: Block[] = [];
  const walk = (n: unknown) => {
    if (!(n instanceof Y.XmlElement)) return;
    out.push({ id: n.getAttribute('cwId') ?? null, text: n.toString().replace(ID, '') });
    for (const c of n.toArray()) walk(c);
  };
  for (const c of y.getXmlFragment('prose').toArray()) walk(c);
  return out;
}
/** Blocks with no id: what a start adds, NEW after NEW against OLD after NEW. */
async function ids(): Promise<void> {
  say('5b. Block ids: NEW then NEW (no version change), against NEW then OLD');
  const dataDir = join(WORK, 'data-ids');
  mkdirSync(dataDir, { recursive: true });
  let s = await start('NEW', dataDir);
  const i = await populate(s, 'ids');
  const docs = [i.bound, i.body];
  for (const d of docs) {
    const a = await page(s, docY(i, d));
    const b = await page(s, docY(i, d));
    appendParagraph(a.ydoc, 'Saltmarsh, a block with no id.', false);
    appendParagraph(a.ydoc, 'Saltmarsh, a block with an id.');
    await until('the other page', () => proseText(b.ydoc).includes('a block with an id'));
    a.close();
    b.close();
  }
  await settled('NEW', i);
  const before = { ...(await live(s, i)), ...disk(dataDir, i) };
  await stop(s);
  const was = Object.fromEntries(docs.map((d) => [d, blocks(stateOf(dataDir, d))]));
  const got: Record<string, Record<string, Block[]>> = {};
  const shots: Record<string, Shot> = {};
  // Each on its own copy, so neither start sees the other's work.
  for (const side of ['NEW', 'OLD'] as const) {
    const copy = join(WORK, `data-ids-${side}`);
    cpSync(dataDir, copy, { recursive: true });
    s = await start(side, copy);
    await engine(s, i.ws);
    const first = await live(s, i);
    await settled(side, i);
    shots[side] = { ...first, ...disk(copy, i) };
    got[side] = {};
    for (const d of docs) {
      const p = await page(s, docY(i, d));
      got[side]![d] = blocks(p.ydoc);
      p.close();
    }
    await stop(s);
  }
  for (const d of docs) {
    const w = was[d]!;
    const [n, o] = [got.NEW![d]!, got.OLD![d]!];
    const lacked = w.flatMap((b, k) => (b.id === null ? [k] : []));
    const had = w.flatMap((b, k) => (b.id === null ? [] : [k]));
    console.log(
      `    ${d}: ${w.length} blocks, ${lacked.length} without an id, ${had.length} with one`,
    );
    for (const k of lacked)
      console.log(
        `      block ${k} ${w[k]!.text.slice(0, 60)}: none, then NEW ${n[k]?.id}, OLD ${o[k]?.id}`,
      );
    check(lacked.length > 0 && had.length > 0, 'the doc has blocks of both kinds');
    for (const [side, g] of [
      ['NEW', n],
      ['OLD', o],
    ] as const) {
      check(
        stable(g.map((b) => b.text)) === stable(w.map((b) => b.text)),
        `after ${side}, the same blocks and text, ids ignored`,
      );
      check(
        had.every((k) => g[k]?.id === w[k]!.id),
        `after ${side}, every block that had an id keeps it`,
      );
    }
    check(
      stable(lacked.filter((k) => n[k]?.id)) === stable(lacked.filter((k) => o[k]?.id)),
      `NEW and OLD give ids to the same blocks (${lacked.filter((k) => n[k]?.id).length} of ${lacked.length})`,
    );
    check(
      lacked.some((k) => n[k]?.id),
      'NEW after NEW adds ids too, so the version change is not the cause',
    );
    check(
      lacked.every((k) => n[k]?.id === o[k]?.id),
      'and the ids are the same ones',
    );
  }
  const bare = (x: Shot): Shot =>
    Object.fromEntries(
      Object.entries(x).map(([k, v]) => [k, typeof v === 'string' ? v.replace(ID, '') : v]),
    );
  for (const side of ['NEW', 'OLD']) {
    console.log(`  NEW then ${side}, ids ignored:`);
    const f = differ(bare(before), bare(shots[side]!));
    check(f.length === 0, `NEW then ${side}: ${f.length} differences with ids ignored`);
  }
}

const table: string[] = [];
async function killed(from: Side, to: Side, ms: number): Promise<void> {
  const tag = `kill-${from}-${to}-${ms}`;
  say(`6. ${from} killed ${ms}ms after its last edit, then ${to}`);
  const dataDir = join(WORK, `data-${tag}`);
  mkdirSync(dataDir, { recursive: true });
  const s = await start(from, dataDir);
  const i = await populate(s, tag);
  const base = await live(s, i);
  const w = 'The last line before the kill';
  const [a, b, c, d] = await Promise.all([
    page(s, docY(i, i.bound)),
    page(s, docY(i, i.bound)),
    page(s, docY(i, i.body)),
    page(s, docY(i, i.body)),
  ]);
  const at: Record<string, number> = {};
  const t = await newTask(s, i.ws, `${w}, a task`, ALICE);
  await move(s, i, t, 'in-progress');
  at.tasks = Date.now();
  await call(s, 'POST', `${threadsAt(i, i.bound)}/${i.thread}/comments`, {
    author: BOB,
    text: `${w}, a reply`,
  });
  appendParagraph(a.ydoc, `${w}, bound.`);
  appendParagraph(c.ydoc, `${w}, body.`);
  await until(
    'both second pages',
    () => proseText(b.ydoc).includes(w) && proseText(d.ydoc).includes(w),
  );
  at.docs = Date.now();
  // The whole view, read late in the longest wait, once every window is past.
  if (ms >= 3000) await wait(2000);
  const full = ms >= 3000 ? await live(s, i) : null;
  await wait(Math.max(0, ms - (Date.now() - at.docs)));
  const now = Date.now();
  const recs = disk(dataDir, i);
  await stop(s, 'SIGKILL');
  for (const p of [a, b, c, d]) p.close();
  const age = { docs: now - at.docs, tasks: now - at.tasks };
  const onDisk = {
    'bound text': proseText(stateOf(dataDir, i.bound)).includes(w),
    'body text': proseText(stateOf(dataDir, i.body)).includes(w),
    reply: stable(stateOf(dataDir, i.bound).getMap('threads').toJSON()).includes(`${w}, a reply`),
    'bound file': readFileSync(i.file, 'utf8').includes(w),
    history: String(recs[`${i.bound} | history end text`]).includes(w),
  };
  const s2 = await start(to, dataDir);
  const after = await live(s2, i);
  await settled(to, i);
  const later = { ...(await live(s2, i)), ...disk(dataDir, i) };
  const task = Object.values((later['board | socket tasks'] ?? {}) as Record<string, any>).find(
    (r) => JSON.stringify(r).includes(`${w}, a task`),
  );
  const seen = {
    'bound text': String(later[`${i.bound} | socket prose`]).includes(w),
    'body text': String(later[`${i.body} | socket prose`]).includes(w),
    reply: stable(later[`${i.bound} | REST threads`]).includes(`${w}, a reply`),
    task: task !== undefined,
    'task move': JSON.stringify(task ?? null).includes('in-progress'),
    'bound file': readFileSync(i.file, 'utf8').includes(w),
    history: String(later[`${i.bound} | history end text`]).includes(w),
  };
  const recsAfter = HistoryLog.open(new DiskHistoryStore(dataDir), i.bound).records();
  const kept = recsAfter.some((r) => proseText(versionAt(recsAfter, r.seq)).includes(w));
  console.log(`    some version in the history after the start holds the line: ${kept}`);
  console.log(`    kill came ${age.docs}ms after the doc edits, ${age.tasks}ms after the task`);
  console.log(`    on disk at the kill: ${JSON.stringify(onDisk)}`);
  console.log(`    ${to} after the start: ${JSON.stringify(seen)}`);
  table.push(
    `${from}->${to} ${ms}ms (docs ${age.docs}, task ${age.tasks}) disk ${JSON.stringify(onDisk)} then ${JSON.stringify(seen)}`,
  );
  // What was settled before the last batch must be there whatever the timing.
  for (const doc of [i.bound, i.body])
    check(
      String(after[`${doc} | socket prose`]).startsWith(String(base[`${doc} | socket prose`])),
      `everything settled earlier on ${doc} is there`,
    );
  const oldTasks = Object.keys(base['board | socket tasks'] as object);
  check(
    oldTasks.every((k) => k in (after['board | socket tasks'] as object)),
    'every earlier task is there',
  );
  // Double each window before demanding, so a slow runner is not a loss.
  if (age.docs > 2 * WINDOW.state)
    check(
      seen['bound text'] && seen['body text'] && seen.reply,
      'past the 200ms state window: text and reply are there',
    );
  if (age.tasks > 2 * WINDOW.tasks)
    check(seen.task && seen['task move'], 'past the 200ms task window: task and move are there');
  if (age.docs > WINDOW.file + 400)
    check(onDisk['bound file'], 'past the 800ms file window: the file had it at the kill');
  if (full) {
    const f = differ({ ...full, ...recs }, later);
    check(
      f.length === 0,
      `past every window ${to} shows exactly what ${from} showed (${f.length} differences)`,
    );
  }
  await edit(s2, dataDir, i, 'Alice after the kill');
  await stop(s2);
}

let threw = false;
try {
  await clean();
  await ids();
  for (const ms of [0, 500, 3000]) {
    await killed('NEW', 'OLD', ms);
    // The same arm with no version change, to say what a kill costs by itself.
    await killed('OLD', 'OLD', ms);
  }
} catch (e) {
  threw = true;
  console.error(e);
} finally {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
}
say('kill table');
for (const r of table) console.log(`  ${r}`);
console.log(`\n${bad} failed checks${threw ? ', and the run stopped early' : ''}`);
process.exit(bad || threw ? 1 : 0);
