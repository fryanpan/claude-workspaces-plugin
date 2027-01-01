#!/usr/bin/env bun
/**
 * Docs opened for the first time on this device, in headless Chromium against
 * a real server and the real bundle, behind a gate that holds the doc's
 * socket, the read of its bytes, or neither (`page-gate.ts`).
 *
 * Spawned by `doc-first-open-browser.test.ts`, which reads the JSON it prints.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DocFirstOpenRun } from './doc-first-open-reading.ts';
import { keptWhole, seedDoc, startRig, until } from './kept-shell-browser-kit.ts';
import type { GateRule } from './page-gate.ts';

const PROBE = `(() => {
  if (window.top !== window || !location.protocol.startsWith('http')) return;
  localStorage.setItem('feedback-user-name', 'Alice');
})();`;
const TYPED = 'Alice checked it at noon. ';

const rig = await startRig({
  name: 'doc-first-open',
  size: { width: 1180, height: 820 },
  probe: PROBE,
});
const run: Partial<DocFirstOpenRun> = {};

const isSocket = (path: string): boolean => path.includes('/docs/') && path.includes('/y?type=');
const isBytes = (path: string): boolean => path.includes('/docs/') && path.includes('/y?snapshot=');
/** Hold the requests `held` picks until `let` is called. */
function hold(held: (path: string) => boolean): { rule: GateRule; let(): void } {
  let go = (): void => {};
  const gone = new Promise<void>((resolve) => {
    go = resolve;
  });
  return { rule: (r) => (held(r.path) ? gone : null), let: () => go() };
}

async function main(): Promise<void> {
  const { gate, evaluate } = rig;
  const step = (what: string) => process.stderr.write(`[doc-first-open] ${what}\n`);
  const editor = () =>
    evaluate<string>(
      `document.querySelector('#editor .ProseMirror[contenteditable="true"]')?.textContent ?? ''`,
    );
  const shows = (needle: string) =>
    until(`"${needle}" in the editor`, async () => {
      const t = await editor();
      return t.includes(needle) ? t : null;
    });
  const reported = (ws: string) =>
    until('the load report', async () => {
      const res = await fetch(`${rig.base}/workspaces/${ws}/load-reports`);
      const { reports } = (await res.json()) as { reports: Array<{ earlyCopy?: string }> };
      return reports[0]?.earlyCopy ?? null;
    });

  step('the socket held');
  const first = await seedDoc(rig, 'Harborlight', '# Tides\n\nHigh water at noon.\n');
  const socket = hold(isSocket);
  await rig.open(first.docPath, socket.rule);
  run.socketHeld = {
    text: await shows('High water at noon.'),
    sockets: gate.seen.filter((r) => isSocket(r.path)).length,
    said: await reported(first.ws),
  };

  step('words typed before the socket opens');
  await evaluate(`document.querySelector('#editor .ProseMirror p').click()`);
  await evaluate(`(() => {
    const p = document.querySelector('#editor .ProseMirror p');
    document.querySelector('#editor .ProseMirror').focus();
    getSelection().collapse(p, 0);
  })()`);
  await rig.cdp.send('Input.insertText', { text: TYPED });
  await shows(TYPED.trim());
  socket.let();
  const file = join(rig.dir, `${first.ws}.md`);
  run.typed = await until('the typed words in the file', () => {
    const text = readFileSync(file, 'utf8');
    return text.includes(TYPED.trim()) ? text : null;
  });

  step('opened again');
  await until('the doc kept', () => keptWhole(rig, 'doc', first.docId));
  // A rule, so the gate counts from here.
  await rig.open(first.docPath, () => null);
  await shows('High water at noon.');
  await until('its socket', () => gate.seen.find((r) => isSocket(r.path)) ?? null);
  run.again = { bytesAsked: gate.seen.filter((r) => isBytes(r.path)).length };

  step('the bytes held');
  const second = await seedDoc(rig, 'Riverbend', '# Ferry\n\nIt leaves on the hour.\n');
  await rig.open(second.docPath, hold(isBytes).rule);
  run.bytesHeld = {
    text: await shows('It leaves on the hour.'),
    bytesAsked: gate.seen.filter((r) => isBytes(r.path)).length,
    said: await reported(second.ws),
  };
}

try {
  await main();
} catch (err) {
  process.stderr.write(`[doc-first-open] ${String(err)}\n`);
} finally {
  process.stdout.write(`\n${JSON.stringify(run)}\n`);
  await rig.close();
}
process.exit(0);
