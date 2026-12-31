#!/usr/bin/env bun
/**
 * A page opened before on this device, opened again: in headless Chromium
 * against a real server and the real bundle, behind a gate that holds, or
 * answers for itself, only the page's own HTML (`page-gate.ts`).
 *
 * Spawned by `kept-shell-browser.test.ts`, which reads the JSON it prints.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { keptWhole, seedDoc, startRig, until } from './kept-shell-browser-kit.ts';
import type { KeptShellRun } from './kept-shell-browser-reading.ts';
import { type GateRule, htmlAnswer } from './page-gate.ts';

const NEEDLE = 'The tide table for Harborlight.';
const TYPED = ' Alice checked it at noon.';

/** Installed before the page's own scripts: which bundle each page of this
 *  tab ran, and whether the new-version notice ever showed. */
const PROBE = `(() => {
  if (window.top !== window || !location.protocol.startsWith('http')) return;
  localStorage.setItem('feedback-user-name', 'Alice');
  document.addEventListener('DOMContentLoaded', () => {
    const src = document.querySelector('script[type="module"][src^="/app/"]')?.getAttribute('src');
    if (!src) return;
    const all = JSON.parse(localStorage.getItem('cw-test-entries') ?? '[]');
    localStorage.setItem('cw-test-entries', JSON.stringify([...all, src]));
  });
  new MutationObserver(() => {
    if (document.querySelector('.stale-client:not(.file-conflict)')) {
      localStorage.setItem('cw-test-notice', '1');
    }
  }).observe(document, { subtree: true, childList: true });
})();`;

const step = (what: string): void => {
  process.stderr.write(`[kept-shell-driver] ${what}\n`);
};

const rig = await startRig({
  name: 'kept-shell',
  size: { width: 1180, height: 820 },
  probe: PROBE,
});

/** What each step found, so a step that fails leaves the ones before it. */
const run: Partial<KeptShellRun> = {};

