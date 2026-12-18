import { spawnSync } from 'node:child_process';
import { expect, it } from 'bun:test';
console.log('B module load main=', Bun.main);
it('a', async () => {
  const s = Bun.serve({ port: 0, fetch: () => { const r = spawnSync('git', ['--version']); return new Response(String(r.error)); } });
  const t = await (await fetch(`http://127.0.0.1:${s.port}/`)).text();
  console.log('B got', t);
  s.stop(true);
  expect(1).toBe(1);
});
