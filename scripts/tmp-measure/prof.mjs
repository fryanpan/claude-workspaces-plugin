import { appendFileSync } from 'node:fs';
import inspector from 'node:inspector';
const K = Symbol.for('cw.tmp.prof');
export function begin() {
  const w = globalThis;
  if (!w[K]) { const s = new inspector.Session(); s.connect(); s.post('Profiler.enable'); s.post('Profiler.setSamplingInterval', { interval: 1000 }); Object.defineProperty(w, K, { value: { s }, configurable: true }); }
  w[K].cpu = process.cpuUsage();
  w[K].s.post('Profiler.start');
}
export function end(file) {
  const { s, cpu } = globalThis[K];
  const u = process.cpuUsage(cpu);
  s.post('Profiler.stop', (_e, r) => {
    const p = r.profile; const by = new Map(p.nodes.map((n) => [n.id, n])); const self = {};
    p.samples.forEach((id, i) => { const c = by.get(id).callFrame; const k = `${c.functionName || '(anon)'} ${c.url.replace(/^.*node_modules\/(?:\.bun\/[^/]+\/node_modules\/)?/, 'nm/').replace(/^.*claude-[^/]*-plugin\//, '')}:${c.lineNumber + 1}`; self[k] = (self[k] ?? 0) + (p.timeDeltas[i] ?? 0) / 1000; });
    appendFileSync('/tmp/prof.jsonl', `${JSON.stringify({ file, pid: process.pid, cpu: (u.user + u.system) / 1000, self })}\n`);
  });
}
