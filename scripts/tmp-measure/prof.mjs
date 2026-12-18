import { appendFileSync } from 'node:fs';
import inspector from 'node:inspector';
const K = Symbol.for('cw.tmp.prof');
const w = globalThis;
const full = process.env.CW_PROF === 'full';
export function begin() {
  if (!w[K]) {
    Object.defineProperty(w, K, { value: { n: 0 }, configurable: true });
    if (full) {
      const s = new inspector.Session();
      s.connect();
      s.post('Profiler.enable');
      s.post('Profiler.setSamplingInterval', { interval: 1000 });
      s.post('Profiler.start');
      w[K].s = s;
    }
  }
  w[K].cpu = process.cpuUsage();
}
const short = (c) =>
  `${c.functionName || '(anon)'} ${c.url.replace(/^.*node_modules\/(?:\.bun\/[^/]+\/node_modules\/)?/, 'nm/').replace(/^.*claude-[^/]*-plugin\//, '')}:${c.lineNumber + 1}`;
export function end(file) {
  const st = w[K];
  const u = process.cpuUsage(st.cpu);
  const rss = process.memoryUsage.rss() / 1048576;
  if (!full) {
    appendFileSync(
      '/tmp/cpu.jsonl',
      `${JSON.stringify({ file, pid: process.pid, cpu: (u.user + u.system) / 1000, rss, all: (process.cpuUsage().user + process.cpuUsage().system) / 1000 })}\n`,
    );
    return;
  }
  if (++st.n % 40) return;
  st.s.post('Profiler.stop', (_e, r) => {
    const p = r.profile;
    const by = new Map(p.nodes.map((n) => [n.id, n]));
    const up = new Map();
    for (const n of p.nodes) for (const c of n.children ?? []) up.set(c, n.id);
    const self = {};
    const native = {};
    p.samples.forEach((id, i) => {
      const n = by.get(id);
      const d = (p.timeDeltas[i] ?? 0) / 1000;
      const k = short(n.callFrame);
      self[k] = (self[k] ?? 0) + d;
      if (n.callFrame.url === '' && !n.callFrame.functionName.startsWith('(')) {
        let a = id;
        const chain = [];
        while (a !== undefined && chain.length < 2) {
          const c = by.get(a).callFrame;
          if (/^(file|\/).*/.test(c.url) && !c.url.includes('node_modules')) chain.push(short(c));
          a = up.get(a);
        }
        const q = `${n.callFrame.functionName} <- ${chain.join(' <- ')}`;
        native[q] = (native[q] ?? 0) + d;
      }
    });
    appendFileSync('/tmp/prof.jsonl', `${JSON.stringify({ self, native })}\n`);
  });
  st.s.post('Profiler.start');
}
