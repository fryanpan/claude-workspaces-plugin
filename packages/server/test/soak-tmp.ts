import { heapStats } from 'bun:jsc';
// TEMPORARY: a soak for CI, removed before the branch's final head.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Y from 'yjs';
import { resolveAgentAuthor } from '../../mcp/src/author.ts';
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
import { EvictedMark, printPaths } from './paths-tmp.ts';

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
  (this as unknown as Record<string, unknown>).__mark = new EvictedMark();
  return realDestroy.call(this);
};

const SENTRY = process.argv.includes('--sentry');
if (SENTRY) {
  const sink = Bun.serve({ port: 0, fetch: () => Response.json({}) });
  const { initServerSentry } = await import('../src/sentry.ts');
  await initServerSentry({ dsn: `http://abc@127.0.0.1:${sink.port}/1`, release: null });
}
const dataDir = mkdtempSync(join(tmpdir(), 'soak-'));
const ALICE_ID = resolveAgentAuthor({ CW_AGENT_NAME: 'Alice', CW_AUTHOR: 'agent' }).id;
const h = createServer({
  port: 0,
  dataDir,
  emailCodeSignIn: true,
  collabCoreDefault: true,
  identifyAgentCaller: async () => ({ ok: true, agentId: ALICE_ID, via: 'session' }),
});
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
    `${label.padEnd(22)} ${force ? 'forced ' : 'natural'} heap=${MB(s.heapSize)} ab=${MB(m.arrayBuffers)} rss=${MB(m.rss)} str=${t.string} obj=${t.Object} arr=${t.Array} u8=${t.Uint8Array} promise=${t.Promise} fn=${t.Function} figure=${JSON.stringify(h.docStore.stats().uncollected)} alive=${JSON.stringify(alive)} of ${JSON.stringify(total)}`,
  );
  return Object.values(alive).reduce((a, b) => a + b, 0);
};
const pause = () => new Promise((r) => setTimeout(r, 20));
let round = -1;
let each = async (_round: number): Promise<void> => {};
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
    await each(round);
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
      const text = await (await fetch(`${base}/api/agents/${ALICE_ID}/token`)).text();
      const { token } = JSON.parse(text) as { token: string };
      const hd = {
        authorization: `Bearer ${token}`,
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
      let calls = 0;
      const tool = async (name: string, args: unknown) => {
        const r = await rpc(send, sid, hd, 'tools/call', { name, arguments: args });
        if (++calls < 20) console.log('mcp', name, JSON.stringify(r.body).slice(0, 160));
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
      each = async (n) => {
        await tool('list_tasks', { workspaceId: big.ws });
        await tool('next_tasks', { workspaceId: big.ws });
        await tool('post_status', { workspaceId: big.ws, taskId: rows[2], text: `Tide ${n}` });
        await tool('declare_wait', {
          workspaceId: big.ws,
          taskId: rows[0],
          reason: `the tide ${n}`,
          minutes: 30,
        });
        await tool('task_transition', {
          workspaceId: big.ws,
          taskId: rows[(n % 300) + 3],
          to: 'in-progress',
        });
        for (const { docs } of small) {
          const d = docs[n % docs.length];
          await tool('list_threads', { docId: d?.docId, workspaceId: d?.ws });
        }
        await (await fetch(`${base}/`, { headers: { accept: 'text/html' } })).text();
      };
    },
  ],
];
for (const [name, step] of steps) {
  try {
    await step();
  } catch (e) {
    console.log(`step ${name} failed:`, String(e).slice(0, 300));
  }
  await phase(`after ${name}`, name === 'mcp' ? CYCLES * 2 : Math.ceil(CYCLES / 3));
}
evictAll();
// timed: past every debounce, so what is left is held.
await new Promise((r) => setTimeout(r, 3000)); // timed: past every debounce
const left = report('at rest', true);

if (left > 0) printPaths();
process.exit(0);
