/** TEMPORARY, measuring branch only. `build` writes a corpus, `run` times `GET /`. */
import { spawnSync } from 'node:child_process';
import { createThread, getThreads } from '@claude-workspaces/core';
import * as Y from 'yjs';
let off = 0;
const realNow = Date.now.bind(Date);
Date.now = () => realNow() + off;
const { createServer } = await import('../src/server.ts');
const { taskBodyDocId } = await import('../src/task-projection.ts');
const { StallNudger } = await import('../src/stall-nudge.ts');

const dataDir = process.env.DIR as string;
const n = (k: string, d: number) => Number(process.env[k] ?? d);
const LIVE_BOARDS = n('LIVE_BOARDS', 20);
const LIVE = n('LIVE', 2000);
const RETIRED = n('RETIRED', 1200);
const LINKED = n('LINKED', 40);
const LINKED_KB = n('LINKED_KB', 100);
const ROWS = n('ROWS', 6000);
const AGENT = { id: 'agent-harborlight', name: 'Harborlight Agent', kind: 'agent', color: '#000' };
const ALICE = { id: 'u-user', name: 'Alice', kind: 'known', color: '#000' };
const WORDS = 'tide buoy harbour ferry chart gauge night watch pilot rope wind quay'.split(' ');
let seed = 7;
const rnd = (m: number) => {
  seed = (seed * 48271) % 2147483647;
  return seed % m;
};
const prose = (chars: number) => {
  let s = '';
  while (s.length < chars) s += `${WORDS[rnd(12)]} `;
  return s;
};
let stall: { timedTick(): Promise<void> } | undefined;
const start = StallNudger.prototype.start;
StallNudger.prototype.start = function (this: never) {
  stall = this;
  start.call(this, 1e9);
} as typeof start;

const boot = () => createServer({ port: 0, dataDir, spawnerAgentId: null, homeWarmMs: null });
type H = ReturnType<typeof boot>;
const must = <T extends { ok: boolean }>(r: T) => {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r as Extract<T, { ok: true }>;
};

/** Two threads of six comments, ~490 characters each: ~7,200 estimated. */
function talk(h: H, docId: string) {
  const doc = h.docStore.get(docId);
  if (!doc) throw new Error(docId);
  for (let t = 0; t < 2; t++) {
    const threadId = `t${t}-${docId}`;
    const pos = Y.encodeRelativePosition(
      Y.createRelativePositionFromTypeIndex(doc.ydoc.getXmlFragment('prosemirror'), 0),
    );
    createThread(doc.ydoc, {
      threadId,
      anchor: { kind: 'text-range', start: pos, end: pos, exact: 'tide' },
      createdBy: AGENT,
      firstComment: { id: `c0-${threadId}`, text: prose(490) },
    } as never);
    const comments = getThreads(doc.ydoc).get(threadId)?.get('comments') as Y.Array<unknown>;
    for (let c = 1; c < 6; c++) {
      const m = new Y.Map<unknown>();
      m.set('id', `c${c}-${threadId}`);
      m.set('author', c % 2 ? ALICE : AGENT);
      m.set('text', prose(490));
      m.set('ts', Date.now());
      comments.push([m]);
    }
  }
}

if (process.argv[2] === 'build') {
  const h = boot();
  const boards = Array.from({ length: LIVE_BOARDS }, (_, i) => h.tasks.createWorkspace(`Harborlight ${i}`).id);
  const old = h.tasks.createWorkspace('Saltmarsh old').id;
  const add = async (ws: string, i: number, threaded: boolean) => {
    const r = must(h.tasks.createTask(ws, { title: `chart ${ws} ${i}`, body: prose(3000) } as never)) as never as { task: { id: string } };
    if (threaded) {
      talk(h, taskBodyDocId(r.task.id));
      h.docStore.evictDoc(taskBodyDocId(r.task.id));
    }
    if (i % 100 === 0) await new Promise((r) => setTimeout(r, 1));
    return r.task.id;
  };
  for (let i = 0; i < LIVE; i++) await add(boards[i % LIVE_BOARDS] as string, i, true);
  for (let i = 0; i < ROWS; i++) await add(boards[i % LIVE_BOARDS] as string, LIVE + i, false);
  for (let i = 0; i < RETIRED; i++) await add(old, i, true);
  must(h.tasks.workspaceStore.setWorkspaceRetired(old, true, { actor: ALICE } as never) as never);
  for (let i = 0; i < LINKED; i++) {
    const ws = boards[i % LIVE_BOARDS] as string;
    const docId = `d-plan-${i}`;
    h.docStore.getOrCreate(docId, { type: 'markdown', title: docId } as never);
    const paras = Array.from({ length: LINKED_KB * 2 }, () => prose(500));
    h.docStore.docEdits.setDocContent(docId, `# Plan\n\n${paras.join('\n\n')}\n`);
    h.tasks.attachDoc(ws, docId);
    h.docStore.evictDoc(docId);
    const task = await add(ws, 1e6 + i, false);
    must(h.tasks.addReviewItem(task, {
      shape: 'decision', headline: 'Which tide table?', detail: `Read [the plan](/workspaces/${ws}/docs/${docId}).`,
      options: [{ id: 'a', label: 'Gauge' }, { id: 'b', label: 'Buoy' }],
    }, { actor: AGENT }) as never);
  }
  await h.stop();
  console.log('built');
  process.exit(0);
}

