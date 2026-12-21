#!/usr/bin/env node
/**
 * Render a served mock the way its reader will, and fail on the three defects a
 * local render cannot show: the comment widget the board injects is missing or
 * hidden, the mock scrolls sideways on a phone, or a stylesheet or script the
 * mock loads from its own origin answers 4xx (a hashed `/app/` file a deploy
 * renamed leaves the mock unstyled). A 5xx may be passing, and a failed request
 * to another origin is not the mock's, so neither is counted.
 *
 * Usage:
 *   node check-mock-render.mjs --url <the mock's URL on the board> [--out <dir>]
 *        [--sizes 1900x1200,1180x820,430x932] [--timeout <ms>] [--chrome <path>]
 *        [--launch-timeout <ms>]
 *
 * Exit 0: the widget showed at every size, every own stylesheet and script
 * loaded, and nothing scrolled sideways at the narrowest. Exit 1: a check
 * failed; each line says which and where. Exit 2: the check could not run (bad arguments, no Chrome, Chrome never came up).
 *
 * The page is loaded in a throwaway headless Chrome with its own profile, never
 * in a browser a person is using. The URL must open without a sign-in, so use
 * the board's local address (the served mock sits behind a sign-in on a public
 * host, and a sign-in page has no widget). A screenshot per size lands in
 * --out; the last line printed is the whole verdict as JSON.
 *
 * It ships with the plugin and depends on nothing but Node 22+ (or Bun) and a
 * Chrome or Chromium binary, so it runs from any repository.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WIDGET_TAG = 'claude-feedback-widget';
const DEFAULT_SIZES = '1900x1200,1180x820,430x932';
const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

const USAGE =
  'usage: node check-mock-render.mjs --url <mock url> [--out <dir>] [--sizes WxH,...] [--timeout <ms>] [--chrome <path>] [--launch-timeout <ms>]';

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = {
    url: '',
    out: '',
    sizes: DEFAULT_SIZES,
    timeout: 20000,
    chrome: '',
    launchTimeout: 30000,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--help' || flag === '-h') throw new UsageError(USAGE);
    const key = {
      '--url': 'url',
      '--out': 'out',
      '--sizes': 'sizes',
      '--timeout': 'timeout',
      '--chrome': 'chrome',
      '--launch-timeout': 'launchTimeout',
    }[flag];
    if (!key || value === undefined)
      throw new UsageError(`unknown or incomplete argument ${flag}\n${USAGE}`);
    opts[key] = typeof opts[key] === 'number' ? Number(value) : value;
    i++;
  }
  if (!/^https?:\/\//.test(opts.url))
    throw new UsageError(`--url must be an http(s) address\n${USAGE}`);
  if (!Number.isFinite(opts.timeout) || opts.timeout <= 0)
    throw new UsageError('--timeout must be a positive number of ms');
  if (!Number.isFinite(opts.launchTimeout) || opts.launchTimeout <= 0)
    throw new UsageError('--launch-timeout must be a positive number of ms');
  opts.sizes = opts.sizes.split(',').map((s) => {
    const m = /^(\d+)x(\d+)$/.exec(s.trim());
    if (!m) throw new UsageError(`bad size "${s}", expected WxH`);
    return { width: Number(m[1]), height: Number(m[2]) };
  });
  return opts;
}

function findChrome(explicit) {
  const found = [explicit, process.env.CHROME_BIN, ...CHROME_CANDIDATES].find(
    (p) => p && existsSync(p),
  );
  if (!found) throw new UsageError('no Chrome found: pass --chrome <path> or set CHROME_BIN');
  return found;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Minimal CDP client on the browser socket; `session` addresses an attached target. */
class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = [];
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (typeof m.id === 'number') {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) p?.reject(new Error(m.error.message));
        else p?.resolve(m.result);
      } else {
        for (const fn of this.listeners) fn(m.method, m.params, m.sessionId);
      }
    };
  }
  static open(url) {
    const ws = new WebSocket(url);
    return new Promise((resolve, reject) => {
      ws.onopen = () => resolve(new Cdp(ws));
      ws.onerror = () => reject(new Error(`could not open ${url}`));
    });
  }
  send(method, params, sessionId) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  on(fn) {
    this.listeners.push(fn);
  }
}

/**
 * Chrome sometimes starts and never announces its DevTools port. That one is
 * killed and started again, once. One that exited is not: a second start would
 * fail the same way.
 */
async function launch(bin, waitMs) {
  const first = await launchOnce(bin, waitMs);
  if (first.cdp) return first;
  if (first.silent) {
    process.stderr.write(`Chrome announced no DevTools port in ${waitMs}ms; relaunching it once\n`);
    const second = await launchOnce(bin, waitMs);
    if (second.cdp) return second;
    throw new UsageError(`Chrome never came up (${bin}): ${second.why}, on its second launch`);
  }
  throw new UsageError(`Chrome never came up (${bin}): ${first.why}`);
}

