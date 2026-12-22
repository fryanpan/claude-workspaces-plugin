#!/usr/bin/env bun
/**
 * Measurement only, never merged. A mock of about 3.2 MB with 380 inline
 * pictures, opened at 430x932 through one shared link, in each arm of
 * `measured-arm.ts` and with its pictures as separate files.
 */
import type { ChildProcess } from 'node:child_process';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import {
  Cdp,
  launchChrome,
  pageSocketUrl,
  sleep,
  stopBrowser,
  withTimeout,
} from '../../../scripts/headless-chrome.ts';
import {
  STARTUP_TIMEOUT_MS,
  chromeLaunchArgs,
  resolveChromeBin,
} from '../../../scripts/ui-shot-lib.ts';
import { createServer } from '../../server/src/server.ts';
import { measureRate } from '../../workspaces-app/test/throttle-relay.ts';
import { buildWidget } from './frame-driver-kit.ts';
import { sharedLink } from './shared-link.ts';

const PICTURES = 380;
const SIDE = 45;
const LOADS = Number(process.env.MOCK_LOADS ?? 5);
const LINKS = (process.env.MOCK_LINKS ?? '9:150,20:50')
  .split(',')
  .map((l) => l.split(':').map(Number));
const ARMS = (process.env.MOCK_ARMS ?? 'today,early,last,files,lazy,script,script-early').split(
  ',',
);
const step = (s: string): void => {
  process.stderr.write(`[mock-open] ${s}\n`);
};

let seed = 11;
const byte = (): number => {
  seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
  return seed >>> 24;
};
function png(): Buffer {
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
  ]);
}
const pictures = Array.from({ length: PICTURES }, png);

/** In the mock: says when it first painted, and when its first screen had every picture. */
const FRAME_PROBE = `<script>(function(){
var say=function(k){parent.postMessage({probe:k,at:performance.timeOrigin+performance.now()},'*')};
new PerformanceObserver(function(l){l.getEntries().forEach(function(e){if(e.name==='first-contentful-paint')parent.postMessage({probe:'paint',at:performance.timeOrigin+e.startTime},'*')})}).observe({type:'paint',buffered:true});
var look=function(){var p=document.querySelectorAll('img.p'),n=Math.min(p.length,60),shown=0,past=false;
for(var i=0;i<n;i++){if(p[i].getBoundingClientRect().top>=innerHeight){past=true;break}
if(!p[i].complete||!p[i].naturalWidth)return requestAnimationFrame(look);shown++}
if(!past||!shown)return requestAnimationFrame(look);
requestAnimationFrame(function(){requestAnimationFrame(function(){say('screen');parent.postMessage({probe:'shown',at:shown},'*')})})};
requestAnimationFrame(look);
var up=function(){var w=document.querySelector('claude-'+'feedback-widget'),r=w&&w.shadowRoot;
if(!r||!r.querySelector('.fab-mic'))return requestAnimationFrame(up);say('controls');parent.postMessage({probe:'state',at:document.readyState},'*')};
requestAnimationFrame(up);
addEventListener('message',function(e){if((e.data||{}).tap!==1)return;var r=document.querySelector('claude-'+'feedback-widget').shadowRoot;
r.querySelector('.fab').click();requestAnimationFrame(function(){if(document.body.classList.contains('cfw-feedback-mode'))say('comment')})})
})()</script>`;

/** In the page that holds the mock. With \`tap\`, taps the comment button once the widget has run. */
const HOST_PROBE = `(() => {
  if (window.top !== window) return;
  const s = window.__m = { origin: performance.timeOrigin };
  const now = () => performance.timeOrigin + performance.now();
  addEventListener('message', (e) => {
    const d = e.data || {};
    if (d.probe && s[d.probe] === undefined) s[d.probe] = d.at;
    if (['frame-start','frame-ready','widget-start','widget-end'].includes(d.cw) && s[d.cw] === undefined) s[d.cw] = now();
    if (d.cw === 'widget-end' && window.name === 'tap') e.source.postMessage({ tap: 1 }, '*');
  });
})()`;

