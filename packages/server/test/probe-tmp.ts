// TEMPORARY measuring file: never merged.
import { heapStats } from 'bun:jsc';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Thread, createThread, listThreadsWithLinks } from '@claude-workspaces/core';
import * as Y from 'yjs';
import { anchorBufferBytes } from '../src/cold-threads-cache.ts';

const y = new Y.Doc();
const text = y.getText('content');
text.insert(0, 'tide '.repeat(10_000));
for (let t = 0; t < 4; t++) {
  const rel = (i: number) =>
    Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, i));
  createThread(y, {
    threadId: `t-${t}`,
    anchor: {
      kind: 'text-range',
      startRel: rel(t * 9),
      endRel: rel(t * 9 + 4),
      snippet: { text: 'tide' },
    } as never,
    createdBy: { id: 'a', name: 'Alice', kind: 'human' } as never,
    firstComment: { id: `c-${t}`, text: 'noon' },
  });
}
const f = join(mkdtempSync(join(tmpdir(), 'probe-')), 'x.ydoc');
writeFileSync(f, Y.encodeStateAsUpdate(y));
const mb = (n: number) => (n / 1e6).toFixed(1);
const show = (l: string) => {
  Bun.gc(true);
  Bun.gc(true);
  const m = process.memoryUsage();
  const t = heapStats().objectTypeCounts;
  console.log(
    l,
    `ab=${mb(m.arrayBuffers)} ext=${mb(m.external)} rss=${mb(m.rss)} u8=${t.Uint8Array} ArrayBuffer=${t.ArrayBuffer} Buffer=${t.Buffer}`,
  );
};
const decode = (): Thread[] => {
  const d = new Y.Doc();
  Y.applyUpdate(d, new Uint8Array(readFileSync(f)));
  const list = listThreadsWithLinks(d);
  d.destroy();
  return list;
};
const one = decode();
const a = one[0]?.anchor as unknown as { startRel: Uint8Array };
console.log(
  'file',
  readFileSync(f).byteLength,
  'anchor',
  Object.prototype.toString.call(a.startRel),
  a.startRel?.constructor?.name,
  a.startRel?.byteLength,
  'buffer',
  a.startRel?.buffer?.byteLength,
  'counted',
  anchorBufferBytes(one),
);
show('before');
const kept: Thread[][] = [];
for (let i = 0; i < 1000; i++) kept.push(decode());
show('1000 cold thread lists kept');
console.log(
  kept.length,
  Object.entries(heapStats().objectTypeCounts)
    .sort((p, q) => q[1] - p[1])
    .slice(0, 12)
    .join(' '),
);
