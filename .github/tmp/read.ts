import { readFileSync } from 'node:fs';
let tries = 0;
let missed = 0;
const slow: number[] = [];
for (const f of process.argv.slice(2)) {
  let run: { tries: Record<string, unknown>[] };
  try {
    run = JSON.parse(readFileSync(f, 'utf8').trim().split('\n').pop() ?? '');
  } catch {
    console.log(`${f}: no result`);
    continue;
  }
  for (const t of run.tries) {
    tries++;
    if (t.landedAfterMs !== null) slow.push(Number(t.landedAfterMs));
    if (t.inFileAfterOnline === 1 && !t.missing) continue;
    missed++;
    console.log(`MISS ${f} ${JSON.stringify(t, null, 1)}`);
  }
}
slow.sort((a, b) => a - b);
const at = (q: number) => slow[Math.floor((slow.length - 1) * q)];
console.log(
  `RESULT tries=${tries} missed=${missed} landed ms p50=${at(0.5)} p99=${at(0.99)} max=${at(1)}`,
);
