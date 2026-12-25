#!/usr/bin/env bun
/**
 * A component that edits its own tag, on two open doc pages in headless
 * Chromium against a real server and the real doc bundle.
 *
 * The component takes over the block's Edit button and opens a text box over
 * its words. Two pages open it and type into it turn by turn, key by key; the
 * driver reads what each page and the file on disk end with, how often each
 * page drew the component, and what one page's undo leaves. Then it reads the
 * pencil and microphone in the page's corner before, during and after an
 * edit, at 1180x820 and at 430 wide.
 *
 * No request leaves the machine; the server's esm.sh fetch answers nothing.
 * Spawned by `mdx-component-editing-browser.test.ts`, which reads the JSON it
 * prints.
 *
 * audit: no-text — every value returned comes from the running page.
 */
import { type ChildProcess, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Cdp,
  launchChrome,
  pageSocketUrl,
  sleep,
  stopBrowser,
} from '../../../scripts/headless-chrome.ts';
import {
  STARTUP_TIMEOUT_MS,
  chromeLaunchArgs,
  resolveChromeBin,
} from '../../../scripts/ui-shot-lib.ts';
import { type ServerHandle, createServer } from '../../server/src/server.ts';

/** The corner buttons a reader can see. */
export interface CornerReading {
  pencil: boolean;
  mic: boolean;
}

export interface WidthReading {
  viewport: number;
  before: CornerReading;
  during: CornerReading;
  after: CornerReading;
  /** What a tap where the pencil stands lands on during the edit. */
  tapDuring: 'pencil' | 'page';
}

/** What Edit shows on a component that offers no editing of its own. */
export interface PlainReading {
  button: string;
  /** The tag's source as a reader sees it, or '' while it is hidden. */
  source: string;
}

export interface EditingReading {
  /** The plain component before Edit, after it, and after Done. */
  plain: [PlainReading, PlainReading, PlainReading];
  /** Edit opened the component's own box, and not the tag's source. */
  button: string;
  boxOpen: boolean;
  sourceOpen: boolean;
  /** The words each page's component holds, then the file's. */
  alice: string;
  bob: string;
  disk: string;
  /** How often each page drew the component while both typed. */
  drawsWhileEditing: [number, number];
  /** The words on both pages once Alice undid everything Alice typed. */
  aliceUndone: string;
  bobAfterUndo: string;
  /** The words built into the component that mounted on Alice's page after Done. */
  drawnAfterDone: string;
  widths: WidthReading[];
}

const step = (what: string): void => {
  process.stderr.write(`[component-editing-driver] ${what}\n`);
};

async function until<T>(what: string, read: () => Promise<T | null>, ms = 40_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await read();
    if (v !== null && v !== undefined && v !== false) return v;
    await sleep(50);
  }
  throw new Error(`never happened: ${what}`);
}

const WORDS = 'The ferry runs hourly.';
const ALICE = 'Alice says: ';
const BOB = ' Bob agrees.';

/** Draws the words between its tags, and edits them in a text box. */
const STORY = `export default function mount(el, props, state, source) {
  const page = window;
  page.storyDraws = (page.storyDraws ?? 0) + 1;
  page.storySource = source;
  page.storyBuilt = props.children.map((n) => n.textContent).join('');
  const words = document.createElement('p');
  words.className = 'story-words';
  const box = document.createElement('textarea');
  box.className = 'story-box';
  box.hidden = true;
  el.append(words, box);
  const span = () => {
    const text = source.text();
    return { from: text.indexOf('>') + 1, to: text.lastIndexOf('<') };
  };
  const read = () => source.text().slice(span().from, span().to);
  words.textContent = read();
  let last = read();
  box.addEventListener('input', () => {
    source.edit([{ ...span(), insert: box.value }]);
    last = box.value;
  });
  const stop = source.on((_text, by) => {
    const next = read();
    words.textContent = next;
    if (by === 'here' && next === box.value) return;
    let same = 0;
    while (same < last.length && last[same] === next[same]) same++;
    const moved = box.selectionStart > same ? next.length - last.length : 0;
    const caret = box.selectionStart + moved;
    box.value = next;
    last = next;
    box.setSelectionRange(caret, caret);
  });
  source.onEdit((on) => {
    box.hidden = !on;
    if (on) {
      box.value = last = read();
      box.focus();
    }
    source.setEditing(on);
  });
  return stop;
}
`;

/** Draws one line, and never asks for the Edit button. */
const PLAIN = `export default function mount(el) {
  const line = document.createElement('p');
  line.className = 'plain-words';
  line.textContent = 'Pier notes';
  el.append(line);
}
`;

const PLAIN_TAG = '<Plain id="pier" />';

const DOC = `# Harborlight ferry

The ferry log.

import Story from './parts/story.tsx'
import Plain from './parts/plain.tsx'

<Story id="ferry">${WORDS}</Story>

${PLAIN_TAG}

Riverbend notes below.
`;

const BLOCK = `document.querySelector('#editor .mdx-block.has-component')`;

