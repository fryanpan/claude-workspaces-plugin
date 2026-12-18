// TEMPORARY: what each candidate saves, by switch.
import { afterAll } from 'bun:test';
import { appendFileSync } from 'node:fs';
const on = new Set((process.env.ZZ_ON ?? '').split(','));
const n: Record<string, [number, number]> = {};
const add = (k: string, ms: number): void => {
  n[k] ??= [0, 0];
  n[k][0]++;
  n[k][1] += ms;
};
const cpu = (): number => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };
const bun = Bun as unknown as Record<string, (...a: any[]) => any>;
const serve = bun.serve!;
bun.serve = (o: any) => {
  const t = cpu();
  const r = o.routes ? Object.values(o.routes) : [];
  const one = on.has('noroutes') && o.fetch && r.length > 100 && r.every((x) => x === r[0]);
  const { routes: _, ...rest } = o;
  const s = serve.call(Bun, one ? rest : o);
  add(r.length > 100 ? 'serve-board' : 'serve-other', cpu() - t);
  return s;
};
const listen = bun.listen!;
bun.listen = (o: any) => { const t = cpu(); const s = listen.call(Bun, o); add('listen', cpu() - t); return s; };
const sub = crypto.subtle;
const gen = sub.generateKey.bind(sub);
const pool = new Map<string, any[]>();
let file = '';
const used = new Map<string, number>();
sub.generateKey = (async (alg: any, ext: boolean, uses: string[]) => {
  const key = JSON.stringify([alg.name, alg.modulusLength, alg.hash, ext, uses]);
  const t = performance.now();
  if (Bun.main !== file) { file = Bun.main; used.clear(); }
  const i = used.get(key) ?? 0;
  used.set(key, i + 1);
  const ps = pool.get(key) ?? [];
  pool.set(key, ps);
  if (on.has('keys') && ps[i]) return ps[i];
  const k = await gen(alg, ext, uses as never);
  ps[i] = k;
  add(`keygen-${alg.name}`, performance.now() - t);
  return k;
}) as never;
afterAll(() => appendFileSync(process.env.ZZ_COUNTS ?? '/dev/null', `${JSON.stringify(n)}\n`));
