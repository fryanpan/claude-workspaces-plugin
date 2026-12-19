// Temporary: does spawnSync hand back a whole ps listing every time?
import { spawn, spawnSync } from 'node:child_process';
const mark = spawn('sleep', ['987654'], { stdio: 'ignore' });
let bad = 0,
  noSelf = 0,
  status = 0,
  min = 1e9,
  max = 0;
const N = 1500;
for (let i = 0; i < N; i++) {
  const ps = spawnSync('ps', ['-Aww', '-o', 'pid=,stat=,command='], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (ps.status !== 0) status++;
  min = Math.min(min, ps.stdout.length);
  max = Math.max(max, ps.stdout.length);
  if (!ps.stdout.includes('sleep 987654')) {
    bad++;
    if (bad < 4)
      console.log(
        'MISSING',
        ps.status,
        ps.stdout.length,
        JSON.stringify(ps.stdout.slice(-200)),
        ps.stderr,
      );
  }
  if (!ps.stdout.includes('ps -Aww')) noSelf++;
}
console.log(
  `RESULT pscheck ${process.versions.bun ? 'bun' : 'node'}: ${bad} of ${N} listings missed a live process, ${noSelf} missed ps itself, ${status} nonzero, length ${min}..${max}`,
);
mark.kill('SIGKILL');