/** One launch: the open client and its `stop`, or why there is none. */
async function launchOnce(bin, waitMs) {
  const profile = mkdtempSync(join(tmpdir(), 'cw-mock-check-'));
  const extra = (process.env.CW_CHROME_ARGS ?? '').split(/\s+/).filter(Boolean);
  const proc = spawn(
    bin,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      ...extra,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  // Chrome keeps writing its profile until it has actually exited, so wait
  // for the exit before removing it, and never let cleanup fail the verdict.
  const exited = new Promise((r) => proc.once('exit', r));
  const running = () => proc.exitCode === null && proc.signalCode === null;
  const stop = async () => {
    if (running()) proc.kill('SIGKILL');
    await Promise.race([exited, sleep(5000)]);
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // A leftover temp profile is the OS temp reaper's to collect.
    }
  };
  const portFile = join(profile, 'DevToolsActivePort');
  const deadline = Date.now() + waitMs;
  while (true) {
    // Read before looking at the file, so a port written during the last sleep
    // is still seen.
    const last = Date.now() >= deadline || !running();
    if (existsSync(portFile)) {
      const [port, path] = readFileSync(portFile, 'utf8').split('\n');
      if (port && path) {
        try {
          return { cdp: await Cdp.open(`ws://127.0.0.1:${port}${path}`), stop };
        } catch (e) {
          await stop();
          throw e;
        }
      }
    }
    if (last) break;
    await sleep(100);
  }
  const silent = running();
  const why = silent
    ? `no DevTools port in ${waitMs}ms`
    : `it exited (${proc.exitCode ?? proc.signalCode})`;
  await stop();
  return { silent, why };
}

/** Runs in every document on the page: the host and the mock's own frame. */
const PROBE = `(() => {
  const w = document.querySelector(${JSON.stringify(WIDGET_TAG)});
  let widget = false;
  const root = w && w.shadowRoot;
  if (root) for (const el of root.querySelectorAll('*')) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight
        && getComputedStyle(el).visibility !== 'hidden') { widget = true; break; }
  }
  const se = document.scrollingElement || document.documentElement;
  // The board's host page: its mock frame points at ?cw-frame=1, loaded or not.
  const host = [...document.querySelectorAll('iframe[data-cw-mock-frame]')].some((f) =>
    /[?&]cw-frame=1(&|#|$)/.test(f.getAttribute('data-src') || f.getAttribute('src') || ''));
  return JSON.stringify({ url: location.href, widget, host, scrollWidth: se.scrollWidth, clientWidth: se.clientWidth });
})()`;

async function evaluate(cdp, sessionId, contextId) {
  const r = await cdp.send(
    'Runtime.evaluate',
    { expression: PROBE, returnByValue: true, ...(contextId ? { contextId } : {}) },
    sessionId,
  );
  return JSON.parse(r.result.value);
}

function framesOf(tree) {
  return [tree.frame, ...(tree.childFrames ?? []).flatMap(framesOf)];
}

/** Every document the page holds, in-process frames and out-of-process ones. */
async function probeAll(cdp, pageSession, childSessions) {
  const docs = [];
  const { frameTree } = await cdp.send('Page.getFrameTree', {}, pageSession);
  for (const frame of framesOf(frameTree)) {
    try {
      const { executionContextId } = await cdp.send(
        'Page.createIsolatedWorld',
        { frameId: frame.id, worldName: 'cw-mock-check' },
        pageSession,
      );
      const doc = await evaluate(cdp, pageSession, executionContextId);
      docs.push({ ...doc, top: frame.id === frameTree.frame.id });
    } catch {
      // An out-of-process frame: read through its own session below.
    }
  }
  for (const s of childSessions) {
    try {
      docs.push(await evaluate(cdp, s));
    } catch {
      // A frame that navigated away between attach and read.
    }
  }
  return docs.filter((d) => d.url !== 'about:blank');
}

