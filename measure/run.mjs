/**
 * Measurement only, never merged. Opens mocks by tapping a link on the board
 * page, in a real browser over WebDriver, and prints where the time went.
 * node run.mjs <chrome|safari|ios> <mbps:rtt,...> <name=root,...>
 */
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const [browser, links, arms] = process.argv.slice(2);
const BOARD = 'harborlight.board.test';
const FRAME = 'harborlight.frames.test';
const OPAQUE = 'riverbend.opaque.test';
const SESSIONS = Number(process.env.SESSIONS ?? 3);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (s) => process.stderr.write(`[mock-start] ${s}\n`);
const DRIVER = 4455;
const CONTROL = 4466;

const wd = async (method, path, body) => {
  const r = await fetch(`http://127.0.0.1:${DRIVER}${path}`, {
    method,
    ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(180_000),
  });
  const j = await r.json();
  if (j.value?.error) throw new Error(`${path}: ${j.value.error} ${String(j.value.message).slice(0, 300)}`);
  return j.value;
};
const CAPS = {
  chrome: {
    browserName: 'chrome',
    acceptInsecureCerts: true,
    pageLoadStrategy: 'none',
    'goog:chromeOptions': {
      args: ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--window-size=430,932', ...(process.env.CHROME_ARGS ?? '').split(' ').filter(Boolean)],
    },
  },
  safari: { browserName: 'safari' },
  ios: {
    browserName: 'safari',
    platformName: 'iOS',
    'safari:useSimulator': true,
    ...(process.env.IOS_UDID ? { 'safari:deviceUDID': process.env.IOS_UDID } : { 'safari:deviceType': 'iPhone' }),
  },
};
const run = (script, args = []) => (s) => wd('POST', `/session/${s}/execute/sync`, { script, args });
const control = async (path) => (await fetch(`http://127.0.0.1:${CONTROL}${path}`)).json();
const until = async (what, read, ms = 30_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read().catch(() => null);
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(100);
  }
};

const INFO = `
  const nav = performance.getEntriesByType('navigation')[0];
  const pick = (e) => e && Object.fromEntries(['name','initiatorType','startTime','redirectStart','redirectEnd','fetchStart','domainLookupStart','domainLookupEnd','connectStart','secureConnectionStart','connectEnd','requestStart','responseStart','responseEnd','duration','transferSize','nextHopProtocol'].map((k) => [k, typeof e[k] === 'number' ? Math.round(e[k]) : e[k]]));
  return { origin: Math.round(performance.timeOrigin), tap: Number(localStorage.getItem('measure-tap')), keys: Object.keys(localStorage), held: Object.keys(localStorage).filter((k) => /cw-(frame-held|mock)/.test(k)).map((k) => k + '=' + localStorage.getItem(k)), nav: pick(nav), res: performance.getEntriesByType('resource').map(pick), href: location.href, frame: document.querySelector('iframe')?.src ?? null };`;
const LINK = `
  const a = document.createElement('a');
  a.href = arguments[0]; a.id = 'measure-link'; a.textContent = 'Open the mock';
  a.style.cssText = 'position:fixed;top:120px;left:20px;width:240px;height:80px;background:#fff;z-index:2147483647;display:block';
  a.addEventListener('click', () => localStorage.setItem('measure-tap', String(Date.now())), true);
  document.body.appendChild(a); return true;`;

