// TEMPORARY measuring file: never merged. Samples a process's footprint.
import { appendFileSync } from 'node:fs';
import { loadLibprocRusage } from '../src/memory-footprint.ts';
const [pid, out] = [Number(process.argv[2]), process.argv[3] as string];
const call = loadLibprocRusage();
const buf = new Uint8Array(512);
const v = new DataView(buf.buffer);
let rows = '';
for (let n = 1; ; n++) {
  if (call(pid, 4, buf) !== 0) break;
  rows += `${Date.now()} ${Math.round(Number(v.getBigUint64(72, true)) / 1048576)} ${Math.round(Number(v.getBigUint64(240, true)) / 1048576)}\n`;
  if (n % 50 === 0) {
    appendFileSync(out, rows);
    rows = '';
  }
  Bun.sleepSync(4);
}
appendFileSync(out, rows);