async function main(): Promise<void> {
  const { gate, evaluate } = rig;
  const { ws, docId, docPath } = await seedDoc(
    rig,
    'Harborlight',
    `# Saltmarsh field notes\n\n${NEEDLE}\n`,
  );
  await rig.post(`/workspaces/${ws}/tasks`, {
    title: 'Survey the pilings',
    body: 'Alice can cross the harbour so that she is home by dark.',
  });

  const docText = () =>
    evaluate<string>(`document.querySelector('#editor .ProseMirror')?.textContent ?? ''`);
  const shows = (needle: string) =>
    until(`"${needle}" in the doc`, async () => {
      const t = await docText();
      return t.includes(needle) ? t : null;
    });
  const entries = async (): Promise<string[]> =>
    JSON.parse((await evaluate<string | null>(`localStorage.getItem('cw-test-entries')`)) ?? '[]');
  const forget = () =>
    evaluate(`['cw-test-entries', 'cw-test-notice'].forEach((k) => localStorage.removeItem(k))`);
  const noticed = async () =>
    (await evaluate<string | null>(`localStorage.getItem('cw-test-notice')`)) === '1';
  /** The page at `path` itself, whichever way it is asked for. */
  const isPage = (path: string, asked: string): boolean =>
    asked.split('?')[0] === path && !asked.includes('format=json');
  const counts = (path: string) => {
    const pages = gate.seen.filter((r) => isPage(path, r.path));
    return {
      navigations: pages.filter((r) => r.navigation).length,
      asks: pages.filter((r) => !r.navigation).length,
    };
  };
  /** Hold the HTML at `path` until the returned function is called. */
  const hold = (path: string): (() => void) => {
    let release = (): void => {};
    const open = new Promise<void>((resolve) => {
      release = resolve;
    });
    gate.use((r) => (isPage(path, r.path) ? open : null));
    return release;
  };

  step('open the doc once');
  await rig.open(docPath);
  await shows(NEEDLE);
  await until('the doc page kept', () => keptWhole(rig, 'doc', docId));

  step('open it again while the server holds its HTML');
  const releaseDoc = hold(docPath);
  await rig.open(docPath);
  await until('the held request', () =>
    gate.seen.some((r) => isPage(docPath, r.path)) ? 1 : null,
  );
  run.held = { text: await shows(NEEDLE), ...counts(docPath) };
  releaseDoc();

  const refusals: [string, string, GateRule][] = [
    [
      'a sign-in redirect',
      'Riverbend sign-in',
      (r) => {
        if (r.path === '/riverbend/sign-in')
          return htmlAnswer('200 OK', '<h1>Riverbend sign-in</h1>');
        return isPage(docPath, r.path)
          ? htmlAnswer('302 Found', '', ['location: /riverbend/sign-in'])
          : null;
      },
    ],
    [
      'a 403',
      'Not on this board',
      (r) =>
        isPage(docPath, r.path) ? htmlAnswer('403 Forbidden', '<h1>Not on this board</h1>') : null,
    ],
  ];
  const refused: KeptShellRun['refused'] = [];
  run.refused = refused;
  for (const [answer, words, rule] of refusals) {
    step(`open it when the server answers with ${answer}`);
    gate.use(rule);
    await rig.open(docPath);
    const landed = await until(`the page for ${answer}`, async () => {
      const t = await evaluate<string>(`document.body?.innerText ?? ''`);
      return t.includes(words) ? t.trim() : null;
    });
    refused.push({
      answer,
      landed,
      path: await evaluate<string>('location.pathname'),
      ...counts(docPath),
    });
  }
  gate.use();
  await rig.open(docPath);
  run.readmitted = await shows(NEEDLE);
  await until('the doc page kept', () => keptWhole(rig, 'doc', docId));

  step('deploy a later build, then open the doc and touch nothing');
  const [firstEntry] = await entries();
  await rig.park();
  await rig.deploy('later');
  await forget();
  await rig.open(docPath);
  await until('the later build', async () => {
    const last = (await entries()).at(-1);
    return last && last !== firstEntry ? last : null;
  });
  const text = await shows(NEEDLE);
  run.deployed = { entries: await entries(), notice: await noticed(), text };
  await until('the later page kept', () => keptWhole(rig, 'doc', docId));

  step('deploy again, and type before the server answers');
  await rig.park();
  await rig.deploy('first');
  await forget();
  const releaseTyped = hold(docPath);
  await rig.open(docPath);
  await shows(NEEDLE);
  const at = await until('the editor', () =>
    evaluate<{ x: number; y: number } | null>(`(() => {
      const ed = document.querySelector('#editor .ProseMirror[contenteditable="true"]');
      const p = [...(ed?.querySelectorAll('p') ?? [])].find((x) => x.textContent.includes('tide table'));
      if (!p) return null;
      const r = p.getBoundingClientRect();
      return { x: Math.round(r.left + 4), y: Math.round(r.top + r.height / 2) };
    })()`),
  );
  const mouse = { ...at, button: 'left', clickCount: 1 };
  await rig.cdp.send('Input.dispatchMouseEvent', { ...mouse, type: 'mousePressed' });
  await rig.cdp.send('Input.dispatchMouseEvent', { ...mouse, type: 'mouseReleased' });
  await evaluate(`(() => {
    const p = [...document.querySelectorAll('#editor .ProseMirror p')]
      .find((x) => x.textContent.includes('tide table'));
    getSelection().selectAllChildren(p);
    getSelection().collapseToEnd();
  })()`);
  await rig.cdp.send('Input.insertText', { text: TYPED });
  await shows(TYPED.trim());
  releaseTyped();
  await until('the new-version notice', async () => ((await noticed()) ? true : null));
  const pages = (await entries()).length;
  const typedText = await docText();
  await evaluate(`document.querySelector('.stale-client__reload').click()`);
  await until('the page after Reload', async () =>
    (await entries()).length > pages ? true : null,
  );
  run.typed = {
    pages,
    text: typedText,
    textAfterReload: await shows(TYPED.trim()),
    entries: await entries(),
  };

  step('deploy again, then open a code file for the first time and click');
  gate.use();
  await until('the page after Reload kept', () => keptWhole(rig, 'doc', docId));
  const file = join(rig.dir, 'gauge.ts');
  writeFileSync(file, `export const gauge = 'Riverbend tide gauge';\n`);
  await rig.post(`/workspaces/${ws}/docs`, {
    docId: 'riverbend-gauge',
    type: 'code',
    sourceUrl: file,
  });
  const codePath = `/workspaces/${ws}/docs/riverbend-gauge`;
  await rig.park();
  await rig.deploy('later');
  const releaseCode = hold(codePath);
  await rig.open(codePath);
  await until('the held code page', () => (counts(codePath).asks > 0 ? true : null));
  const middle = { x: 500, y: 500, button: 'left', clickCount: 1 };
  await rig.cdp.send('Input.dispatchMouseEvent', { ...middle, type: 'mousePressed' });
  await rig.cdp.send('Input.dispatchMouseEvent', { ...middle, type: 'mouseReleased' });
  releaseCode();
  const code = await until('the code file', async () => {
    const t = await evaluate<string>(`document.getElementById('editor')?.textContent ?? ''`);
    return t.includes('Riverbend tide gauge') ? t : null;
  });
  run.code = { text: code, navigations: counts(codePath).navigations };

  step('open a board, then another while the server holds its HTML');
  gate.use();
  await rig.open(`/workspaces/${ws}/tasks`);
  const boardShows = (needle: string, ms: number) =>
    until(
      `"${needle}" on the board`,
      async () => {
        const t = await evaluate<string>(`document.getElementById('board')?.innerText ?? ''`);
        return t.includes(needle) ? t : null;
      },
      ms,
    );
  await boardShows('Survey the pilings', 30_000);
  const other = (await rig.post('/workspaces', { name: 'Riverbend' })) as {
    workspace: { id: string };
  };
  const otherPath = `/workspaces/${other.workspace.id}/tasks`;
  await rig.post(otherPath, {
    title: 'Paint the ferry',
    body: 'Bob can board the ferry so that he is home by dark.',
  });
  // Bounded, not required: a worker that keeps no board page fails the case
  // that reads `shown` rather than the whole run.
  await until('the board page kept', () => keptWhole(rig, 'board', `ws:${ws}`), 10_000).catch(
    () => null,
  );
  const releaseBoard = hold(otherPath);
  await rig.open(otherPath);
  const shown = await boardShows('Paint the ferry', 15_000).catch(() => null);
  run.board = {
    shown,
    ...counts(otherPath),
    title: await evaluate<string>('document.title'),
  };
  releaseBoard();
  run.reported = await until(
    'the load report',
    async () => {
      const res = await fetch(`${rig.base}/workspaces/${other.workspace.id}/load-reports`);
      const { reports } = (await res.json()) as { reports: Record<string, unknown>[] };
      return reports.some((r) => r.keptShell === true) ? true : null;
    },
    10_000,
  ).catch(() => false);
}

let failed = false;
await main().catch((e: unknown) => {
  failed = true;
  step(String(e));
});
process.stdout.write(`\n${JSON.stringify(run)}\n`);
await rig.close();
process.exit(failed ? 1 : 0);
