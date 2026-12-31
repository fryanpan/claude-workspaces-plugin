#!/usr/bin/env bun
/**
 * How long a reader on a phone's link waits for a doc or a board they have
 * opened before, in headless Chromium at 430 wide, CPU slowed four times,
 * through `throttle-relay.ts` (9 Mbps down, 150 ms round trip).
 *
 * Two ways the server's first reply is slow, 1.5 s each:
 *
 *  - `page`: only the page's own HTML waits. The other requests cost their
 *    round trip.
 *  - `wake`: nothing at all gets through for 1.5 s after a load's first
 *    request, then everything does: a link that is slow to wake, where the
 *    page's other requests cannot get ahead of the wait either.
 *
 * Each is measured with the page's HTML from the server, as a first visit
 * gets it, and from the copy on this device, turn about in one run.
 *
 * Spawned by `kept-shell-timing.test.ts`, which prints the numbers.
 */
import { ASK_SERVER_KEY, SHELL_CACHE } from '@claude-workspaces/core/kept-shell';
import { sleep } from '../../../scripts/headless-chrome.ts';
import { keptWhole, seedDoc, startRig, until } from './kept-shell-browser-kit.ts';
import type { KeptShellTiming, Loads, TimedArm } from './kept-shell-timing-reading.ts';
import type { GateRule } from './page-gate.ts';
import { PHONE_5G, startRelay } from './throttle-relay.ts';

const WAIT_MS = 1500;
const LOADS = 5;
const NEEDLE = 'Riverbend ferry leaves on the hour.';
const TASK = 'Survey the pilings';
const DOC = [
  '# Harborlight tide table',
  ...Array.from({ length: 20 }, (_, i) => `High water reaches the wall on day ${i + 1}.`),
  NEEDLE,
  '',
].join('\n\n');

/** Installed before the page's own scripts: when the words first show. */
const PROBE = `(() => {
  if (window.top !== window || !location.protocol.startsWith('http')) return;
  localStorage.setItem('feedback-user-name', 'Alice');
  const observer = new MutationObserver(() => {
    const text = (document.getElementById('editor')?.textContent ?? '') +
      (document.getElementById('board')?.textContent ?? '');
    if (!text.includes(${JSON.stringify(NEEDLE)}) && !text.includes(${JSON.stringify(TASK)})) return;
    const session = performance.getEntriesByType('resource')
      .find((e) => e.name.endsWith('/api/auth/session'));
    window.__cwSessionAt = Math.round(session?.responseEnd ?? -1);
    window.__cwTextAt = Math.round(performance.now());
    observer.disconnect();
  });
  observer.observe(document, { subtree: true, childList: true, characterData: true });
})();`;

let relay: Awaited<ReturnType<typeof startRelay>> | undefined;
const rig = await startRig({
  name: 'kept-shell-timing',
  size: { width: 430, height: 932 },
  probe: PROBE,
  front: async (gatePort) => {
    relay = await startRelay(gatePort, PHONE_5G);
    return relay.port;
  },
});

async function main(): Promise<KeptShellTiming> {
  const { ws, docId, docPath } = await seedDoc(rig, 'Harborlight', DOC);
  await rig.post(`/workspaces/${ws}/tasks`, {
    title: TASK,
    body: 'Alice can cross the harbour so that she is home by dark.',
  });
  const boardPath = `/workspaces/${ws}/tasks`;
  await rig.cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  const textAt = () =>
    until('the words', () => rig.evaluate<number | null>('window.__cwTextAt ?? null'));

  const slowPage =
    (path: string): GateRule =>
    (r) =>
      r.path.split('?')[0] === path && !r.path.includes('format=json') ? sleep(WAIT_MS) : null;
  const slowToWake = (): GateRule => {
    let awake: Promise<unknown> | null = null;
    return () => {
      awake ??= sleep(WAIT_MS);
      return awake;
    };
  };

  /** Nothing asked of the server for a while: the last page has finished, and
   *  neither its requests nor its work is counted against the next one. */
  const settled = async (): Promise<void> => {
    let count = -1;
    while (count !== rig.gate.seen.length) {
      count = rig.gate.seen.length;
      await sleep(400);
    }
  };
  /** The next load gets its HTML from the server, as a page's own reload does. */
  const askServer = () =>
    rig.evaluate(`caches.open('${SHELL_CACHE}')
      .then((c) => c.put('${ASK_SERVER_KEY}', new Response(''))).then(() => true)`);

  const arm = async (what: string, path: string, rule: () => GateRule): Promise<TimedArm[]> => {
    const server: Loads = { ms: [], sessionMs: [] };
    const device: Loads = { ms: [], sessionMs: [] };
    for (let i = 0; i < LOADS; i++) {
      for (const [out, from] of [
        [server, 'server'],
        [device, 'device'],
      ] as const) {
        process.stderr.write(`[kept-shell-timing] ${what} from the ${from}, load ${i + 1}\n`);
        await settled();
        if (from === 'server') await askServer();
        await rig.open(path, rule());
        out.ms.push(await textAt());
        out.sessionMs.push(await rig.evaluate<number>('window.__cwSessionAt'));
        rig.gate.use();
      }
    }
    return [
      { what: `${what}, HTML from the server`, ...server },
      { what: `${what}, HTML from the device`, ...device },
    ];
  };

  await rig.open(docPath);
  await textAt();
  await until('the doc page kept', () => keptWhole(rig, 'doc', docId));
  const arms = [
    ...(await arm('doc, only its HTML slow', docPath, () => slowPage(docPath))),
    ...(await arm('doc, link slow to wake', docPath, slowToWake)),
  ];
  await rig.open(boardPath);
  await textAt();
  await until('the board page kept', () => keptWhole(rig, 'board', `ws:${ws}`));
  arms.push(...(await arm('board, link slow to wake', boardPath, slowToWake)));
  return { waitMs: WAIT_MS, arms };
}

try {
  process.stdout.write(`\n${JSON.stringify(await main())}\n`);
} finally {
  await relay?.close();
  await rig.close();
}
process.exit(0);
