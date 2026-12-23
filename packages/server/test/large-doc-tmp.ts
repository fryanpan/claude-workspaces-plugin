// TEMPORARY measuring file: never merged. One large bound doc, edited through
// an anchor against the real server, with the footprint sampled throughout.
import { type ChildProcess, spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const EDITS = Number(process.env.EDITS ?? 0);
const ONE_LIST = process.env.ONE_LIST === '1';
const DASH = process.env.DASH === '1';
const PORT = 18787;
const base = `http://127.0.0.1:${PORT}`;
const root = mkdtempSync(join(tmpdir(), 'large-'));
const dataDir = join(root, 'data');
mkdirSync(dataDir);
const file = join(root, 'harbour.md');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let seed = 7;
const rnd = (n: number) => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return (seed >> 8) % n;
};
const words =
  'tide harbour noon chart sailor quay lantern current buoy signal ferry mooring ebb **Alice** **Bob asked** `chart.ts` *slack water* [the log](https://example.com/log) $5 Riverbend Saltmarsh Harborlight'.split(
    /(?<!\[the|\*Bob|\*slack) /,
  );
const prose = (chars: number) => {
  let s = DASH ? 'The \u2014' : 'The';
  while (s.length < chars) s += ` ${words[rnd(words.length)]}`;
  return s;
};
// 1,298 bullets, 248 paragraphs, 59 table lines, 33 headings, ~592 KB.
const parts: string[] = [];
let bullets = 1298;
let paras = 248;
for (let h = 0; h < 33; h++) {
  parts.push(`## Watch ${h}`);
  const last = h === 32;
  for (let p = 0; p < (last ? paras : 7); p++) parts.push(prose(h === 3 && p === 0 ? 5277 : 380));
  paras -= 7;
  if (h % 7 === 0)
    parts.push(
      [
        '| Hour | Tide | Who |',
        '| --- | --- | --- |',
        ...Array.from({ length: 10 }, (_, r) => `| ${r} | ${prose(60)} | Bob |`),
      ].join('\n'),
    );
  const take = ONE_LIST ? (h === 1 ? 1298 : 0) : last ? bullets : 39;
  bullets -= take;
  if (take > 0)
    parts.push(
      Array.from(
        { length: take },
        (_, b) => `${b % 9 === 8 ? '  ' : ''}- ${prose(200 + rnd(350))}`,
      ).join('\n'),
    );
}
const text = `${parts.join('\n\n')}\n`;
writeFileSync(file, text);
console.log(`doc ${text.length} chars, ${text.split('\n').length} lines, ${parts.length} blocks`);

const req = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const t = await r.text();
  if (!r.ok) console.log(`BAD ${method} ${path} ${r.status} ${t.slice(0, 300)}`);
  try {
    return t ? JSON.parse(t) : {};
  } catch {
    return {};
  }
};
const log = join(root, 'run.log');
const boot = async (mark: string) => {
  const child = spawn('bun', ['test/holder-server-tmp.ts'], {
    env: {
      ...process.env,
      PORT: String(PORT),
      CONTROL: '18788',
      DATA_DIR: dataDir,
      BIN: '1',
      MARK: mark,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const s of [child.stdout, child.stderr])
    s.on('data', (b: Buffer) => {
      for (const l of b.toString().split('\n')) if (l) appendFileSync(log, `${Date.now()} ${l}\n`);
    });
  for (let i = 0; i < 600; i++) {
    try {
      if ((await fetch(`${base}/health`)).status < 500) return child;
    } catch {}
    await sleep(100);
  }
  throw new Error('the server did not start');
};
const stop = async (c: ChildProcess) => {
  const gone = new Promise((r) => c.once('exit', r));
  c.kill('SIGTERM');
  await gone;
};
const ALICE = { id: 'agent-harbor', name: 'Harbor', kind: 'agent' };
let child = await boot('0');
const { workspace } = await req('POST', '/workspaces', { name: 'Riverbend', author: ALICE });
const ws = workspace.id as string;
const { docId } = await req('POST', `/workspaces/${ws}/docs`, {
  docId: 'harbour',
  type: 'markdown',
  sourceUrl: file,
});
const at = `/workspaces/${ws}/docs/${encodeURIComponent(docId)}`;
const anchor = async (h: number) => {
  const a = await req('POST', `${at}/agent_anchors`, { find: `Watch ${h}`, occurrence: 1 });
  return a.anchorId ?? a.id ?? a.anchor?.id;
};
const _insert = async (id: string, n: number) =>
  req('POST', `${at}/agent_anchors/${id}/insert_blocks`, {
    markdown: `- Note ${n}: ${prose(300)}\n- Second: ${prose(200)}`,
    author: ALICE,
  });
for (let i = 0; i < EDITS; i++) await _insert(await anchor(1 + (i % 9)), i);
await sleep(3000);
await stop(child);
const du = (d: string): string[] =>
  readdirSync(d, { recursive: true })
    .map((f) => join(d, String(f)))
    .filter((f) => statSync(f).isFile() && statSync(f).size > 200_000)
    .map((f) => `${f.slice(root.length)}=${(statSync(f).size / 1e6).toFixed(1)}MB`);
console.log('files', du(root).join(' '));

child = await boot('1');
const csv = join(root, 'foot.csv');
const sampler = spawn('bun', ['test/foot-tmp.ts', String(child.pid), csv], { stdio: 'inherit' });
await sleep(20_000);
const phases: Array<[string, number, number]> = [];
const phase = async (name: string, f: () => Promise<unknown>, settle = 8000) => {
  const from = Date.now();
  await f();
  const ms = Date.now() - from;
  await sleep(settle);
  phases.push([`${name} (${ms}ms)`, from, Date.now()]);
};

await phase('idle', async () => {}, 5000);
await phase('cold load', () => req('GET', `${at}/content`));
for (let n = 0; n < 6; n++)
  await phase(`one line changes ${n}`, async () => {
    const lines = readFileSync(file, 'utf8').split('\n');
    let at = 40 + n * 60;
    while (!/^The .{200}/.test(lines[at]!)) at++;
    lines[at] = `${lines[at]} Alice adds word ${n}.`;
    writeFileSync(file, lines.join('\n'));
  });
for (let n = 0; n < 3; n++)
  await phase(`one bullet changes ${n}`, async () => {
    const lines = readFileSync(file, 'utf8').split('\n');
    let at = 100 + n * 90;
    while (!/^- The .{100}/.test(lines[at]!)) at++;
    lines[at] = `${lines[at]} Bob adds bullet ${n}.`;
    writeFileSync(file, lines.join('\n'));
  });
const got = await req('GET', `${at}/content`);
console.log(
  'FINAL',
  Bun.hash(JSON.stringify([got.plainText, got.blocks])).toString(16),
  `words found ${[0, 1, 2, 3, 4, 5].filter((n) => String(got.plainText).includes(`Alice adds word ${n}.`)).length}`,
  'syncError',
  JSON.stringify(got.syncError),
);
child.kill('SIGKILL');
sampler.kill();
await sleep(500);
const rows = existsSync(csv)
  ? readFileSync(csv, 'utf8')
      .trim()
      .split('\n')
      .map((l) => l.split(' ').map(Number) as [number, number, number])
  : [];
console.log(`${rows.length} samples`);
for (const [n, a, b] of phases) {
  const r = rows.filter(([t]) => t >= a && t < b);
  console.log(
    `PHASE ${n}: start ${r[0]?.[1]} peak ${r.reduce((m, x) => Math.max(m, x[1]), 0)} end ${r.at(-1)?.[1]} lifetime ${r[0]?.[2]} -> ${r.at(-1)?.[2]}`,
  );
  for (const l of readFileSync(log, 'utf8').split('\n')) {
    const t = Number(l.slice(0, 13));
    if (t >= a && t < b && !/\[(timing|stall)\]/.test(l))
      console.log(`   ${t - a} ${l.slice(14, 220)}`);
  }
}
process.exit(0);
