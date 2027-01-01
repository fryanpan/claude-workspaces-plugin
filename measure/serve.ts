/** Measurement only, never merged. The board server of the checkout at argv[2], with mocks to open. */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

const [root = '.', BOARD = '', FRAME = '', OPAQUE = ''] = process.argv.slice(2);
const { createServer } = await import(join(root, 'packages/server/src/server.ts'));
const { registerOwnerIdentity } = await import(join(root, 'packages/server/src/actor-identity.ts'));
const dir = mkdtempSync(join(tmpdir(), 'mock-start-'));
const handle = createServer({
  port: 0,
  dataDir: join(dir, 'data'),
  widgetDistDir: join(root, 'packages/widget/dist'),
  markdownAppDistDir: join(root, 'packages/workspaces-app/dist'),
  requireSignInToWrite: false,
  accessOnlyBrowserHosts: false,
  trustedHosts: [BOARD, OPAQUE],
  frameOrigin: `https://${FRAME}`,
  frameBoardHosts: [BOARD],
});
const reader = handle.identities.upsertByEmail('reader@harborlight.example', { displayName: 'Sample Reader' });
registerOwnerIdentity(reader.id);
const api = `http://127.0.0.1:${handle.port}`;
const post = async (path: string, body: unknown) => {
  const r = await fetch(api + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return (await r.json()) as { docId: string; workspace: { id: string } };
};

let seed = 11;
const byte = (): number => {
  seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
  return seed >>> 24;
};
const SIDE = 45;
function png(): string {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body) >>> 0, body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(SIDE, 0);
  head.writeUInt32BE(SIDE, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const raw = Buffer.alloc(SIDE * (SIDE * 3 + 1));
  for (let i = 0; i < raw.length; i++) raw[i] = i % (SIDE * 3 + 1) === 0 ? 0 : byte();
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}
const pics = Array.from({ length: 380 }, png);
const words = (n: number): string => {
  let s = '';
  for (let i = 0; i < n; i++) s += `${(byte() * 7919 + byte()).toString(36)} `;
  return s;
};
const page = (title: string, body: string): string =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:16px;font:16px/1.4 sans-serif}.g{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}.c img{width:100%;height:110px;display:block}</style></head><body><h1>Riverbend tides</h1><p>Saltmarsh high water at six. Alice can compare every gauge.</p>${body}<script>document.body.dataset.ran='1'</script></body></html>`;
const ws = (await post('/workspaces', { name: 'Harborlight', author: { id: 'agent-harborlight', name: 'Harborlight agent', kind: 'agent' } })).workspace.id;
const attach = async (id: string, html: string): Promise<string> => {
  const file = join(dir, `${id}.html`);
  writeFileSync(file, html);
  const { docId } = await post(`/workspaces/${ws}/docs`, { docId: id, type: 'mockup', sourceUrl: file });
  await post(`/workspaces/${ws}/docs:attach`, { docId });
  return docId;
};
const small: string[] = [];
const large: string[] = [];
for (let i = 0; i < 8; i++) {
  small.push(await attach(`small-${i}`, page(`Riverbend small ${i}`, `<p>${words(8000)}</p>`)));
  large.push(
    await attach(
      `large-${i}`,
      page(
        `Riverbend large ${i}`,
        `<div class="g">${pics.map((p, n) => `<div class="c"><img class="p" alt="Gauge" src="data:image/png;base64,${p}"><p>Gauge ${n} at Saltmarsh, read at six by Bob ${i}.</p></div>`).join('')}</div>`,
      ),
    ),
  );
}
console.log(JSON.stringify({ port: handle.port, ws, small, large }));