const h = boot();
const ds = h.docStore as never as Record<string, (...a: never[]) => unknown>;
const spent: Record<string, { ms: number; n: number }> = {};
const wrap = (name: string) => {
  const orig = (ds[name] as (...a: never[]) => unknown).bind(h.docStore);
  ds[name] = (...a: never[]) => {
    const t = performance.now();
    const done = () => {
      spent[name] ??= { ms: 0, n: 0 };
      const s = spent[name] as { ms: number; n: number };
      s.ms += performance.now() - t;
      s.n++;
    };
    const r = orig(...a);
    if (r instanceof Promise) return r.finally(done);
    done();
    return r;
  };
};
for (const m of ['readThreadsAhead', 'peekTextLength', 'list', 'newestThreadActivity', 'keepColdThreads']) if (typeof ds[m] === 'function') wrap(m);
const cold = () => h.docStore.stats().coldThreads;
const evictAll = () => {
  for (const m of h.docStore.list()) h.docStore.evictDoc(m.docId);
};
const purge = () => {
  const cmd = process.platform === 'darwin' ? 'purge' : 'sync; echo 3 > /proc/sys/vm/drop_caches';
  const r = spawnSync('sudo', ['sh', '-c', cmd]);
  if (r.status !== 0) throw new Error('purge');
};
const f1 = (x: number) => Math.round(x * 10) / 10;
async function home(arm: string) {
  for (const k of Object.keys(spent)) delete spent[k];
  const d = cold().decodes;
  const t = performance.now();
  const res = await fetch(`http://127.0.0.1:${h.port}/`);
  const html = await res.text();
  const ms = performance.now() - t;
  if (res.status !== 200) throw new Error(String(res.status));
  const parts = Object.fromEntries(Object.entries(spent).map(([k, v]) => [k, `${f1(v.ms)}/${v.n}`]));
  console.log(`ROW ${JSON.stringify({ arm, ms: f1(ms), decodes: cold().decodes - d, rest: f1(ms - Object.values(spent).reduce((a, v) => a + v.ms, 0)), ...parts, kb: Math.round(html.length / 1024) })}`);
}
const threaded = [...h.tasks.listWorkspaces()].filter((w) => !w.retiredAt).flatMap((w) => h.tasks.listTasks(w.id)).map((t) => taskBodyDocId(t.id)).filter((id) => (h.docStore.catalog.threadCountsFromIndex(id)?.total ?? 0) > 0);
evictAll();
await home('first');
console.log(`ROW ${JSON.stringify({ cache: cold(), threadedLive: threaded.length, rssMb: h.docStore.stats().rssMb })}`);
const arms: [string, () => unknown][] = [
  ['repeat', () => {}],
  ['stall', () => stall?.timedTick()],
  ['memo-expired', () => { off += 11 * 60_000; }],
  ['rest-reads-250', async () => {
    const ids = threaded.filter((_, i) => i % 8 === 0).slice(0, 250);
    for (const id of ids) h.docStore.listThreads(id);
    for (const id of ids) h.docStore.evictDoc(id);
  }],
  ['written-50', async () => {
    const ids = threaded.filter((_, i) => i % 40 === 0).slice(0, 50);
    for (const id of ids) talk2(id);
    for (const id of ids) h.docStore.evictDoc(id);
  }],
  ['all', async () => { off += 11 * 60_000; await stall?.timedTick(); }],
  ['all+disk', async () => { off += 11 * 60_000; await stall?.timedTick(); purge(); }],
];
function talk2(id: string) {
  const doc = h.docStore.get(id);
  const th = doc && [...getThreads(doc.ydoc).values()][0];
  const m = new Y.Map<unknown>();
  m.set('id', `x${realNow()}${rnd(1e9)}`);
  m.set('author', AGENT);
  m.set('text', 'Tide noted.');
  m.set('ts', Date.now());
  (th?.get('comments') as Y.Array<unknown>).push([m]);
}
for (let rep = 0; rep < n('REPS', 5); rep++) {
  for (const [arm, act] of arms) {
    // Every arm starts from a Home just read twice.
    await (await fetch(`http://127.0.0.1:${h.port}/`)).text();
    await (await fetch(`http://127.0.0.1:${h.port}/`)).text();
    await act();
    await home(arm);
  }
}
Bun.gc(true);
await new Promise((r) => setTimeout(r, 50));
Bun.gc(true);
console.log(`ROW ${JSON.stringify({ heapMb: f1(process.memoryUsage().heapUsed / 1048576), cache: cold(), rssMb: h.docStore.stats().rssMb })}`);
process.exit(0);
