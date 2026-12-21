import { heapSize } from 'bun:jsc';
// Temporary: where a stalled SSE reader's bytes wait, in the JS stream's
// queue or outside it.
import { connect } from 'node:net';

const MB = 1024 * 1024;
let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
let cancelled = false;
const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  idleTimeout: 0,
  fetch: () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
          c.enqueue(new TextEncoder().encode(':ok\n\n'));
        },
        cancel() {
          cancelled = true;
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    ),
});
const report = (label: string) => {
  const m = process.memoryUsage();
  console.log(
    `STALLED ${process.platform} ${label} desiredSize=${controller?.desiredSize} heap=${Math.round(heapSize() / MB)}MB ` +
      `arrayBuffers=${Math.round(m.arrayBuffers / MB)}MB external=${Math.round(m.external / MB)}MB rss=${Math.round(m.rss / MB)}MB cancelled=${cancelled}`,
  );
};
const client = connect(server.port!, '127.0.0.1');
client.on('error', () => {});
client.write('GET / HTTP/1.1\r\nhost: x\r\n\r\n');
await Bun.sleep(500);
client.pause();
report('before');
for (let i = 0; i < 100; i++) {
  controller!.enqueue(new Uint8Array(MB).fill(97));
  await Bun.sleep(5);
}
await Bun.sleep(1000);
report('100MB-written');
Bun.gc(true);
await Bun.sleep(200);
report('after-gc');
client.destroy();
await Bun.sleep(1000);
Bun.gc(true);
report('reader-gone');
process.exit(0);
