import { heapStats } from 'bun:jsc';
// TEMPORARY: a soak for CI, removed before the branch's final head.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Y from 'yjs';
import { createServer } from '../src/server.ts';
import { openPage } from './collab-core-page.ts';
import {
  type Send,
  identityHeaders,
  initialize,
  listen,
  openStream,
  rpc,
} from './connector-harness.ts';
import { createRig } from './doc-release-rig.ts';

type Rec = { ref: WeakRef<Y.Doc>; gc: boolean; tag: string };
const destroyed: Rec[] = [];
const tagOf = new WeakMap<Y.Doc, string>();
const realDestroy = Y.Doc.prototype.destroy;
Y.Doc.prototype.destroy = function (this: Y.Doc) {
  destroyed.push({
    ref: new WeakRef(this),
    gc: this.gc,
    tag: tagOf.get(this) ?? (this.gc ? 'other' : 'replay'),
  });
  return realDestroy.call(this);
};

const SENTRY = process.argv.includes('--sentry');
if (SENTRY) {
  const sink = Bun.serve({ port: 0, fetch: () => Response.json({}) });
  const { initServerSentry } = await import('../src/sentry.ts');
  await initServerSentry({ dsn: `http://abc@127.0.0.1:${sink.port}/1`, release: null });
}
const dataDir = mkdtempSync(join(tmpdir(), 'soak-'));
const h = createServer({ port: 0, dataDir, emailCodeSignIn: true, collabCoreDefault: true });
const base = `http://127.0.0.1:${h.port}`;
const rig = await createRig(h, dataDir);
const kind = (word: string) => {
  const k = rig.kinds.find((x) => x.name.includes(word));
  if (!k) throw new Error(word);
  return k;
};
const post = async (path: string, body: unknown) => {
  const r = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const t = await r.text();
  if (!r.ok) console.log('POST', path, r.status, t.slice(0, 200));
  return t ? JSON.parse(t) : {};
};
const ALICE = { id: 'agent-alice', name: 'Alice', kind: 'agent' };

// One board the size of a working one: 400 rows, and 1,200 recorded changes.
const big = await kind('a board').make(0);
const rows: string[] = [];
for (let i = 0; i < 400; i++) {
  const r = await post(`/workspaces/${big.ws}/tasks`, {
    title: `Riverbend row ${i}`,
    body: 'tide '.repeat(200),
    author: ALICE,
  });
  rows.push(r.task.id);
}
for (let i = 0; i < 800; i++)
  await post(`/workspaces/${big.ws}/tasks/${rows[i % 400]}/title`, {
    title: `Riverbend row ${i}`,
    author: ALICE,
  });

const small: Array<{ k: (typeof rig.kinds)[number]; docs: { ws: string; docId: string }[] }> = [];
for (const k of rig.kinds) {
  const docs = [];
  for (let n = 1; n <= 8; n++) docs.push(await k.make(n));
  small.push({ k, docs });
}
const note = (docId: string, tag: string) => {
  const d = h.docStore.peek(docId)?.ydoc;
  if (d) tagOf.set(d, tag);
};
const evictAll = () => {
  for (const id of [...(h.docStore as unknown as { docs: Map<string, unknown> }).docs.keys()]) {
    const d = h.docStore.peek(id);
    if (d && d.conns.size === 0) {
      note(id, id.startsWith('ws:') ? 'board' : id.startsWith('task:') ? 'body' : 'doc');
      h.docStore.evictDoc(id);
    }
  }
};
const report = (label: string, force: boolean) => {
  if (force) {
    Bun.gc(true);
    Bun.gc(true);
  }
  const s = heapStats();
  const m = process.memoryUsage();
  const alive: Record<string, number> = {};
  const total: Record<string, number> = {};
  for (const r of destroyed) {
    total[r.tag] = (total[r.tag] ?? 0) + 1;
    if (r.ref.deref()) alive[r.tag] = (alive[r.tag] ?? 0) + 1;
  }
  const t = s.objectTypeCounts;
  const MB = (n: number) => Math.round(n / 1048576);
  console.log(
    `${label.padEnd(22)} ${force ? 'forced ' : 'natural'} heap=${MB(s.heapSize)} ab=${MB(m.arrayBuffers)} rss=${MB(m.rss)} str=${t.string} obj=${t.Object} arr=${t.Array} u8=${t.Uint8Array} promise=${t.Promise} fn=${t.Function} alive=${JSON.stringify(alive)} of ${JSON.stringify(total)}`,
  );
  return Object.values(alive).reduce((a, b) => a + b, 0);
};
const pause = () => new Promise((r) => setTimeout(r, 20));
let round = -1;
const phase = async (name: string, cycles: number) => {
  for (let c = 1; c <= cycles; c++) {
    round++;
    for (const { k, docs } of small)
      for (const d of docs) {
        await k.use(d, round);
      }
    await post(`/workspaces/${big.ws}/tasks/${rows[round % 400]}/title`, {
      title: `Riverbend again ${round}`,
      author: ALICE,
    });
    evictAll();
    await pause();
    if (c % Math.ceil(cycles / 4) === 0) report(`${name} ${c}`, false);
  }
  report(`${name} end`, true);
};
const CYCLES = Number(process.env.SOAK_CYCLES ?? 24);
await phase('quiet', CYCLES);