/** Each corner button's centre when a reader can see it, and what is there. */
const CORNER = `(() => {
  const host = document.querySelector('claude-feedback-widget');
  const root = host && host.shadowRoot;
  const read = (sel) => {
    const b = root && root.querySelector(sel);
    const r = b && b.getBoundingClientRect();
    if (!r || r.width === 0) return null;
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    return { x, y, seen: getComputedStyle(b).visibility !== 'hidden' && document.elementFromPoint(x, y) === host };
  };
  return { pencil: read('.fab'), mic: read('.fab-mic') };
})()`;

interface Spot {
  x: number;
  y: number;
  seen: boolean;
}

let browser: { proc: ChildProcess; profile: string } | undefined;

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'mdx-editing-'));
  let handle: ServerHandle | undefined;
  try {
    step('build the doc bundle');
    const appDist = join(dir, 'app');
    const built = spawnSync(
      'bun',
      ['run', join(import.meta.dirname, '..', 'scripts', 'build.ts'), '--outdir', appDist],
      { encoding: 'utf8', timeout: 120_000 },
    );
    if (built.status !== 0) throw new Error(`doc bundle build failed:\n${built.stderr}`);
    const repo = join(dir, 'harborlight');
    mkdirSync(join(repo, 'parts'), { recursive: true });
    spawnSync('git', ['init', '-q'], { cwd: repo });
    writeFileSync(join(repo, 'parts', 'component.json'), '{}');
    writeFileSync(join(repo, 'parts', 'story.tsx'), STORY);
    writeFileSync(join(repo, 'parts', 'plain.tsx'), PLAIN);
    const file = join(repo, 'ferry.mdx');
    writeFileSync(file, DOC);
    handle = createServer({
      port: 0,
      dataDir: join(dir, 'data'),
      markdownAppDistDir: appDist,
      requireSignInToWrite: false,
      componentFetch: async () => new Response('not here', { status: 404 }),
    });
    const base = `http://127.0.0.1:${handle.port}`;
    const post = async (path: string, payload: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
      return (await res.json()) as Record<string, unknown>;
    };
    const author = { id: 'agent-harborlight', name: 'Harborlight notes', kind: 'agent' };
    const ws = (
      (await post('/workspaces', { name: 'Harborlight', author })) as { workspace: { id: string } }
    ).workspace.id;
    const made = await post(`/workspaces/${ws}/docs`, {
      docId: 'ferry',
      type: 'markdown',
      sourceUrl: file,
    });
    const url = `${base}/workspaces/${ws}/docs/${String(made.docId)}`;

    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width: 1180, height: 820 }, profile),
      STARTUP_TIMEOUT_MS,
      `mdx-editing-${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    const alice = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    const { targetId } = (await alice.send('Target.createTarget', { url: 'about:blank' })) as {
      targetId: string;
    };
    const targets = (await (await fetch(`http://127.0.0.1:${b.port}/json/list`)).json()) as Array<{
      id: string;
      webSocketDebuggerUrl: string;
    }>;
    const second = targets.find((t) => t.id === targetId);
    if (!second) throw new Error('the second tab is not listed');
    const bob = await Cdp.connect(second.webSocketDebuggerUrl);

    const open = async (tab: Cdp, width: number, height: number) => {
      const touch = width <= 1100;
      await tab.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: touch,
      });
      await tab.send('Emulation.setTouchEmulationEnabled', { enabled: touch, maxTouchPoints: 5 });
      step(`open the doc at ${width}x${height}`);
      const loaded = tab.once('Page.loadEventFired');
      await tab.send('Page.navigate', { url });
      await loaded;
      await until('the component on the page', async () =>
        tab.evaluate(`!!document.querySelector('#editor .mdx-live .story-words') || null`),
      );
      await until('the editor to take typing', async () =>
        tab.evaluate(
          `document.querySelector('#editor .ProseMirror')?.getAttribute('contenteditable') === 'true' || null`,
        ),
      );
    };
    for (const [tab, name] of [
      [alice, 'Alice'],
      [bob, 'Bob'],
    ] as const) {
      await tab.send('Page.enable');
      await tab.send('Runtime.enable');
      await tab.send('Emulation.setFocusEmulationEnabled', { enabled: true });
      await tab.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `try { localStorage.setItem('feedback-user-name', '${name}'); } catch {}`,
      });
      await open(tab, 1180, 820);
    }

    const tapEdit = (tab: Cdp) => tab.evaluate(`${BLOCK}.querySelector('.mdx-edit').click(); true`);
    const words = async (tab: Cdp) =>
      String(await tab.evaluate(`document.querySelector('#editor .story-words')?.textContent`));
    const draws = async (tab: Cdp) => Number(await tab.evaluate('window.storyDraws'));
    const caret = (tab: Cdp, at: number) =>
      tab.evaluate(
        `(() => { const b = document.querySelector('.story-box'); b.focus(); b.setSelectionRange(${at}, ${at}); return true; })()`,
      );

    step('Edit and Done on the component that offers no editing');
    const plainBlock = `document.querySelector('#editor .plain-words').closest('.mdx-block')`;
    await until('the plain component', async () =>
      alice.evaluate(`!!document.querySelector('#editor .plain-words') || null`),
    );
    const readPlain = async () =>
      (await alice.evaluate(`(() => {
        const block = ${plainBlock};
        const pre = block.querySelector('.mdx-source');
        return {
          button: block.querySelector('.mdx-edit').textContent,
          source: pre.getBoundingClientRect().height > 0 ? pre.innerText.trim() : '',
        };
      })()`)) as PlainReading;
    const tapPlain = () => alice.evaluate(`${plainBlock}.querySelector('.mdx-edit').click(); true`);
    const plainBefore = await readPlain();
    await tapPlain();
    const plainOpen = await readPlain();
    await tapPlain();
    const plain: EditingReading['plain'] = [plainBefore, plainOpen, await readPlain()];

    step('both pages open the component’s own box');
    const drew = [await draws(alice), await draws(bob)] as const;
    await tapEdit(alice);
    await tapEdit(bob);
    const opened = (await alice.evaluate(`(() => {
      const block = ${BLOCK};
      return {
        button: block.querySelector('.mdx-edit').textContent,
        boxOpen: !block.querySelector('.story-box').hidden,
        sourceOpen: block.classList.contains('is-editing'),
      };
    })()`)) as Pick<EditingReading, 'button' | 'boxOpen' | 'sourceOpen'>;
    await caret(alice, 0);
    await caret(bob, WORDS.length);
    step('type on both, a key each at a time');
    for (let i = 0; i < Math.max(ALICE.length, BOB.length); i++) {
      await Promise.all([
        ALICE[i] ? alice.send('Input.insertText', { text: ALICE[i] }) : null,
        BOB[i] ? bob.send('Input.insertText', { text: BOB[i] }) : null,
      ]);
    }
    const long = ALICE.length + WORDS.length + BOB.length;
    const both = async () => {
      const [a, c] = [await words(alice), await words(bob)];
      return a === c && a.length === long ? true : null;
    };
    await until('both pages to hold every key', both, 15_000).catch(() => {});
    const onDisk = () =>
      /<Story id="ferry">(.*)<\/Story>/.exec(readFileSync(file, 'utf8'))?.[1] ?? '';
    await until('the file', async () => (onDisk().length === long ? true : null)).catch(() => {});
    const typed = { alice: await words(alice), bob: await words(bob), disk: onDisk() };
    const drawsWhileEditing: [number, number] = [
      (await draws(alice)) - drew[0],
      (await draws(bob)) - drew[1],
    ];

    step('Alice takes back what Alice typed');
    await alice.evaluate(
      `for (let i = 0; i < ${ALICE.length}; i++) window.storySource.undo(); true`,
    );
    const left = WORDS.length + BOB.length;
    await until('the undo on Bob’s page', async () =>
      (await words(bob)).length === left ? true : null,
    ).catch(() => {});
    const aliceUndone = await words(alice);
    const bobAfterUndo = await words(bob);
    await tapEdit(alice);
    await tapEdit(bob);
    await until('the newest build on Alice’s page', async () =>
      (await alice.evaluate(`window.storyBuilt.length === ${left} || null`)) ? true : null,
    ).catch(() => {});
    const drawnAfterDone = String(await alice.evaluate('window.storyBuilt'));

    const corner = async (tab: Cdp) =>
      (await tab.evaluate(CORNER)) as { pencil: Spot | null; mic: Spot | null };
    const seen = (c: { pencil: Spot | null; mic: Spot | null }): CornerReading => ({
      pencil: c.pencil?.seen === true,
      mic: c.mic?.seen === true,
    });
    const widths: WidthReading[] = [];
    for (const [w, h] of [
      [1180, 820],
      [430, 932],
    ] as const) {
      await open(alice, w, h);
      const before = await until('the corner buttons', async () => {
        const c = await corner(alice);
        return c.pencil?.seen && c.mic?.seen ? c : null;
      });
      await tapEdit(alice);
      const during = await corner(alice);
      const at = before.pencil as Spot;
      const tapDuring = (await alice.evaluate(
        `document.elementFromPoint(${at.x}, ${at.y}) === document.querySelector('claude-feedback-widget') ? 'pencil' : 'page'`,
      )) as WidthReading['tapDuring'];
      await tapEdit(alice);
      const after = await corner(alice);
      widths.push({
        viewport: w,
        before: seen(before),
        during: seen(during),
        after: seen(after),
        tapDuring,
      });
    }
    alice.close();
    bob.close();
    const reading: EditingReading = {
      plain,
      ...opened,
      ...typed,
      drawsWhileEditing,
      aliceUndone,
      bobAfterUndo,
      drawnAfterDone,
      widths,
    };
    process.stdout.write(`\n${JSON.stringify(reading)}\n`);
  } finally {
    if (browser) await stopBrowser(browser.proc, browser.profile);
    await handle?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

setTimeout(() => {
  step('gave up after 170s');
  const b = browser;
  void (b ? stopBrowser(b.proc, b.profile) : Promise.resolve()).finally(() => process.exit(3));
}, 170_000).unref();
await main();
process.exit(0);
