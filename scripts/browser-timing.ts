/**
 * Where a browser driver's time goes, one JSON line per process, when
 * `CW_BROWSER_TIMING` names a folder. Off otherwise. TEMPORARY measurement.
 */
import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const DIR = process.env.CW_BROWSER_TIMING;
const T0 = performance.timeOrigin;
type Mark = { what: string; at: number; ms: number };
const marks: Mark[] = [];
const sleeps: Record<string, number> = {};
let chromeCpuMs = 0;

export const timing = !!DIR;
export function mark(what: string, startedAt: number): void {
  if (DIR)
    marks.push({ what, at: Math.round(startedAt - T0), ms: Math.round(Date.now() - startedAt) });
}
export async function timed<T>(what: string, run: () => Promise<T>): Promise<T> {
  const t = Date.now();
  try {
    return await run();
  } finally {
    mark(what, t);
  }
}
export function slept(ms: number): void {
  if (DIR) sleeps[String(ms)] = (sleeps[String(ms)] ?? 0) + 1;
}

/** CPU used so far by `pid` and its descendants (Linux). */
export function treeCpu(pid: number | undefined): void {
  if (!DIR || pid === undefined || process.platform !== 'linux') return;
  const kids = new Map<number, number[]>();
  const cpu = new Map<number, number>();
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const s = readFileSync(`/proc/${d}/stat`, 'utf8');
      const f = s.slice(s.lastIndexOf(')') + 2).split(' ');
      const ppid = Number(f[1]);
      cpu.set(Number(d), (Number(f[11]) + Number(f[12]) + Number(f[13]) + Number(f[14])) * 10);
      kids.set(ppid, [...(kids.get(ppid) ?? []), Number(d)]);
    } catch {}
  }
  const walk = (p: number): void => {
    chromeCpuMs += cpu.get(p) ?? 0;
    for (const k of kids.get(p) ?? []) walk(k);
  };
  walk(pid);
}

if (DIR) {
  process.on('exit', () => {
    const c = process.cpuUsage();
    const ru = process.resourceUsage();
    appendFileSync(
      join(DIR, 'timing.jsonl'),
      `${JSON.stringify({
        argv: process.argv.slice(1).map((a) => a.replace(/^.*\/(packages|scripts)\//, '$1/')),
        pid: process.pid,
        start: Math.round(T0),
        total: Math.round(Date.now() - T0),
        cpu: Math.round((c.user + c.system) / 1000),
        rss: ru.maxRSS,
        chromeCpuMs,
        marks,
        sleeps,
      })}\n`,
    );
  });
}