const HEAD = (title: string): string =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><meta name="viewport" content="width=device-width">` +
  '<style>body{margin:16px;font:16px/1.4 sans-serif}.g{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}' +
  `.c img{width:100%;height:110px;display:block}</style>${FRAME_PROBE}</head><body>` +
  '<h1>Riverbend tides</h1><p>Saltmarsh high water at six. Alice can compare every gauge.</p>';
const card = (i: number, img: string): string =>
  `<div class="c">${img}<p>Gauge ${i} at Saltmarsh, read at six by Bob.</p></div>`;

function mock(arm: string, n: number, picPort: number): string {
  const data = (i: number) => `data:image/png;base64,${pictures[i]?.toString('base64')}`;
  // One picture differs per copy, so no two copies are the same bytes.
  const head = HEAD(`Riverbend ${arm} ${n}`);
  if (arm.startsWith('script')) {
    const all = Array.from({ length: PICTURES }, (_, i) => data(i));
    return `${head}<div class="g"></div><script>const P=${JSON.stringify(all)};document.querySelector('.g').innerHTML=P.map((d,i)=>'<div class="c"><img class="p" src="'+d+'"><p>Gauge '+i+' at Saltmarsh, read at six by Bob.</p></div>').join('')</script></body></html>`;
  }
  const files = arm === 'files' || arm === 'lazy';
  const cards = Array.from({ length: PICTURES }, (_, i) =>
    card(
      i,
      files
        ? `<img class="p"${arm === 'lazy' ? ' loading="lazy"' : ''} src="http://127.0.0.1:${picPort}/${arm}${n}/${i}.png">`
        : `<img class="p" src="${data(i)}">`,
    ),
  );
  return `${head}<div class="g">${cards.join('')}</div></body></html>`;
}

const dir = mkdtempSync(join(tmpdir(), 'mock-open-'));
const dist = join(dir, 'widget');
await buildWidget(dist);
const app = join(dir, 'app');
const built = spawnSync(
  'bun',
  ['run', join(import.meta.dirname, '../../workspaces-app/scripts/build.ts'), '--outdir', app],
  { encoding: 'utf8', timeout: 120_000 },
);
if (built.status !== 0) throw new Error(built.stderr);
const handle = createServer({
  port: 0,
  dataDir: join(dir, 'data'),
  widgetDistDir: dist,
  markdownAppDistDir: app,
  requireSignInToWrite: false,
});
let picturesAsked = 0;
const pics = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(req) {
    if (req.url.endsWith('/control')) return new Response(new Uint8Array(1_000_000));
    const i = Number(/(\d+)\.png$/.exec(new URL(req.url).pathname)?.[1]);
    const p = pictures[i];
    if (!p) return new Response('', { status: 404 });
    picturesAsked += 1;
    return new Response(new Uint8Array(p), {
      headers: {
        'content-type': 'image/png',
        'cache-control': 'public, max-age=31536000, immutable',
      },
    });
  },
});
const direct = `http://127.0.0.1:${handle.port}`;
const post = async (path: string, body: unknown) => {
  const r = await fetch(direct + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return (await r.json()) as { docId: string; workspace: { id: string } };
};
const author = { id: 'agent-harborlight', name: 'Harborlight agent', kind: 'agent' };
const ws = (await post('/workspaces', { name: 'Harborlight', author })).workspace.id;
const attach = async (id: string, html: string): Promise<string> => {
  const file = join(dir, `${id}.html`);
  writeFileSync(file, html);
  const { docId } = await post(`/workspaces/${ws}/docs`, {
    docId: id,
    type: 'mockup',
    sourceUrl: file,
  });
  await post(`/workspaces/${ws}/docs:attach`, { docId });
  return docId;
};

let browser: { proc: ChildProcess; profile: string } | undefined;
setTimeout(() => {
  step('gave up');
  void (browser ? stopBrowser(browser.proc, browser.profile) : Promise.resolve()).finally(() =>
    process.exit(3),
  );
}, 1_300_000).unref();

type Stamps = Record<string, number>;
const KEYS = [
  'frame-start',
  'paint',
  'screen',
  'widget-end',
  'comment',
  'controls',
  'frame-ready',
] as const;
const med = (v: number[]): number =>
  [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] ?? Number.NaN;
const cell = (loads: Stamps[], k: string): string => {
  const v = loads.flatMap((l) =>
    l[k] === undefined ? [] : [(l[k] as number) - (l.origin as number)],
  );
  if (v.length === 0) return 'never';
  return `${Math.round(med(v))} (${Math.round(Math.min(...v))}-${Math.round(Math.max(...v))}) n${v.length}`;
};
const rows: string[] = [];
for (const [mbps = 9, rtt = 150] of LINKS) {
  const link = sharedLink(mbps, rtt);
  const board = await link.relay(handle.port);
  const pic = await link.relay(pics.port as number);
  const rate = await measureRate(`http://127.0.0.1:${pic}/control`).catch(() => null);
  step(`${mbps}/${rtt} control rate ${rate?.bitsPerSecond}`);
  for (const arm of ARMS) {
    const ids: string[] = [];
    for (let n = 0; n < LOADS + 2; n++) {
      ids.push(await attach(`m${mbps}x-${arm}-${n}`, mock(arm, mbps * 100 + n, pic)));
    }
    const warm = await attach(`m${mbps}x-${arm}-warmup`, `${HEAD('Riverbend')}</body></html>`);
    const first = await fetch(`${direct}/workspaces/${ws}/mockups/${ids[0]}?cw-frame=1`, {
      headers: { 'accept-encoding': 'identity' },
    });
    const bytes = new Uint8Array(await first.arrayBuffer());
    const b = await launchChrome(
      resolveChromeBin(undefined),
      (p) => chromeLaunchArgs({ width: 430, height: 932 }, p),
      STARTUP_TIMEOUT_MS,
      `mock-open-${process.pid}`,
      (s) => {
        browser = s;
      },
    );
    const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    const call = (m: string, p: Record<string, unknown> = {}) =>
      withTimeout(cdp.send(m, p), 15_000, m);
    await call('Page.enable');
    await call('Runtime.enable');
    await call('Page.addScriptToEvaluateOnNewDocument', { source: HOST_PROBE });
    let last = 0;
    const open = async (id: string, tap: boolean, picturesInIt = true): Promise<Stamps> => {
      await cdp.evaluate(`window.name = ${JSON.stringify(tap ? 'tap' : '')}`);
      await call('Page.navigate', {
        url: `http://127.0.0.1:${board}/workspaces/${ws}/mockups/${id}`,
      });
      let s: Stamps = {};
      const end = Date.now() + 12_000;
      while (Date.now() < end) {
        await sleep(100);
        s = ((await cdp.evaluate('window.__m ?? {}').catch(() => ({}))) ?? {}) as Stamps;
        if (s.origin === last || s['frame-ready'] === undefined) continue;
        if (
          (!picturesInIt || s.screen !== undefined) &&
          (!tap || s.comment !== undefined) &&
          s.controls !== undefined
        )
          break;
      }
      last = s.origin ?? 0;
      await sleep(1_000);
      return s;
    };
    const ready = await open(warm, false, false);
    if (ready.controls === undefined)
      throw new Error(`${arm}: no widget: ${JSON.stringify(ready)}`);
    picturesAsked = 0;
    const cold: Stamps[] = [];
    for (let n = 0; n < LOADS; n++) cold.push(await open(ids[n] as string, false));
    const askedCold = picturesAsked;
    picturesAsked = 0;
    const again: Stamps[] = [];
    for (let n = 0; n < 3; n++) again.push(await open(ids[n] as string, false));
    const askedAgain = picturesAsked;
    const taps = [
      await open(ids[LOADS] as string, true),
      await open(ids[LOADS + 1] as string, true),
    ];
    const reports = (await (await fetch(`${direct}/workspaces/${ws}/load-reports`)).json()) as {
      reports: Array<{ page?: string; msToContent?: number; msToFrameStart?: number }>;
    };
    step(`${arm}: last report ${JSON.stringify(reports.reports[0])}`);
    cdp.close();
    await stopBrowser(b.proc, b.profile);
    browser = undefined;
    const row = (what: string, loads: Stamps[], asked: number): string =>
      `| ${mbps} / ${rtt} | ${arm} | ${what} | ${KEYS.map((k) => cell(loads, k)).join(' | ')} | ${loads.map((l) => l.shown ?? '-').join(' ')} ${loads[0]?.state} | ${asked / loads.length} | ${bytes.length} | ${Bun.gzipSync(bytes).length} |`;
    rows.push(row('first', cold, askedCold), row('repeat', again, askedAgain), row('tap', taps, 0));
    for (const r of rows.slice(-3)) step(r);
  }
  await link.close();
}
console.log(
  `| Mbps / RTT | arm | open | ${KEYS.join(' | ')} | pictures on first screen | picture requests per open | frame bytes | gzip |\n|${'---|'.repeat(14)}\n${rows.join('\n')}`,
);
rmSync(dir, { recursive: true, force: true });
process.exit(0);
