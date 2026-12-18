// TEMPORARY measurement: where a process's CPU goes, per file and per thread.
import { afterAll, afterEach, beforeEach } from 'bun:test';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
const out = process.env.ZZ_OUT;
if (out) {
  const cpu = (): number => {
    const u = process.cpuUsage();
    return (u.user + u.system) / 1000;
  };
  const reg = (): number => {
    const l = (globalThis as unknown as { Loader?: { registry?: Map<string, unknown> } }).Loader;
    return l?.registry?.size ?? -1;
  };
  const files: Record<string, { load: number; gap: number; body: number; tests: number; reg: number }> = {};
  let last = cpu();
  const boot = last;
  let cur = '';
  beforeEach(() => {
    const f = Bun.main;
    const n = cpu();
    files[f] ??= { load: 0, gap: 0, body: 0, tests: 0, reg: reg() };
    const r = files[f];
    if (f !== cur) r.load += n - last;
    else r.gap += n - last;
    cur = f;
    last = n;
  });
  afterEach(() => {
    const n = cpu();
    const r = files[Bun.main];
    if (r) {
      r.body += n - last;
      r.tests++;
    }
    last = n;
  });
  afterAll(() => {
    const threads: Record<string, number> = {};
    try {
      for (const t of readdirSync('/proc/self/task')) {
        const s = readFileSync(`/proc/self/task/${t}/stat`, 'utf8');
        const name = s.slice(s.indexOf('(') + 1, s.lastIndexOf(')'));
        const rest = s.slice(s.lastIndexOf(')') + 2).split(' ');
        threads[name] = (threads[name] ?? 0) + (Number(rest[11]) + Number(rest[12])) * 10;
      }
    } catch {}
    writeFileSync(out, JSON.stringify({ boot, total: cpu(), threads, files, rss: process.memoryUsage().rss / 1e6 }));
  });
}