const LINKED = new Set(['Stylesheet', 'Script']);
/** The board's address for the mock itself, inside its host page. */
const MOCK_FRAME = /[?&]cw-frame=1(&|#|$)/;

/**
 * The mock's own stylesheet and script responses with a 4xx status, as sorted
 * failure lines. Own means the origin of the URL checked, or of the mock's
 * frame (`?cw-frame=1`, which may sit on a frame-only hostname).
 */
function deadLinks(responses, docs, mockUrl) {
  const frames = docs.filter((d) => MOCK_FRAME.test(d.url)).map((d) => d.url);
  const own = new Set([mockUrl, ...frames].map(originOf));
  const lines = new Set();
  for (const r of responses) {
    if (r.fromMock && r.status >= 400 && r.status < 500 && own.has(originOf(r.url))) {
      lines.add(`dead link: ${r.status} ${r.url}`);
    }
  }
  return [...lines].sort();
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

async function checkSize(cdp, opts, size, narrowest) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const children = new Set();
  const responses = [];
  cdp.on((method, params, from) => {
    if (method === 'Target.attachedToTarget' && from === sessionId) {
      children.add(params.sessionId);
      // An out-of-process frame starts paused, so its own requests are seen.
      cdp
        .send('Network.enable', {}, params.sessionId)
        .catch(() => {})
        .finally(() =>
          cdp.send('Runtime.runIfWaitingForDebugger', {}, params.sessionId).catch(() => {}),
        );
    }
    if (method === 'Network.responseReceived' && (from === sessionId || children.has(from))) {
      if (LINKED.has(params.type)) {
        const { url, status } = params.response;
        responses.push({ url, status, frameId: params.frameId });
      }
    }
  });
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Network.enable', {}, sessionId);
  await cdp.send(
    'Emulation.setDeviceMetricsOverride',
    { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: size.width <= 500 },
    sessionId,
  );
  await cdp.send(
    'Target.setAutoAttach',
    { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
    sessionId,
  );
  await cdp.send('Page.navigate', { url: opts.url }, sessionId);
  let docs = [];
  const deadline = Date.now() + opts.timeout;
  while (Date.now() < deadline) {
    docs = await probeAll(cdp, sessionId, children).catch(() => []);
    if (docs.some((d) => d.widget)) break;
    await sleep(250);
  }
  // Let late layout settle before measuring width and taking the picture.
  await sleep(500);
  docs = await probeAll(cdp, sessionId, children).catch(() => docs);
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
  const file = join(opts.out, `mock-${size.width}x${size.height}.png`);
  writeFileSync(file, Buffer.from(shot.data, 'base64'));
  await cdp.send('Target.closeTarget', { targetId });
  const sideways = docs.filter((d) => d.scrollWidth > d.clientWidth + 1);
  const failures = [];
  if (!docs.some((d) => d.widget)) failures.push('widget missing or hidden');
  // On the board's host page the mock is its child frame at `?cw-frame=1`, so
  // the host page's own requests are left out. The host is known by that
  // frame's document, or by its own markup when the frame never loaded.
  // Opened alone, the page is the mock, even one whose markup holds an iframe
  // copied from the board's.
  const hosted = docs.some((d) => (d.top && d.host) || (!d.top && MOCK_FRAME.test(d.url)));
  const linked = responses.map((r) => ({
    url: r.url,
    status: r.status,
    fromMock: !hosted || r.frameId !== targetId,
  }));
  failures.push(...deadLinks(linked, docs, opts.url));
  if (narrowest && sideways.length > 0) {
    failures.push(
      `scrolls sideways: ${sideways.map((d) => `${d.scrollWidth}px content in ${d.clientWidth}px`).join(', ')}`,
    );
  }
  return {
    size: `${size.width}x${size.height}`,
    pass: failures.length === 0,
    failures,
    screenshot: file,
    documents: docs,
    linked,
  };
}

async function main() {
  let opts;
  let browser;
  try {
    opts = parseArgs(process.argv.slice(2));
    if (typeof WebSocket !== 'function') {
      throw new UsageError('this runtime has no WebSocket: use Node 22 or newer, or Bun');
    }
    opts.out = opts.out || mkdtempSync(join(tmpdir(), 'cw-mock-shots-'));
    mkdirSync(opts.out, { recursive: true });
    browser = await launch(findChrome(opts.chrome), opts.launchTimeout);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 2;
  }
  const onSignal = () => {
    browser.stop().then(() => process.exit(2));
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    const narrow = Math.min(...opts.sizes.map((s) => s.width));
    const results = [];
    for (const size of opts.sizes) {
      const r = await checkSize(browser.cdp, opts, size, size.width === narrow);
      results.push(r);
      process.stdout.write(
        `${r.pass ? 'PASS' : 'FAIL'} ${r.size} ${r.failures.join('; ')} ${r.screenshot}\n`,
      );
    }
    const pass = results.every((r) => r.pass);
    process.stdout.write(`${JSON.stringify({ url: opts.url, pass, results })}\n`);
    return pass ? 0 : 1;
  } catch (e) {
    process.stderr.write(`check could not run: ${e.message}\n`);
    return 2;
  } finally {
    await browser.stop();
  }
}

process.exit(await main());
