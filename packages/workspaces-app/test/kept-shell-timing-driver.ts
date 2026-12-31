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
 * Spawned by `kept-shell-timing.test.ts`, which prints the numbers.
 */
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

  const arm = async (path: string, rule: () => GateRule): Promise<Loads> => {
    const out: Loads = { ms: [], sessionMs: [], first: [] };
    for (let i = 0; i < LOADS; i++) {
      process.stderr.write(`[kept-shell-timing] ${path} load ${i + 1}\n`);
      await rig.open(path, rule());
      out.ms.push(await textAt());
      out.sessionMs.push(await rig.evaluate<number>('window.__cwSessionAt'));
      out.first = rig.gate.seen.slice(0, 14).map((r) => `${r.at} ${r.path.split('?')[0]}`);
      rig.gate.use();
    }
    return out;
  };

  await rig.open(docPath);
  await textAt();
  await until('the doc page kept', () => keptWhole(rig, 'doc', docId));
  const docPage = await arm(docPath, () => slowPage(docPath));
  const docWake = await arm(docPath, slowToWake);
  await rig.open(boardPath);
  await textAt();
  await until('the board page kept', () => keptWhole(rig, 'board', `ws:${ws}`), 8_000).catch(
    () => null,
  );
  const boardWake = await arm(boardPath, slowToWake);
  const named = (what: string, loads: Loads): TimedArm => ({ what, ...loads });
  return {
    waitMs: WAIT_MS,
    arms: [
      named('doc, only its HTML slow', docPage),
      named('doc, link slow to wake', docWake),
      named('board, link slow to wake', boardWake),
    ],
  };
}

try {
  process.stdout.write(`\n${JSON.stringify(await main())}\n`);
} finally {
  await relay?.close();
  await rig.close();
}
process.exit(0);
