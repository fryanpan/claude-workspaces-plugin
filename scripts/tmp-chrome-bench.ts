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
const launch = async () => {
  const b = await launchChrome(
    resolveChromeBin(undefined),
    (p) => chromeLaunchArgs({ width: 1180, height: 820 }, p),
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
