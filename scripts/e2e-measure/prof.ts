// Temporary measurement: where a browser driver's wall time goes. Removed before merge.
import { appendFileSync } from 'node:fs';
import { basename } from 'node:path';

const out = process.env.E2E_PROF_OUT;
const me = basename(process.argv[1] ?? '?');
if (out) {
  const t0 = performance.now();
  const sites = new Map<string, { n: number; ms: number }>();
  const add = (key: string, ms: number) => {
    const s = sites.get(key) ?? { n: 0, ms: 0 };
    s.n++;
    s.ms += ms;
    sites.set(key, s);
  };
  const site = () => {
    const lines = (new Error().stack ?? '').split('\n').slice(1);
    const own = lines.filter((l) => /(test|scripts)\//.test(l) && !l.includes('e2e-measure'));
    const short = own.map((l) => l.replace(/^.*\/([^/]+:\d+):\d+\)?$/, '$1').trim());
    return short.slice(0, 3).join(' < ');
  };
  const real = globalThis.setTimeout;
  const wrapped = (fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => {
    const where = site();
    const at = performance.now();
    return real(() => {
      if (where) add(`sleep ${ms} ${where}`, performance.now() - at);
      fn(...a);
    }, ms);
  };
  globalThis.setTimeout = Object.assign(wrapped, real) as unknown as typeof setTimeout;
  const build = Bun.build.bind(Bun);
  try {
    Bun.build = (async (o: Parameters<typeof build>[0]) => {
      const at = performance.now();
      const r = await build(o);
      add('Bun.build', performance.now() - at);
      return r;
    }) as typeof Bun.build;
  } catch {}
  const serve = Bun.serve.bind(Bun);
  let served = 0;
  try {
    Bun.serve = ((o: never) => {
      served ||= performance.now() - t0;
      return serve(o);
    }) as typeof Bun.serve;
  } catch {}
  process.on('exit', () => {
    const cpu = process.cpuUsage();
    appendFileSync(
      out,
      `${JSON.stringify({
        me,
        args: process.argv.slice(2, 4),
        ms: Math.round(performance.now() - t0),
        cpu: Math.round((cpu.user + cpu.system) / 1000),
        served: Math.round(served),
        sites: [...sites]
          .sort((a, b) => b[1].ms - a[1].ms)
          .slice(0, 14)
          .map(([k, v]) => [k, v.n, Math.round(v.ms)]),
      })}\n`,
    );
  });
}
