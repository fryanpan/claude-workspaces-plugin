/** TEMPORARY: run browser test files N times each, a few at once, and print every failure whole. */
import { spawn } from 'node:child_process';

const [jobs = '5', times = '20', ...files] = process.argv.slice(2);
const queue = Array.from({ length: Number(times) }, () => files).flat();
const tally = new Map<string, { ok: number; bad: number; ms: number[] }>();
const one = (file: string): Promise<void> =>
  new Promise((done) => {
    const t = Date.now();
    const c = spawn('bunx', ['vitest', 'run', file, '--reporter=default'], {
      env: { ...process.env, NO_COLOR: '1', GITHUB_ACTIONS: '' },
    });
    let out = '';
    c.stdout.on('data', (d) => {
      out += d;
    });
    c.stderr.on('data', (d) => {
      out += d;
    });
    c.on('close', (code) => {
      const row = tally.get(file) ?? { ok: 0, bad: 0, ms: [] };
      tally.set(file, row);
      row.ms.push(Date.now() - t);
      // A pass counts only with passed tests and no skipped one.
      const passed = /Tests\s+\d+ passed \(/.test(out);
      if (code === 0 && passed) row.ok++;
      else {
        row.bad++;
        console.log(`\n##### FAILED ${file} (exit ${code})\n${out.slice(0, 9000)}`);
      }
      const cut = out.match(/at the cut, not kept yet: .*/g);
      if (cut) console.log(`${file.slice(-40)} ${code} ${cut.join(' | ').slice(0, 300)}`);
      done();
    });
  });
await Promise.all(
  Array.from({ length: Number(jobs) }, async () => {
    for (let f = queue.shift(); f; f = queue.shift()) await one(f);
  }),
);
for (const [f, r] of tally) {
  r.ms.sort((a, b) => a - b);
  console.log(`TALLY ${f} ok ${r.ok} bad ${r.bad} median ${r.ms[r.ms.length >> 1]}ms`);
}
process.exit([...tally.values()].some((r) => r.bad) ? 1 : 0);
