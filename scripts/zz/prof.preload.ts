// TEMPORARY: JS self time by function, and what stays in the heap after each file.
import { afterAll, afterEach } from 'bun:test';
import { heapStats } from 'bun:jsc';
import { Session } from 'node:inspector';
import { writeFileSync } from 'node:fs';
if (process.env.ZZ_PROF) {
  const s = new Session();
  s.connect();
  s.post('Profiler.enable');
  s.post('Profiler.setSamplingInterval', { interval: 1000 });
  s.post('Profiler.start');
  afterAll(() => {
    s.post('Profiler.stop', (err: unknown, r: { profile: unknown }) => {
      writeFileSync(process.env.ZZ_PROF ?? '', JSON.stringify(err ? { err: String(err) } : r.profile));
    });
  });
}
if (process.env.ZZ_HEAP) {
  const rows: [string, number, number][] = [];
  let cur = '';
  const note = (): void => {
    Bun.gc(true);
    const h = heapStats();
    rows.push([cur, h.heapSize / 1e6, process.memoryUsage().rss / 1e6]);
  };
  afterEach(() => {
    if (Bun.main !== cur) {
      if (cur) note();
      cur = Bun.main;
    }
  });
  afterAll(() => {
    note();
    const h = heapStats();
    const top = (o: Record<string, number>): [string, number][] => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 30);
    writeFileSync(process.env.ZZ_HEAP ?? '', JSON.stringify({ rows, types: top(h.objectTypeCounts), prot: top(h.protectedObjectTypeCounts) }));
  });
}
