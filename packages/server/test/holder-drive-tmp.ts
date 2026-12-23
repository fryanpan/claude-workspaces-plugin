// TEMPORARY measuring file: never merged. Builds a production-shaped data
// dir, then drives the server with production's request mix, sped up.
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Y from 'yjs';
import { appendParagraph, openPage } from './collab-core-page.ts';

const env = (k: string, d: number) => Number(process.env[k] ?? d);
const BOARDS = env('BOARDS', 30);
const TASKS = env('TASKS', 100);
const DOCS = env('DOCS', 25);
const SPEED = env('SPEED', 20);
const VHOURS = env('VHOURS', 6);
const RATE = env('RATE', 1);
const OFF = new Set((process.env.OFF ?? '').split(',').filter(Boolean));
const PORT = 18787;
const CONTROL = 18788;
const base = `http://127.0.0.1:${PORT}`;
const root = mkdtempSync(join(tmpdir(), 'holder-'));
const dataDir = join(root, 'data');
const files = join(root, 'files');
mkdirSync(dataDir);
mkdirSync(files);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const bad = new Map<string, number>();
const req = async (
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) => {
  const r = await fetch(base + path, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const t = await r.text();
  if (!r.ok) {
    const k = `${method} ${path.replace(/(ws-|w-|t-|g-|d-)?[A-Za-z0-9_%-]{8,}/g, ':id')} ${r.status} ${t.slice(0, 160)}`;
    bad.set(k, (bad.get(k) ?? 0) + 1);
  }
  try {
    return t ? JSON.parse(t) : {};
  } catch {
    return {};
  }
};
const post = (p: string, b: unknown) => req('POST', p, b);
const boot = async (speed: number, log: string) => {
  const args = speed > 1 ? ['--preload', './test/accel-tmp.ts'] : [];
  const child = spawn('bun', [...args, 'test/holder-server-tmp.ts'], {
    env: {
      ...process.env,
      SPEED: String(speed),
      PORT: String(PORT),
      CONTROL: String(CONTROL),
      DATA_DIR: dataDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const keep = (b: Buffer) => appendFileSync(log, b);
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  for (let i = 0; i < 600; i++) {
    try {
      if ((await fetch(`${base}/health`)).status < 500) return child;
    } catch {}
    await sleep(100);
  }
  throw new Error('the server did not start');
};
const stop = async (child: ReturnType<typeof spawn>) => {
  const gone = new Promise((r) => child.once('exit', r));
  await fetch(`http://127.0.0.1:${CONTROL}/stop`).catch(() => {});
  await Promise.race([gone, sleep(20_000)]);
  child.kill('SIGKILL');
};

const agents = Array.from({ length: 10 }, (_, i) => ({
  id: `agent-harbor-${i}`,
  name: `Harbor ${i}`,
  kind: 'agent',
}));
const ALICE = { id: 'person-alice', name: 'Alice', kind: 'human' };
const words =
  'tide harbour noon chart sailor quay lantern current buoy signal ferry mooring ebb'.split(' ');
let seed = 7;
const rnd = (n: number) => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed % n;
};
const pick = <T>(a: readonly T[]): T => a[rnd(a.length)] as T;
const prose = (n: number) => Array.from({ length: n }, () => pick(words)).join(' ');
const at = (ws: string, id: string) => `/workspaces/${ws}/docs/${encodeURIComponent(id)}`;

// ---- the corpus
console.log('building');
let child = await boot(1, join(root, 'build.log'));
const boards: string[] = [];
const tasks: Array<{ ws: string; id: string }> = [];
const docs: Array<{ ws: string; id: string; file: string }> = [];
const threaded: Array<{ ws: string; id: string; threads: string[] }> = [];
for (let b = 0; b < BOARDS; b++) {
  const { workspace } = await post('/workspaces', {
    name: `Riverbend ${b}`,
    author: agents[b % 10],
  });
  const ws = workspace.id as string;
  boards.push(ws);
  const lead = agents[b % 10]!;
  await req('PUT', `/workspaces/${ws}/lead`, { leadAgentId: lead.id, author: lead });
  await post(`/workspaces/${ws}/agents`, {
    agentId: lead.id,
    agentName: lead.name,
    runtime: 'claude-code-local',
  });
}
const pool = async (n: number, f: (i: number) => Promise<void>) => {
  let i = 0;
  await Promise.all(
    Array.from({ length: 12 }, async () => {
      while (i < n) await f(i++);
    }),
  );
};
await pool(BOARDS * TASKS, async (i) => {
  const ws = boards[i % BOARDS]!;
  const author = agents[i % 10]!;
  const { task } = await post(`/workspaces/${ws}/tasks`, {
    title: `Sailor can ${prose(5)} ${i}`,
    body: `## Goal\n\n${prose(120)}\n\n- ${prose(20)}\n- ${prose(20)}`,
    author,
    status: i % 3 === 0 ? 'in-progress' : 'todo',
  });
  if (!task) return;
  tasks.push({ ws, id: task.id });
  if (i % 10 < 6) {
    const id = `task:${task.id}`;
    const threads: string[] = [];
    for (let t = 0; t < 1 + (i % 3); t++) {
      const r = await post(`${at(ws, id)}/threads`, {
        author: t % 2 ? ALICE : author,
        text: prose(60),
        anchor: { kind: 'subject' },
      });
      const tid = r.thread?.id ?? r.threadId;
      if (!tid) continue;
      threads.push(tid);
      for (let c = 0; c < 4; c++)
        await post(`${at(ws, id)}/threads/${tid}/comments`, {
          author: c % 2 ? ALICE : author,
          text: prose(60),
        });
    }
    threaded.push({ ws, id, threads });
  }
});
await pool(BOARDS * DOCS, async (i) => {
  const ws = boards[i % BOARDS]!;
  const author = agents[i % 10]!;
  const file = join(files, `chart-${i}.md`);
  writeFileSync(
    file,
    `# Chart ${i}\n\n${Array.from({ length: 40 }, (_, p) => `Mark ${p} of ${i}: ${prose(40)}`).join('\n\n')}\n`,
  );
  const { docId } = await post(`/workspaces/${ws}/docs`, {
    docId: `chart-${i}`,
    type: 'markdown',
    sourceUrl: file,
  });
  if (!docId) return;
  docs.push({ ws, id: docId, file });
  const threads: string[] = [];
  for (let t = 0; t < 4; t++) {
    const r = await post(`${at(ws, docId)}/threads/by_find`, {
      author,
      text: prose(50),
      find: `Mark ${t * 9} of ${i}:`,
    });
    const tid = r.thread?.id ?? r.threadId;
    if (!tid) continue;
    threads.push(tid);
    for (let c = 0; c < 3; c++)
      await post(`${at(ws, docId)}/threads/${tid}/comments`, { author: ALICE, text: prose(50) });
  }
  threaded.push({ ws, id: docId, threads });
});
await stop(child);
console.log(
  `boards ${boards.length} tasks ${tasks.length} docs ${docs.length} threaded ${threaded.length}`,
);
for (const [k, n] of bad) console.log('bad', n, k);
bad.clear();

// Long histories: many small edits by many clients, as a working doc has.
const states = (readdirSync(dataDir, { recursive: true }) as string[]).filter((f) =>
  f.endsWith('.ydoc'),
);
let bytes = 0;
states.forEach((f, i) => {
  const p = join(dataDir, f);
  const y = new Y.Doc();
  Y.applyUpdate(y, readFileSync(p));
  const edits = i % 10 === 0 ? 3000 : i % 3 === 0 ? 800 : 150;
  for (let c = 0; c < 6; c++) {
    y.clientID = 1000 + i * 10 + c;
    const m = y.getMap('tide-history');
    y.transact(() => {
      for (let e = 0; e < edits / 6; e++) m.set(`k${e % 40}`, `${prose(3)} ${e}`);
    });
  }
  const out = Y.encodeStateAsUpdate(y);
  bytes += out.byteLength;
  writeFileSync(p, out);
});
console.log(`${states.length} states, ${(bytes / 1e6).toFixed(0)}MB`);
// A large events log.
const EVENTS_MB = env('EVENTS_MB', 60);
const logs = (readdirSync(dataDir, { recursive: true }) as string[]).filter((f) =>
  f.endsWith('.events.jsonl'),
);
for (const [i, f] of logs.entries()) {
  const p = join(dataDir, f);
  const old = readFileSync(p, 'utf8');
  const want = (EVENTS_MB * 1e6 * (i === 0 ? 0.4 : 0.6 / logs.length)) | 0;
  if (old.length === 0) continue;
  writeFileSync(p, old.repeat(Math.max(1, Math.round(want / old.length))));
}
console.log(
  `${logs.length} event logs, ${logs.reduce((n, f) => n + statSync(join(dataDir, f)).size, 0) / 1e6}MB`,
);

// ---- the run
const runLog = join(root, 'run.log');
child = await boot(SPEED, runLog);
const cookie = await (await fetch(`http://127.0.0.1:${CONTROL}/cookie`)).text();
const own = { cookie, origin: base };
const streams: AbortController[] = [];
const stream = async (path: string, headers: Record<string, string> = {}) => {
  const ac = new AbortController();
  streams.push(ac);
  const r = await fetch(base + path, {
    headers: { accept: 'text/event-stream', ...headers },
    signal: ac.signal,
  });
  if (!r.ok) bad.set(`stream ${path.slice(0, 40)} ${r.status}`, 1);
  void (async () => {
    try {
      const rd = r.body!.getReader();
      while (!(await rd.read()).done);
    } catch {}
  })();
};
if (!OFF.has('streams')) {
  for (let b = 0; b < BOARDS; b++) {
    const a = agents[b % 10]!;
    await stream(`/workspaces/${boards[b]}/events:stream?agentId=${a.id}`);
  }
  for (const d of docs.slice(0, 5)) await stream(`${at(d.ws, d.id)}/events:stream`);
}
const wsBase = base.replace('http', 'ws');
const pages = OFF.has('pages')
  ? []
  : [
      ...boards.slice(0, 4).map((ws) => openPage(`${wsBase}/workspaces/${ws}/y`, base, { cookie })),
      ...docs.slice(0, 4).map((d) => openPage(`${wsBase}${at(d.ws, d.id)}/y`, base, { cookie })),
    ];
await Promise.race([Promise.all(pages.map((p) => p.ready)), sleep(20_000)]);

type Job = [name: string, per5min: number, run: (n: number) => Promise<unknown>];
const hot = threaded.slice(0, 120);
const jobs: Job[] = [
  [
    'threads',
    218,
    async (n) => {
      const d = n % 10 === 0 ? pick(threaded) : pick(hot);
      await req('GET', `${at(d.ws, d.id)}/threads`);
    },
  ],
  [
    'mirror',
    8,
    async (n) => {
      const b = rnd(BOARDS);
      const a = agents[b % 10]!;
      await post(
        `/workspaces/${boards[b]}/agents/${encodeURIComponent(n % 2 ? a.name : a.id)}/mirror`,
        n % 3
          ? { kind: 'tools', calls: [{ name: 'Bash', input: prose(100), output: prose(300) }] }
          : { kind: 'text', messageId: `m-${n}`, index: 0, final: true, text: prose(200) },
      );
    },
  ],
  ['deploy', 10, () => req('GET', '/api/deploy')],
  [
    'prompts',
    2,
    async (n) => {
      const b = rnd(BOARDS);
      const a = agents[b % 10]!;
      await post(
        `/workspaces/${boards[b]}/agents/${encodeURIComponent(a.id)}/prompts`,
        n % 2
          ? { typed: true, text: prose(40), sessionId: `s-${b}` }
          : { typed: false, sessionId: `s-${b}`, channel: { text: prose(20), author: 'Alice' } },
      );
    },
  ],
  [
    'notes',
    1.4,
    async () => {
      const b = rnd(BOARDS);
      const a = agents[b % 10]!;
      await post(`/workspaces/${boards[b]}/agents/${encodeURIComponent(a.name)}/notes`, {
        agent: a.name,
        kind: 'turn',
        text: `${prose(200)}. Should the ferry leave at noon?`,
        sessionId: `s-${b}`,
      });
    },
  ],
  [
    'heartbeat',
    1,
    async () => {
      const b = rnd(BOARDS);
      await post(`/workspaces/${boards[b]}/agents/${agents[b % 10]!.id}/heartbeat`, {
        toolCallAt: Date.now(),
      });
    },
  ],
  [
    'here',
    0.5,
    async () => {
      const d = pick(docs);
      await req(
        'POST',
        '/coach/here',
        { kind: 'view', workspaceId: d.ws, docId: d.id, visible: true, heading: prose(3) },
        own,
      );
    },
  ],
  ['inbox', 0.3, () => req('GET', '/inbox/rows')],
  [
    'suggestions',
    0.5,
    async () => {
      const d = pick(docs);
      await req('GET', `${at(d.ws, d.id)}/suggestions`);
    },
  ],
  ['home', 0.4, () => req('GET', '/', undefined, { ...own, accept: 'text/html' })],
  [
    'board',
    0.4,
    () => req('GET', `/workspaces/${pick(boards)}`, undefined, { ...own, accept: 'text/html' }),
  ],
  [
    'comment',
    1,
    async (n) => {
      const d = pick(threaded);
      if (d.threads.length)
        await post(`${at(d.ws, d.id)}/threads/${pick(d.threads)}/comments`, {
          author: n % 2 ? ALICE : agents[n % 10],
          text: prose(50),
        });
    },
  ],
  [
    'transition',
    1,
    async (n) => {
      const t = pick(tasks);
      await post(`/workspaces/${t.ws}/tasks/${t.id}/transition`, {
        to: n % 2 ? 'in-progress' : 'todo',
        author: agents[n % 10],
      });
    },
  ],
  [
    'edit',
    1,
    async (n) => {
      const d = pick(docs);
      await post(`${at(d.ws, d.id)}/find_and_replace`, {
        find: `Mark ${n % 40} of`,
        replace: `Mark ${n % 40} of`,
        author: agents[n % 10],
      });
    },
  ],
  [
    'file',
    0.5,
    async () => {
      const d = pick(docs);
      appendFileSync(d.file, `\n${prose(20)}\n`);
    },
  ],
  [
    'type',
    2,
    async (n) => {
      const p = pages[4 + (n % 4)];
      if (p) appendParagraph(p.ydoc, prose(12));
    },
  ],
];
let live = true;
const counts = new Map<string, number>();
const loops = jobs
  .filter(([name]) => !OFF.has(name))
  .map(async ([name, per5, run]) => {
    const gap = 300_000 / (per5 * RATE) / SPEED;
    let due = Date.now() + (rnd(1000) / 1000) * gap;
    for (let n = 0; live; n++) {
      await sleep(Math.max(0, due - Date.now()));
      due = Math.max(due + gap, Date.now() - 5 * gap);
      try {
        await run(n);
        counts.set(name, (counts.get(name) ?? 0) + 1);
      } catch (e) {
        bad.set(
          `${name} ${String(e).slice(0, 80)}`,
          (bad.get(`${name} ${String(e).slice(0, 80)}`) ?? 0) + 1,
        );
      }
    }
  });
const reports = VHOURS * 4;
const snap = async (f: string) => {
  await fetch(`http://127.0.0.1:${CONTROL}/snapshot?f=${encodeURIComponent(f)}`);
  const p = spawn('bun', ['test/subtrees-tmp.ts', f], { stdio: 'inherit' });
  await new Promise((r) => p.once('exit', r));
};
for (let i = 1; i <= reports; i++) {
  await sleep((15 * 60_000) / SPEED);
  const text = await (await fetch(`http://127.0.0.1:${CONTROL}/`)).text();
  console.log(`t=${(i / 4).toFixed(2)}h ${text}`);
  if (i === 2 && process.env.SNAP !== 'end') await snap(join(root, 'early.heapsnapshot'));
}
console.log('requests', JSON.stringify(Object.fromEntries(counts)));
for (const [k, n] of [...bad].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log('bad', n, k);
await snap(join(root, 'late.heapsnapshot'));
live = false;
const lines = readFileSync(runLog, 'utf8').split('\n');
const tally = new Map<string, number>();
for (const l of lines) {
  const k = l.replace(/[0-9]+/g, '#').slice(0, 90);
  tally.set(k, (tally.get(k) ?? 0) + 1);
}
for (const [k, n] of [...tally].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log('log', n, k);
for (const l of lines.filter((l) => l.includes('[doc-store] mem')).slice(-2)) console.log(l);
process.exit(0);
