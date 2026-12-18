// TEMPORARY measurement.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { diskTree, moduleGraph } from '../module-graph.ts';
import { packLists } from '../server-durations.ts';
import { REPO_ROOT, SUITE_DIR, discover } from '../test-server.ts';
import { splitTiers } from '../test-tiers.ts';
import { loadUnitTable, unitWeight } from '../unit-table.ts';
import { readOutput } from '../test-unit.ts';
const sh = async (args: string[], env: Record<string, string> = {}) => {
  const t = performance.now();
  const e: Record<string, string | undefined> = { ...process.env, ...env };
  const c = Bun.spawn(args, { cwd: REPO_ROOT, env: e, stdout: 'pipe', stderr: 'pipe', timeout: 400000 });
  const [o, r] = await Promise.all([new Response(c.stdout).text(), new Response(c.stderr).text()]);
  const code = await c.exited;
  return { code, text: `${o}\n${r}`, wall: performance.now() - t, cpu: Number(c.resourceUsage()?.cpuTime.total ?? 0) / 1000 };
};
const what = process.argv[2];
const dir = `${SUITE_DIR}/zzprobe`;
const abs = `${REPO_ROOT}/${dir}`;
if (what === 'synthetic') {
  mkdirSync(abs, { recursive: true });
  writeFileSync(`${abs}/count.ts`, `const g = globalThis as any; g.__n = (g.__n ?? 0) + 1; export const n = g.__n;\n`);
  const kinds: Record<string, string> = {
    nothing: '',
    server: `import { createServer } from '../../src/server.ts'; void createServer;`,
    core: `import * as c from '@claude-workspaces/core'; void c;`,
    yjs: `import * as Y from 'yjs'; void Y;`,
  };
  for (const [k, imp] of Object.entries(kinds)) {
    for (let i = 0; i < 60; i++) {
      writeFileSync(`${abs}/${k}-${i}.test.ts`, `import { it } from 'bun:test'; import { n } from './count.ts'; ${imp}\nit('x', () => { if (${i} === 59 || ${i} === 0) console.log('evaluations', n); });\n`);
    }
    writeFileSync(`${abs}/${k}-entry.test.ts`, Array.from({ length: 60 }, (_, i) => `await import('./${k}-${i}.test.ts');`).join('\n'));
    for (const n of [1, 2, 20, 60]) {
      const r = await sh(['bun', 'test', ...Array.from({ length: n }, (_, i) => `./${dir}/${k}-${i}.test.ts`)]);
      console.log(`SYN ${k} files=${n} cpu=${r.cpu.toFixed(0)}ms wall=${r.wall.toFixed(0)}ms code=${r.code} ${(r.text.match(/evaluations \d+/g) ?? []).join(',')}`);
    }
    const r = await sh(['bun', 'test', `./${dir}/${k}-entry.test.ts`]);
    console.log(`SYN ${k} one-entry cpu=${r.cpu.toFixed(0)}ms wall=${r.wall.toFixed(0)}ms code=${r.code} ${(r.text.match(/evaluations \d+/g) ?? []).join(',')}`);
  }
} else {
  const [, , , label = 'base', procs = '4', limit = '1', ...rest] = process.argv;
  const env = Object.fromEntries(rest.filter((r) => r.includes('=') && !r.startsWith('-')).map((r) => r.split('=') as [string, string]));
  const flags = rest.filter((r) => r.startsWith('-'));
  const table = loadUnitTable();
  const lane = splitTiers(moduleGraph(diskTree(REPO_ROOT)), discover(REPO_ROOT, SUITE_DIR).filter((f) => !f.includes('zzprobe')), table.starts).lane;
  const all = packLists(lane, 20, (f) => unitWeight(table, f));
  const lists = all.slice(0, Math.ceil(20 * Number(limit)));
  const out = `/tmp/zz-${label}`;
  mkdirSync(out, { recursive: true });
  writeFileSync('/tmp/chunk0.txt', (all[Number(process.env.ZZ_CHUNK ?? 3)] ?? []).join(' '));
  const t0 = performance.now();
  let next = 0, cpu = 0, pass = 0, fail = 0, skip = 0;
  await Promise.all(Array.from({ length: Number(procs) }, async () => {
    for (let i = next++; i < lists.length; i = next++) {
      const r = await sh(['bun', ...flags, 'test', '--preload', './scripts/zz/split.preload.ts', '--preload', './scripts/zz/cheap.preload.ts', ...(process.env.ZZ_PROFDIR ? ['--preload', './scripts/zz/prof.preload.ts'] : []), ...(lists[i] ?? [])], { ...env, ZZ_OUT: `${out}/${i}.json`, ZZ_COUNTS: `${out}.counts`, ...(process.env.ZZ_PROFDIR ? { ZZ_PROF: `${process.env.ZZ_PROFDIR}/${i}.json` } : {}) });
      const told = readOutput(r.text);
      cpu += r.cpu; pass += told.pass; fail += told.fail; skip += told.skip;
      if (r.code !== 0) console.log(`  red ${label} ${(r.text.match(/^\(fail\).*$/gm) ?? [r.text.slice(-600)]).join(' | ')}`);
    }
  }));
  const ps = readdirSync(out).map((f) => JSON.parse(readFileSync(`${out}/${f}`, 'utf8')));
  const rows = ps.flatMap((p) => Object.entries(p.files as Record<string, any>));
  const s = (k: string) => (rows.reduce((a, [, r]) => a + r[k], 0) / 1000).toFixed(1);
  const threads: Record<string, number> = {};
  for (const p of ps) for (const [k, v] of Object.entries(p.threads as Record<string, number>)) threads[k] = (threads[k] ?? 0) + v;
  console.log(`LANE ${label} procs=${procs} wall=${((performance.now() - t0) / 1000).toFixed(1)}s cpu=${(cpu / 1000).toFixed(1)}s boot=${(ps.reduce((a, p) => a + p.boot, 0) / 1000).toFixed(1)} load=${s('load')} gap=${s('gap')} body=${s('body')} pass=${pass} fail=${fail} skip=${skip} peak=${Math.max(...ps.map((p) => p.rss)).toFixed(0)}MB`);
  console.log(`  threads ${Object.entries(threads).sort((a, b) => b[1] - a[1]).slice(0, 9).map(([k, v]) => `${k}=${(v / 1000).toFixed(1)}`).join(' ')}`);
  if (existsSync(`${out}.counts`)) {
    const c: Record<string, [number, number]> = {};
    for (const l of readFileSync(`${out}.counts`, 'utf8').split('\n').filter(Boolean)) for (const [k, v] of Object.entries(JSON.parse(l) as typeof c)) c[k] = [(c[k]?.[0] ?? 0) + v[0], (c[k]?.[1] ?? 0) + v[1]];
    console.log(`  counts ${Object.entries(c).map(([k, v]) => `${k}=${v[0]}x/${(v[1] / 1000).toFixed(1)}s`).join(' ')}`);
  }
  if (label === 'base') {
    for (const k of ['load', 'gap', 'body']) {
      console.log(`  top ${k}`);
      for (const [f, r] of rows.sort((a, b) => b[1][k] - a[1][k]).slice(0, 25)) console.log(`    ${r[k].toFixed(0)}ms tests=${r.tests} ${f.split('/').at(-1)}`);
    }
    const l = rows.map(([, r]) => r.load).sort((a, b) => a - b);
    console.log(`  load percentiles ${[0.1, 0.25, 0.5, 0.75, 0.9, 0.97].map((p) => l[Math.floor(l.length * p)].toFixed(0)).join(' ')}`);
    const p0 = Object.entries(ps[0].files as Record<string, any>);
    console.log(`  one process in order: ${p0.map(([, r]) => `${r.load.toFixed(0)}/${r.reg}`).join(' ')}`);
  }
}
export {};
