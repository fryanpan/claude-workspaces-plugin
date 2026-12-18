/** TEMPORARY: what one Chrome launch costs against one new context in a running Chrome. */
import { readFileSync } from 'node:fs';
import { Cdp, launchChrome, pageSocketUrl, stopBrowser } from './headless-chrome.ts';
import { STARTUP_TIMEOUT_MS, chromeLaunchArgs, resolveChromeBin } from './ui-shot-lib.ts';

const busy = (): number => {
  const f =
    readFileSync('/proc/stat', 'utf8').split('\n')[0]?.trim().split(/\s+/).slice(1).map(Number) ??
    [];
  return ((f[0] ?? 0) + (f[1] ?? 0) + (f[2] ?? 0) + (f[5] ?? 0) + (f[6] ?? 0)) * 10;
};
const run = async (what: string, n: number, f: () => Promise<void>): Promise<void> => {
  const c = busy();
  const t = Date.now();
  for (let i = 0; i < n; i++) await f();
  console.log(
    `BENCH ${what}: wall ${Math.round((Date.now() - t) / n)}ms cpu ${Math.round((busy() - c) / n)}ms each`,
  );
};
let more: string[] = [];
const launch = async () => {
  const b = await launchChrome(
    resolveChromeBin(undefined),
    (p) => [...more, ...chromeLaunchArgs({ width: 1180, height: 820 }, p)],
    STARTUP_TIMEOUT_MS,
    'bench',
  );
  return { b, cdp: await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS)) };
};
await run('launch + first evaluate + stop', 10, async () => {
  const { b, cdp } = await launch();
  await cdp.evaluate('1');
  cdp.close();
  await stopBrowser(b.proc, b.profile);
});
const QUIET = [
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-default-apps',
  '--disable-sync',
  '--metrics-recording-only',
  '--disable-breakpad',
  '--disable-client-side-phishing-detection',
  '--no-service-autorun',
  '--disable-domain-reliability',
  '--disable-search-engine-choice-screen',
  '--password-store=basic',
  '--use-mock-keychain',
  '--disable-component-extensions-with-background-pages',
];
const PAGE =
  `data:text/html,<body style="background:linear-gradient(red,blue)">` +
  '<p style="box-shadow:0 0 9px">Harborlight</p>'.repeat(300);
const draw = async () => {
  const { b, cdp } = await launch();
  await cdp.send('Page.enable');
  const l = cdp.once('Page.loadEventFired');
  await cdp.send('Page.navigate', { url: PAGE });
  await l;
  await cdp.evaluate(
    `new Promise((r) => { let n = 0; const f = () => { document.body.style.paddingTop = n + 'px'; if (++n > 60) r(1); else requestAnimationFrame(f); }; f(); })`,
  );
  cdp.close();
  await stopBrowser(b.proc, b.profile);
};
for (const [name, flags] of [
  ['as now', []],
  ['quiet', QUIET],
  ['quiet + no gpu', [...QUIET, '--disable-gpu']],
  ['quiet + no gpu + in-process', [...QUIET, '--disable-gpu', '--disable-software-rasterizer']],
  ['as now again', []],
] as Array<[string, string[]]>) {
  more = flags;
  await run(`${name}: launch`, 12, async () => {
    const { b, cdp } = await launch();
    await cdp.evaluate('1');
    cdp.close();
    await stopBrowser(b.proc, b.profile);
  });
  await run(`${name}: launch and 60 frames`, 8, draw);
}
more = [];
const { b } = await launch();
const v = (await (await fetch(`http://127.0.0.1:${b.port}/json/version`)).json()) as {
  webSocketDebuggerUrl: string;
};
const root = await Cdp.connect(v.webSocketDebuggerUrl);
await run('new context + page + first evaluate + dispose', 10, async () => {
  const { browserContextId } = await root.send('Target.createBrowserContext');
  const { targetId } = await root.send('Target.createTarget', {
    url: 'about:blank',
    browserContextId,
  });
  const cdp = await Cdp.connect(`ws://127.0.0.1:${b.port}/devtools/page/${targetId}`);
  await cdp.evaluate('1');
  cdp.close();
  await root.send('Target.disposeBrowserContext', { browserContextId });
});
await stopBrowser(b.proc, b.profile);
process.exit(0);
