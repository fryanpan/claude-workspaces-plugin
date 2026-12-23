// TEMPORARY measuring file: never merged. The real server over DATA_DIR, with
// a control port that reports the heap and writes snapshots.
import { heapStats } from 'bun:jsc';
import { writeFileSync } from 'node:fs';
import { heldSizes } from '../src/held-sizes.ts';
import { createServer } from '../src/server.ts';
import { signIn } from './auth-widget-token-harness.ts';

const h = createServer({
  port: Number(process.env.PORT),
  dataDir: process.env.DATA_DIR as string,
  emailCodeSignIn: true,
  ownerEmail: 'alice@example.com',
  collabCoreDefault: true,
});
let before: ReturnType<typeof heldSizes.read> | null = null;
Bun.serve({
  port: Number(process.env.CONTROL),
  hostname: '127.0.0.1',
  idleTimeout: 255,
  async fetch(req) {
    const p = new URL(req.url).pathname;
    if (p === '/cookie')
      return new Response(await signIn(`http://127.0.0.1:${h.port}`, 'alice@example.com'));
    if (p === '/stop') {
      await h.stop();
      setImmediate(() => process.exit(0));
      return new Response('ok');
    }
    if (p === '/snapshot') {
      const f = new URL(req.url).searchParams.get('f') as string;
      writeFileSync(f, Bun.generateHeapSnapshot('v8') as unknown as string);
      return new Response('ok');
    }
    Bun.gc(true);
    Bun.gc(true);
    const s = heapStats();
    const m = process.memoryUsage();
    const t = s.objectTypeCounts;
    const MB = (n: number) => Math.round(n / 1048576);
    const c0 = Bun.nanoseconds();
    const now = heldSizes.read();
    const sizesMs = (Bun.nanoseconds() - c0) / 1e6;
    const grew = [...now]
      .map(([l, v]) => {
        const b = before?.get(l);
        return { l, dn: v.n - (b?.n ?? 0), db: (v.bytes ?? 0) - (b?.bytes ?? 0) };
      })
      .filter((r) => r.dn > 0 || r.db > 0);
    before = now;
    const top = (k: 'dn' | 'db') =>
      grew
        .filter((r) => r[k] > 0)
        .sort((a, b) => b[k] - a[k])
        .slice(0, 12)
        .map((r) => `${r.l}:+${k === 'db' ? `${MB(r[k])}MB` : r[k]}`)
        .join(' ');
    const st = h.docStore.stats();
    return new Response(
      `sizesRead=${sizesMs.toFixed(2)}ms/${now.size} heap=${MB(s.heapSize)} ab=${MB(m.arrayBuffers)} rss=${MB(m.rss)} str=${t.string} obj=${t.Object} arr=${t.Array} u8=${t.Uint8Array} resident=${st.residentDocs} uncollected=${JSON.stringify(st.uncollected)} cold=${JSON.stringify(st.coldThreads)}\n    n: ${top('dn')}\n    b: ${top('db')}`,
    );
  },
});
console.log('ready');
