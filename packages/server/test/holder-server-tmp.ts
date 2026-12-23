// TEMPORARY measuring file: never merged. The real server over DATA_DIR, with
// a control port that reports the heap and writes snapshots.
import { heapStats } from 'bun:jsc';
import { writeFileSync } from 'node:fs';
import { heldSizes } from '../src/held-sizes.ts';
import type { createServer as CreateServer } from '../src/server.ts';
import { signIn } from './auth-widget-token-harness.ts';

import { mark } from '../../core/src/mark-tmp.ts';
import { DocEditOps } from '../src/doc-edit-ops.ts';
import { HistoryLog } from '../src/doc-history/log.ts';
import { DocHistory } from '../src/doc-history/recorder.ts';
import { DocStore } from '../src/doc-store.ts';
import { FileBindings } from '../src/file-binding.ts';

for (const [C, skip] of [
  [FileBindings, /^(sweep|poll|binding|ensure|noteSeen|has|is|p$)/],
  [DocStore, /^(evict|decorate)/],
  [DocEditOps, /^$/],
  [DocHistory, /^(guard|inScope)/],
  [HistoryLog, /^$/],
] as Array<[any, RegExp]>)
  for (const k of Object.getOwnPropertyNames(C.prototype)) {
    const d = Object.getOwnPropertyDescriptor(C.prototype, k)!;
    if (k === 'constructor' || typeof d.value !== 'function' || skip.test(k)) continue;
    const f = d.value;
    C.prototype[k] = function (...a: unknown[]) {
      return mark(`${C.name}.${k}`, () => f.apply(this, a));
    };
  }

const PORT = Number(process.env.PORT);
let h: ReturnType<typeof CreateServer> | null = null;
if (process.env.BIN === '1') {
  // The real entry point, with prod's Sentry, Claude callers and deployer.
  process.argv.push('--port', String(PORT), '--data-dir', process.env.DATA_DIR as string);
  process.argv.push('--host', '127.0.0.1', '--deploy');
  const sink = Bun.serve({ port: 0, fetch: () => Response.json({}) });
  process.env.CW_SENTRY_SERVER_DSN = `http://abc@127.0.0.1:${sink.port}/1`;
  process.env.CLAUDE_WORKSPACES_EVAL_API_KEY = 'stub';
  process.env.CW_EMAIL_CODE_SIGNIN = '1';
  process.env.CW_OWNER_EMAIL = 'alice@example.com';
  process.env.CW_COLLAB_CORE_DEFAULT = '1';
  await import('../src/bin.ts');
} else {
  const { createServer } = await import('../src/server.ts');
  h = createServer({
    port: PORT,
    dataDir: process.env.DATA_DIR as string,
    emailCodeSignIn: true,
    ownerEmail: 'alice@example.com',
    collabCoreDefault: true,
  });
}
let before: ReturnType<typeof heldSizes.read> | null = null;
Bun.serve({
  port: Number(process.env.CONTROL),
  hostname: '127.0.0.1',
  idleTimeout: 255,
  async fetch(req) {
    const p = new URL(req.url).pathname;
    if (p === '/cookie')
      return new Response(await signIn(`http://127.0.0.1:${PORT}`, 'alice@example.com'));
    if (p === '/stop') {
      if (h) await h.stop();
      setImmediate(() => (h ? process.exit(0) : process.kill(process.pid, 'SIGTERM')));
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
    const st = h?.docStore.stats();
    return new Response(
      `sizesRead=${sizesMs.toFixed(2)}ms/${now.size} heap=${MB(s.heapSize)} ab=${MB(m.arrayBuffers)} rss=${MB(m.rss)} str=${t.string} obj=${t.Object} arr=${t.Array} u8=${t.Uint8Array} fn=${t.Function} prom=${t.Promise} st=${t.Structure} resident=${st?.residentDocs} uncollected=${JSON.stringify(st?.uncollected)} cold=${JSON.stringify(st?.coldThreads)}\n    n: ${top('dn')}\n    b: ${top('db')}`,
    );
  },
});
console.log('ready');

// Live heap of the size a long-running server holds: small objects, kept.
const ballast: object[] = [];
for (let i = 0; i < Number(process.env.BALLAST_MB ?? 0) * 9000; i++)
  ballast.push({ id: i, name: `Harborlight ${i}`, tags: [i, i + 1], next: null });
(globalThis as unknown as { __ballast: object[] }).__ballast = ballast;
