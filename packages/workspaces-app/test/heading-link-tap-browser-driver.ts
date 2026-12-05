#!/usr/bin/env bun
/**
 * A tapped doc link stays on the doc it names, in headless Chromium against
 * a real server and the real bundles, at 430x932 with touch on.
 *
 * A signed-in person reads a doc whose H2 holds an absolute link to another
 * doc on the same board. The target is one of a set of `page.mdx` files, as
 * a site's pages are. Their tab also holds a follow of the board's lead that
 * landed earlier, with the lead on the board. They tap the link, and the
 * driver records every page the tab loads for three seconds after.
 *
 * Two bugs sent that tap somewhere else. On a phone the set's file list
 * opened itself over the doc on arrival (PR 1875). And a follow that had
 * landed was read as still running, so the new page went straight back to
 * the followed lead on the board (PR 1876).
 *
 * Spawned by `heading-link-tap-browser.test.ts`, which reads the JSON it prints.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sleep } from '../../../scripts/headless-chrome.ts';
import {
  ADDRESS,
  LEAD,
  bootBoard,
  closePerson,
  deadline,
  navigate,
  openPerson,
  shutdown,
  until,
} from './follow-browser-kit.ts';

export interface HeadingTapRun {
  /** The linked doc's address, path only. */
  target: string;
  /** The tab's address three seconds after the tap. */
  address: string;
  /** Every main-frame page the tab loaded after the tap, in order. */
  loads: string[];
  /** Whether the set's file list (`#doc-menu`) was shut at the end. */
  listShut: boolean;
  /** Whether the target's own words were on the page at the end. */
  docShown: boolean;
}

const step = (what: string): void => {
  process.stderr.write(`[heading-tap-driver] ${what}\n`);
};

const TARGET_WORDS = 'Harborlight is the page the link names.';

async function main(): Promise<void> {
  deadline('heading-tap-driver', 150_000);
  const board = await bootBoard('heading-tap');
  const { base, ws } = board;
  const B = `/workspaces/${ws}`;
  const repo = mkdtempSync(join(tmpdir(), 'heading-tap-repo-'));
  try {
    const page = (name: string, body: string): string => {
      const at = join(repo, 'site', 'content', name);
      mkdirSync(at, { recursive: true });
      writeFileSync(join(at, 'page.mdx'), body);
      return join(at, 'page.mdx');
    };
    const bind = async (docId: string, file: string, setId?: string) =>
      (
        (await board.post(`${B}/docs`, {
          docId,
          type: 'markdown',
          sourceUrl: file,
          owner: repo,
          ...(setId ? { setId } : {}),
        })) as { docId: string }
      ).docId;
    const target = await bind(
      'harborlight-page',
      page('harborlight', `# Harborlight\n\n${TARGET_WORDS}\n\n## Details\n\nMore words.\n`),
      'site-pages',
    );
    await bind(
      'saltmarsh-page',
      page('saltmarsh', '# Saltmarsh\n\nA sibling page.\n'),
      'site-pages',
    );
    const targetPath = `${B}/docs/${target}`;
    const source = await bind(
      'riverbend-page',
      page(
        'riverbend',
        `# Riverbend\n\nThe opening line.\n\n## See [Harborlight](${base}${targetPath})\n\nThe closing line.\n`,
      ),
    );
    // The lead sits on the board, where a follow of it would take the tab.
    await board.point({ path: 'home' });

    step('reader opens the source doc');
    const reader = await openPerson(430, 932, {
      anonId: 'heading-tap-reader',
      name: 'Alice',
      ws,
      signIn: true,
    });
    await reader.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    const sourcePath = `${B}/docs/${source}`;
    await navigate(reader, `${base}${sourcePath}`);
    const at = await until('the link in the heading', async () => {
      const r = (await reader.evaluate(`(() => {
        const a = [...document.querySelectorAll('#editor h2 a[href]')].find((x) => x.textContent.includes('Harborlight'));
        if (!a) return null;
        const r = a.getBoundingClientRect();
        return r.width > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
      })()`)) as { x: number; y: number } | null;
      return r;
    });
    // This page's presence has joined, so its follower has already read
    // the tab's storage and what is written next reaches only the next page.
    await until('the presence strip', async () =>
      (await reader.evaluate(`!!document.querySelector('#doc-people.board-presence')`))
        ? true
        : null,
    );
    // A follow of the lead that landed on this page earlier: the record a
    // follow leaves once it arrives (`presence/follower.ts`).
    await reader.evaluate(
      `sessionStorage.setItem('cw-follow:${ws}', JSON.stringify({ key: 'a-${LEAD.agentId}', at: ${JSON.stringify(sourcePath)} }))`,
    );

    const loads: string[] = [];
    reader.on('Page.frameNavigated', (p) => {
      const f = (p as { frame: { url: string; parentId?: string } }).frame;
      if (!f.parentId) loads.push(new URL(f.url).pathname + new URL(f.url).search);
    });
    step('reader taps the link');
    await reader.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: at.x, y: at.y }],
    });
    await reader.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await until('the linked doc loaded', () => (loads.length > 0 ? true : null));
    // timed: the window the two bugs moved the tab inside (1-3s after a load).
    await sleep(3_000);
    const end = (await reader.evaluate(`(() => {
      const m = document.getElementById('doc-menu');
      return {
        address: ${ADDRESS},
        listShut: !m || m.classList.contains('hidden'),
        docShown: (document.getElementById('editor')?.textContent ?? '').includes(${JSON.stringify(TARGET_WORDS)}),
      };
    })()`)) as { address: string; listShut: boolean; docShown: boolean };
    await closePerson(reader);
    const run: HeadingTapRun = { target: targetPath, loads, ...end };
    process.stdout.write(`\n${JSON.stringify(run)}\n`);
  } finally {
    board.lead.close();
    rmSync(repo, { recursive: true, force: true });
    await shutdown();
  }
}

await main();
process.exit(0);
