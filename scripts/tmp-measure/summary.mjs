import { readFileSync, readdirSync } from 'node:fs';
const rows = readFileSync('/tmp/prof.jsonl', 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const root = process.cwd();
const show = (m, n) => { for (const [k, v] of [...m].sort((a, b) => b[1] - a[1]).slice(0, n)) console.log(`  ${(v / 1000).toFixed(2)}s  ${k}`); };
console.log(`worker cpu between setup and end: ${(rows.reduce((a, r) => a + r.cpu, 0) / 1000).toFixed(1)}s over ${rows.length} files`);
const fn = new Map(); const pkg = new Map(); const kind = new Map();
const pkgOf = (k) => { const u = k.slice(k.indexOf(' ') + 1); const m = /nm\/((?:@[^/]+\/)?[^/]+)/.exec(u); if (m) return m[1]; if (u.startsWith('node:')) return 'node'; const r = /(packages\/[^/]+\/(?:src|test)|scripts|templates|infra|vitest\.)/.exec(u); return r ? r[1] : k.split(' ')[0]; };
for (const r of rows) for (const [k, v] of Object.entries(r.self)) { fn.set(k, (fn.get(k) ?? 0) + v); const p = pkgOf(k); pkg.set(p, (pkg.get(p) ?? 0) + v); }
console.log('by package (self)'); show(pkg, 45); console.log('by function (self)'); show(fn, 90);
console.log('files by cpu'); show(new Map(rows.map((r) => [r.file.replace(root, ''), r.cpu])), 130);
for (const f of readdirSync('/tmp/mainprof')) { const p = JSON.parse(readFileSync(`/tmp/mainprof/${f}`, 'utf8')); const by = new Map(p.nodes.map((n) => [n.id, n])); const m = new Map(), g = new Map(); p.samples.forEach((id, i) => { const c = by.get(id).callFrame; const u = c.url.replace(/^.*node_modules\/(?:\.bun\/[^/]+\/node_modules\/)?/, 'nm/'); const k = `${c.functionName || '(anon)'} ${u}:${c.lineNumber + 1}`; const d = p.timeDeltas[i] / 1000; m.set(k, (m.get(k) ?? 0) + d); g.set(pkgOf(k), (g.get(pkgOf(k)) ?? 0) + d); }); console.log(`main ${f}`); show(g, 15); show(m, 45); }