// The long-lived things a working server has, then the same loads again.
const steps: Array<[string, () => Promise<unknown>]> = [
  [
    'home',
    async () => {
      for (const p of ['/', `/workspaces/${big.ws}/home`, `/workspaces/${big.ws}`, '/workspaces']) {
        const r = await fetch(base + p, { headers: { accept: 'text/html' } });
        console.log(p, r.status, (await r.text()).length);
      }
    },
  ],
  [
    'board stream',
    async () => {
      await post(`/workspaces/${big.ws}/agents`, {
        agentId: ALICE.id,
        agentName: 'Alice',
        runtime: 'claude-code-local',
      });
      const r = await fetch(`${base}/workspaces/${big.ws}/events:stream?agentId=${ALICE.id}`, {
        headers: { accept: 'text/event-stream' },
      });
      void r.text().catch(() => {});
    },
  ],
  [
    'doc streams',
    async () => {
      for (const { docs } of small)
        for (const d of docs.slice(0, 3)) {
          const r = await fetch(
            `${base}/workspaces/${d.ws}/docs/${encodeURIComponent(d.docId)}/events:stream`,
            { headers: { accept: 'text/event-stream' } },
          );
          void r.text().catch(() => {});
        }
    },
  ],
  [
    'board page',
    async () => {
      const p = openPage(`${base.replace('http', 'ws')}/workspaces/${big.ws}/y`, base);
      await p.ready;
      p.close();
    },
  ],
  [
    'mcp',
    async () => {
      const hd = {
        ...identityHeaders('Alice', dataDir),
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };
      const send: Send = (method, headers, body) =>
        fetch(`${base}/mcp`, {
          method,
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      const sid = await initialize(send, hd);
      listen(await openStream(send, sid, hd));
      const tool = async (name: string, args: unknown) => {
        const r = await rpc(send, sid, hd, 'tools/call', { name, arguments: args });
        console.log('mcp', name, JSON.stringify(r.body).slice(0, 160));
      };
      await tool('attach_agent', { workspaceId: big.ws });
      await tool('list_tasks', { workspaceId: big.ws });
      for (const { docs } of small)
        await tool('watch_doc', { docId: docs[0]?.docId, workspaceId: docs[0]?.ws });
      await tool('declare_wait', {
        workspaceId: big.ws,
        taskId: rows[0],
        reason: 'the tide',
        minutes: 30,
      });
      await tool('task_transition', { workspaceId: big.ws, taskId: rows[1], to: 'in-progress' });
    },
  ],
];
for (const [name, step] of steps) {
  try {
    await step();
  } catch (e) {
    console.log(`step ${name} failed:`, String(e).slice(0, 300));
  }
  await phase(`after ${name}`, Math.ceil(CYCLES / 3));
}
evictAll();
// timed: past every debounce, so what is left is held.
await new Promise((r) => setTimeout(r, 3000)); // timed: past every debounce
const left = report('at rest', true);

if (left > 0) {
  // Who holds them: the shortest path from the root to each Doc.
  const snap = JSON.parse(Bun.generateHeapSnapshot('v8') as unknown as string) as {
    snapshot: { meta: { node_fields: string[]; edge_fields: string[]; edge_types: unknown[] } };
    nodes: number[];
    edges: number[];
    strings: string[];
  };
  const { node_fields: nf, edge_fields: ef, edge_types: et } = snap.snapshot.meta;
  const N = nf.length;
  const E = ef.length;
  const iName = nf.indexOf('name');
  const iEdges = nf.indexOf('edge_count');
  const eName = ef.indexOf('name_or_index');
  const eTo = ef.indexOf('to_node');
  const eType = ef.indexOf('type');
  const types = et[0] as string[];
  const count = snap.nodes.length / N;
  const first = new Uint32Array(count + 1);
  for (let i = 0; i < count; i++)
    first[i + 1] = (first[i] as number) + (snap.nodes[i * N + iEdges] as number);
  const parent = new Int32Array(count).fill(-2);
  const via = new Int32Array(count).fill(-1);
  const queue = [0];
  parent[0] = -1;
  for (let q = 0; q < queue.length; q++) {
    const n = queue[q] as number;
    for (let e = first[n] as number; e < (first[n + 1] as number); e++) {
      const t = types[snap.edges[e * E + eType] as number];
      if (t === 'weak') continue;
      const to = (snap.edges[e * E + eTo] as number) / N;
      if (parent[to] === -2) {
        parent[to] = n;
        via[to] = e;
        queue.push(to);
      }
    }
  }
  const nameOf = (i: number) =>
    (snap.strings[snap.nodes[i * N + iName] as number] ?? '?').slice(0, 40);
  const paths = new Map<string, number>();
  for (let i = 0; i < count; i++) {
    if (nameOf(i) !== 'Doc') continue;
    const parts: string[] = [];
    for (let n = i; n > 0 && parts.length < 24; n = parent[n] as number) {
      const e = via[n] as number;
      if (e < 0) {
        parts.push('UNREACHED');
        break;
      }
      const t = types[snap.edges[e * E + eType] as number];
      const nm = snap.edges[e * E + eName] as number;
      parts.push(
        `${t === 'element' || t === 'hidden' ? '[]' : (snap.strings[nm] ?? nm)}:${nameOf(n)}`,
      );
    }
    const p = parts.join(' < ');
    paths.set(p, (paths.get(p) ?? 0) + 1);
  }
  for (const [p, n] of [...paths].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log(n, p);
}
process.exit(0);
