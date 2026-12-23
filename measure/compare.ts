/** `bun compare.ts <label> <a.json> <b.json>`: every element and every rule of
 *  A against B. Prints counts per page and each distinct difference. */
import { readFileSync } from 'node:fs';
type Read = { values: string[]; els: Record<string, number>; rules: Record<string, number>; sheets: number };
type Run = { reads: Record<string, Read>; missed: string[] };
const [label, a, b] = process.argv.slice(2);
const load = (f?: string) => JSON.parse(readFileSync(f ?? '', 'utf8')) as Run;
const A = load(a);
const B = load(b);
console.log(`\n===== ${label} =====`);
if (A.missed.length || B.missed.length) console.log('MISSED', JSON.stringify([A.missed, B.missed]));
const kinds = new Map<string, string[]>();
const total = { els: 0, elsDiffer: 0, elsUnpaired: 0, rules: 0, rulesDiffer: 0, rulesUnpaired: 0 };
for (const page of new Set([...Object.keys(A.reads), ...Object.keys(B.reads)])) {
  const x = A.reads[page];
  const y = B.reads[page];
  if (!x || !y) {
    console.log(`${page}: ONLY IN ${x ? 'A' : 'B'}`);
    continue;
  }
  const line = [page.padEnd(26), `sheets ${x.sheets}/${y.sheets}`];
  for (const part of ['els', 'rules'] as const) {
    let same = 0;
    let differ = 0;
    const alone: string[] = [];
    for (const [k, i] of Object.entries(x[part])) {
      const j = y[part][k];
      if (j === undefined) {
        alone.push(`A only: ${k.slice(-160)}`);
        continue;
      }
      const p = (x.values[i] ?? '').split('; ');
      const q = (y.values[j] ?? '').split('; ');
      const d = p.flatMap((v, n) => (v === q[n] ? [] : [`${v}  ->  ${q[n]?.replace(/^[\w-]+: /, '')}`]));
      if (d.length === 0) same++;
      else {
        differ++;
        const what = `${part} ${d.join(' | ')}`.slice(0, 400);
        kinds.set(what, [...(kinds.get(what) ?? []), `${page} ${k.slice(-140)}`]);
      }
    }
    for (const k of Object.keys(y[part])) if (x[part][k] === undefined) alone.push(`B only: ${k.slice(-160)}`);
    line.push(`${part} compared ${same + differ} differ ${differ} unpaired ${alone.length}`);
    total[part] += same + differ;
    total[`${part}Differ`] += differ;
    total[`${part}Unpaired`] += alone.length;
    if (alone.length) line.push(`\n      ${alone.slice(0, 12).join('\n      ')}\n     `);
  }
  console.log(line.join('  '));
}
console.log('TOTAL', JSON.stringify(total));
let n = 0;
for (const [what, where] of [...kinds].sort((p, q) => q[1].length - p[1].length)) {
  if (n++ > 60) break;
  console.log(`- ${where.length}x ${what}\n    e.g. ${where.slice(0, 3).join('\n         ')}`);
}
