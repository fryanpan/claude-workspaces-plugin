// Which files leave a server running, and where the loop monitor's time goes.
import { afterAll, afterEach } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { LoopLagMonitor } from '../packages/server/src/event-loop.ts';
const live = new Map<object, string>();
const ticks = new Map<string, { n: number; ms: number; liveMax: number }>();
const p = LoopLagMonitor.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
const { start, stop, tick } = p;
const who = () => Bun.main.split('/').at(-1) ?? '';
p.start = function (...a) { live.set(this, who()); return start?.apply(this, a); };
p.stop = function (...a) { live.delete(this); return stop?.apply(this, a); };
p.tick = function (...a) {
  const t = performance.now();
  const r = tick?.apply(this, a);
  const w = ticks.get(who()) ?? { n: 0, ms: 0, liveMax: 0 };
  w.n++; w.ms += performance.now() - t; w.liveMax = Math.max(w.liveMax, live.size);
  ticks.set(who(), w);
  return r;
};
const serve = Bun.serve; let serves = 0, serveMs = 0;
(Bun as unknown as Record<string, unknown>).serve = (o: never) => { const t = performance.now(); const s = serve(o); serves++; serveMs += performance.now() - t; return s; };
let tests = 0;
afterEach(() => { tests++; });
afterAll(() => {
  const left = new Map<string, number>();
  for (const f of live.values()) left.set(f, (left.get(f) ?? 0) + 1);
  const top = [...ticks].sort((a, b) => b[1].ms - a[1].ms).slice(0, 12).map(([f, v]) => `${f} n=${v.n} ${v.ms.toFixed(0)}ms live=${v.liveMax}`);
  const all = [...ticks.values()].reduce((a, v) => ({ n: a.n + v.n, ms: a.ms + v.ms }), { n: 0, ms: 0 });
  writeFileSync(process.env.COUNT_OUT ?? '/dev/null', JSON.stringify({ tests, serves, serveMs: Math.round(serveMs), ticks: all, left: [...left].sort((a, b) => b[1] - a[1]), top }, null, 1));
});
