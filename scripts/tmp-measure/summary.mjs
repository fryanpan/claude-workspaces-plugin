import { existsSync, readFileSync } from 'node:fs';
const lines = (f) =>
  existsSync(f)
    ? readFileSync(f, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
    : [];
const show = (m, n) => {
  for (const [k, v] of [...m].sort((a, b) => b[1] - a[1]).slice(0, n))
    console.log(`  ${(v / 1000).toFixed(2)}s  ${k}`);
};
const pkgOf = (k) => {
  const u = k.slice(k.lastIndexOf(' ') + 1);
  const m = /nm\/((?:@[^/]+\/)?[^/]+)/.exec(u);
  if (m) return m[1];
  if (u.startsWith('node:')) return 'node';
  const r = /(packages\/[^/]+\/(?:src|test)|scripts|templates|infra|vitest\.)/.exec(u);
  return r ? r[1] : k.split(' ')[0];
};
const rows = lines('/tmp/cpu.jsonl');
if (rows.length) {
  const root = process.cwd();
  const by = new Map();
  for (const r of rows) {
    const g = /(packages\/[^/]+|scripts|templates|infra)/.exec(r.file.replace(root, ''))?.[1];
    by.set(g, (by.get(g) ?? 0) + r.cpu);
  }
  const s = rows.map((r) => r.cpu).sort((a, b) => b - a);
  const t = s.reduce((a, b) => a + b, 0);
  console.log(
    `worker cpu in files ${(t / 1000).toFixed(1)}s over ${rows.length}; median ${s[s.length >> 1].toFixed(0)}ms; top50 ${(s.slice(0, 50).reduce((a, b) => a + b, 0) / 1000).toFixed(1)}s; peak rss ${Math.max(...rows.map((r) => r.rss)).toFixed(0)}MB; pids ${new Set(rows.map((r) => r.pid)).size}`,
  );
  const all = new Map();
  for (const r of rows) all.set(r.pid, Math.max(all.get(r.pid) ?? 0, r.all));
  console.log(
    `worker processes ${([...all.values()].reduce((a, b) => a + b, 0) / 1000).toFixed(1)}s cpu in all`,
  );
  show(by, 20);
  console.log('files by cpu');
  show(new Map(rows.map((r) => [r.file.replace(root, ''), r.cpu])), 100);
}
const prof = lines('/tmp/prof.jsonl');
if (prof.length) {
  const fn = new Map(),
    pkg = new Map(),
    nat = new Map();
  for (const r of prof) {
    for (const [k, v] of Object.entries(r.self)) {
      fn.set(k, (fn.get(k) ?? 0) + v);
      pkg.set(pkgOf(k), (pkg.get(pkgOf(k)) ?? 0) + v);
    }
    for (const [k, v] of Object.entries(r.native)) nat.set(k, (nat.get(k) ?? 0) + v);
  }
  console.log('by package');
  show(pkg, 50);
  console.log('by function');
  show(fn, 110);
  console.log('native by caller');
  show(nat, 70);
}
