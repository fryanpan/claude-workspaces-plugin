#!/usr/bin/env bun
/**
 * How long a reader on a phone's link waits for a doc's words, in headless
 * Chromium at 430 wide, CPU slowed four times, through `throttle-relay.ts`
 * (9 Mbps down, 150 ms round trip). The app itself is on the device already,
 * as it is for a reader who has opened any other doc.
 *
 * Each of ten docs is opened once, half of them with the early read and half
 * without it, turn about, then each is opened again from this device's copy.
 * "Without" hides from the bundle what the page's head asked for and answers
 * the bytes' read with nothing, so the page waits for its socket as it did
 * before there was an early read.
 *
 * The relay opens a connection for free and there is no TLS, so a socket's
 * own connection costs less here than on a real phone.
 *
 * Spawned by `doc-first-open-timing.test.ts`, which prints the numbers.
 */
import { sleep } from '../../../scripts/headless-chrome.ts';
import type { DocFirstOpenTiming } from './doc-first-open-reading.ts';
import { keptWhole, seedDoc, startRig, until } from './kept-shell-browser-kit.ts';
import { PHONE_5G, startRelay } from './throttle-relay.ts';

const DOCS = 10;
const NEEDLE = 'Riverbend ferry leaves on the hour.';
const TEXT = [
  '# Harborlight tide table',
  NEEDLE,
  ...Array.from(
    { length: 200 },
    (_, i) => `On day ${i + 1} high water reaches the wall ${(i * 37) % 60} minutes past noon.`,
  ),
  '',
].join('\n\n');

const PROBE = `(() => {
  if (window.top !== window || !location.protocol.startsWith('http')) return;
  localStorage.setItem('feedback-user-name', 'Alice');
  if (localStorage.getItem('cw-test-without') === '1') {
    Object.defineProperty(window, '__cwDoc', { get: () => undefined, set: () => {} });
    const ask = window.fetch.bind(window);
    window.fetch = (url, init) => String(url).includes('/y?snapshot=1')
      ? Promise.resolve(new Response(null, { status: 204 })) : ask(url, init);
  }
  const observer = new MutationObserver(() => {
    if (!(document.getElementById('editor')?.textContent ?? '').includes(${JSON.stringify(NEEDLE)})) return;
    window.__cwTextAt = Math.round(performance.now());
    observer.disconnect();
  });
  observer.observe(document, { subtree: true, childList: true, characterData: true });
})();`;

let relay: Awaited<ReturnType<typeof startRelay>> | undefined;
const rig = await startRig({
  name: 'doc-first-open-timing',
  size: { width: 430, height: 932 },
  probe: PROBE,
  front: async (gatePort) => {
    relay = await startRelay(gatePort, PHONE_5G);
    return relay.port;
  },
});

async function main(): Promise<DocFirstOpenTiming> {
  const textAt = () =>
    until('the words', () => rig.evaluate<number | null>('window.__cwTextAt ?? null'));
  /** Nothing asked of the server for a while: the last page has finished. */
  const settled = async (): Promise<void> => {
    let count = -1;
    while (count !== rig.gate.seen.length) {
      count = rig.gate.seen.length;
      await sleep(400);
    }
  };
  const warm = await seedDoc(rig, 'Saltmarsh', TEXT);
  await rig.open(warm.docPath);
  await textAt();
  await until('the doc page kept', () => keptWhole(rig, 'doc', warm.docId));
  const docs = [];
  for (let i = 0; i < DOCS; i++) docs.push(await seedDoc(rig, `Harborlight-${i}`, TEXT));
  await rig.cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });

  const arm = (what: string) => ({ what, ms: [] as number[], scriptMs: [] as number[] });
  const without = arm('first open, without the early read');
  const withIt = arm('first open, with the early read');
  const again = arm('opened again, from the copy on the device');
  /** When each load of a doc's board started its script, latest first. */
  const reports = async (path: string): Promise<number[]> => {
    const res = await fetch(`${rig.base}${path.split('/docs/')[0]}/load-reports`);
    const body = (await res.json()) as { reports: Array<{ msToBoot: number }> };
    return body.reports.map((r) => r.msToBoot);
  };
  const load = async (path: string, out: ReturnType<typeof arm>): Promise<void> => {
    await settled();
    const off = out === without ? '1' : '0';
    await rig.evaluate(`localStorage.setItem('cw-test-without', '${off}')`);
    const had = (await reports(path)).length;
    await rig.open(path);
    out.ms.push(await textAt());
    out.scriptMs.push(
      await until('the report', async () => {
        const now = await reports(path);
        return now.length > had ? (now[0] ?? null) : null;
      }),
    );
  };
  for (const [i, d] of docs.entries()) {
    process.stderr.write(`[doc-first-open-timing] doc ${i + 1}\n`);
    await load(d.docPath, i % 2 === 0 ? without : withIt);
    await until('the doc kept', () => keptWhole(rig, 'doc', d.docId));
  }
  for (const d of docs) await load(d.docPath, again);
  return { arms: [without, withIt, again] };
}

try {
  process.stdout.write(`\n${JSON.stringify(await main())}\n`);
} finally {
  await relay?.close();
  await rig.close();
}
process.exit(0);