const rows = [];
for (const link of links.split(',')) {
  const [mbps, rtt] = link.split(':');
  for (let round = 0; round < SESSIONS; round++) {
    for (const arm of arms.split(',')) {
      const [name, root] = arm.split('=');
      const server = spawn('bun', [new URL('serve.ts', import.meta.url).pathname, root, BOARD, FRAME, OPAQUE], { stdio: ['ignore', 'pipe', 'inherit'] });
      const made = await new Promise((resolve, reject) => {
        let out = '';
        server.stdout.on('data', (b) => {
          out += b;
          const l = out.split('\n').find((x) => x.startsWith('{"port"'));
          if (l) resolve(JSON.parse(l));
        });
        server.on('exit', (c) => reject(new Error(`server exit ${c}`)));
      });
      const edge = spawn('sudo', [process.execPath, new URL('edge.mjs', import.meta.url).pathname, String(made.port), mbps, rtt, process.env.CERTS, String(CONTROL), BOARD, FRAME, OPAQUE], { stdio: ['pipe', 'pipe', 'inherit'] });
      await new Promise((r) => edge.stdout.once('data', r));
      for (const host of [BOARD, OPAQUE]) {
        const how = host === BOARD ? 'frame-host' : 'same-host';
        let s = null;
        for (let t = 0; t < 4 && !s; t++) {
          try {
            s = (await wd('POST', '/session', { capabilities: { alwaysMatch: CAPS[browser] } })).sessionId;
          } catch (e) {
            say(`session: ${e.message}`);
            await sleep(3000);
          }
        }
        if (!s) throw new Error('no session');
        const open = async (doc, what, size, keep, forget) => {
          await wd('POST', `/session/${s}/url`, { url: `https://${host}/workspaces/${made.ws}` });
          await until('board', () => run('return document.readyState === "complete" && !!document.body')(s));
          await sleep(2500);
          if (!keep) await control(`/drop?host=${FRAME}`);
          await sleep(300);
          if (forget) await run("for (const k of Object.keys(localStorage)) if (k.startsWith('cw-frame-held')) localStorage.removeItem(k); return true;")(s);
          await run(LINK, [`/workspaces/${made.ws}/mockups/${doc}`])(s);
          await control('/clear');
          const el = Object.values(await wd('POST', `/session/${s}/element`, { using: 'css selector', value: '#measure-link' }))[0];
          // A finger is down for about 90 ms before its click.
          await run("const a = document.getElementById('measure-link'); for (const t of ['pointerover', 'pointerdown']) a.dispatchEvent(new PointerEvent(t, { bubbles: true })); return true;")(s);
          await sleep(90);
          await wd('POST', `/session/${s}/element/${el}/click`);
          const report = await until('report', async () => {
            const e = (await control('/log')).filter((x) => x.kind === 'report').map((x) => JSON.parse(x.body)).find((r) => r.page === 'mock');
            return e ?? null;
          });
          await sleep(1200);
          const info = await run(INFO)(s).catch((e) => ({ error: e.message }));
          const log = await control('/log');
          rows.push({ browser, link, arm: name, how, what, size, doc, report, info, log });
          say(`${link} ${name} ${how} ${what} ${size}: clock hid ${info.origin - info.tap}, ${JSON.stringify(report)}`);
        };
        try {
          await open(made.small[0], 'assets cold', 'small', false);
          await open(made.small[1], 'first, no cookie', 'small', false, true);
          await open(made.small[2], 'first', 'small', false);
          await open(made.small[2], 'repeat', 'small', true);
          await open(made.large[0], 'first, no cookie', 'large', false, true);
          await open(made.large[1], 'first', 'large', false);
          await open(made.large[1], 'repeat', 'large', true);
        } catch (e) {
          say(`FAILED ${name} ${how}: ${e.message}`);
        }
        await wd('DELETE', `/session/${s}`).catch(() => {});
        await sleep(1000);
      }
      edge.stdin.end();
      spawn('sudo', ['pkill', '-f', 'measure/edge.mjs']);
      server.removeAllListeners('exit');
      server.kill();
      await sleep(1000);
      writeFileSync(`measure-${browser}.json`, JSON.stringify(rows));
    }
  }
}

const med = (v) => {
  const s = v.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 'n/a';
};
const groups = new Map();
for (const r of rows) {
  const k = [r.link, r.how, r.size, r.what, r.arm].join(' | ');
  groups.set(k, [...(groups.get(k) ?? []), r]);
}
// Edge times are from the tap; a request shows half a round trip after it left.
const cols = {
  'clock starts': (r) => r.info.origin - r.info.tap,
  'host boot': (r) => r.info.origin - r.info.tap + r.report?.msToBoot,
  'frame TLS done': (r) => r.log.find((e) => e.kind === 'tls' && e.host === FRAME)?.at - r.info.tap,
  'host page request': (r) => r.log.find((e) => e.kind === 'req' && /mockups/.test(e.url) && !/cw-frame=1/.test(e.url))?.from - r.info.tap,
  'ticket request': (r) => r.log.find((e) => e.status === 303)?.from - r.info.tap,
  'frame HTML request': (r) => r.log.find((e) => e.kind === 'req' && /cw-frame=1/.test(e.url) && e.status !== 303)?.from - r.info.tap,
  'frame start': (r) => r.info.origin - r.info.tap + r.report?.msToFrameStart,
  'widget end': (r) => r.info.origin - r.info.tap + r.report?.msToWidgetEnd,
  content: (r) => r.info.origin - r.info.tap + r.report?.msToContent,
  'whole page parsed': (r) => r.info.origin - r.info.tap + (r.report?.msToFrameParsed ?? r.report?.msToContent),
  'hidden, as reported': (r) => r.report?.msBeforeClock,
  'reported content': (r) => r.report?.msToContent,
};
console.log(`### ${browser}, ms from the tap, medians\n\n| link | frame | mock | open | arm | n | ${Object.keys(cols).join(' | ')} |\n|${'---|'.repeat(6 + Object.keys(cols).length)}`);
for (const [k, g] of [...groups].sort()) {
  console.log(`| ${k} | ${g.length} | ${Object.values(cols).map((f) => med(g.map(f))).join(' | ')} |`);
}
const one = rows.find((r) => r.what === 'assets cold' && r.how === 'frame-host');
if (one) {
  console.log('\n<details><summary>One open, every request (from, to, ms from the tap; bytes)</summary>\n\n```');
  for (const e of one.log) console.log(e.at - one.info.tap, e.kind, e.host ?? '', e.status ?? '', e.dest ?? '', (e.url ?? '').slice(0, 90), e.from ? `${e.from - one.info.tap}-${e.end - one.info.tap}` : '', e.bytes ?? '');
  console.log('```\n</details>');
}
