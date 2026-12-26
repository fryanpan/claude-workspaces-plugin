#!/usr/bin/env bun
/**
 * A component that puts the doc's editor on its own words
 * (`source.richText`), on two open doc pages in headless Chromium against a
 * real server and the real doc bundle.
 *
 * Both pages open the editor and type with real key events; one adds a list,
 * bolds a word with the formatting menu and undoes that. The driver reads the
 * file on disk, what each page shows, where the menu stands at 1180x820 and
 * at 430 wide, and what the component is built from after Done.
 *
 * No request leaves the machine; the server's esm.sh fetch answers nothing.
 * Spawned by `rich-text-browser.test.ts`, which reads the JSON it prints.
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
import { type ConflictMenuReading, conflictOverMenu } from './file-conflict-menu-browser-phase.ts';

export interface BarReading {
  viewport: number;
  /** The menu is drawn whole inside the window. */
  inside: boolean;
  /** How far the text moved when the menu came. */
  textMoved: number;
  /** Once focus leaves the text. */
  goneAfter: boolean;
}

/** The menu in an element the component named, above the text. */
export interface InPlaceReading {
  viewport: number;
  position: string;
  /** How far the text moved when the menu came, and when it went. */
  textMoved: [number, number];
  shown: [boolean, boolean, boolean];
  /** Every button is inside the element and the window, over nothing else,
   *  and above the text. */
  whole: boolean;
  /** Rows the buttons take. */
  wraps: boolean;
}

export interface RichTextReading {
  /** The words between the tags in the file, step by step. */
  typed: string;
  bolded: string;
  undone: string;
  /** What each page's editor shows at the end, a line per block. */
  alice: string[];
  bob: string[];
  /** The rest of the file: what stands outside the component. */
  around: string;
  /** The text the component was built from after Done, and any build error. */
  built: string;
  error: string;
  /** Editors and menus left on the page after Done. */
  left: number;
  bars: BarReading[];
  inPlace: InPlaceReading[];
  /** The doc's file changes while the menu is at the foot of the page. */
  conflicts: ConflictMenuReading[];
}

const step = (what: string): void => {
  process.stderr.write(`[rich-text-driver] ${what}\n`);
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

const WORDS = `
The ferry runs hourly.

Riverbend stops are _quiet_.
`;

/** Draws the words between its tags, and puts the doc's editor on them. */
const STORY = `export default function mount(el, props, state, source) {
  const page = window;
  page.storyBuilt = props.children.map((n) => n.textContent).join('');
  const host = document.createElement('div');
  host.className = 'story-host';
  host.textContent = 'closed';
  const menu = document.createElement('div');
  menu.className = 'story-menu';
  el.append(menu, host);
  let open = null;
  source.onEdit((on) => {
    open?.destroy();
    open = null;
    host.textContent = on ? '' : 'closed';
    source.setEditing(on);
    if (!on) return;
    const text = source.text();
    const range = source.range(text.indexOf('>') + 1, text.lastIndexOf('<'));
    const menuIn = page.storyMenuIn ? menu : undefined;
    open = source.richText(host, range, { placeholder: 'Write here', menuIn });
    open.focus();
  });
}
`;

const DOC = `# Harborlight ferry

The ferry log.

import Story from './parts/story.tsx'

<Story id="ferry">${WORDS}</Story>

Saltmarsh notes below.
`;

const EDITOR = `document.querySelector('.story-host .ProseMirror')`;
const BAR = `document.querySelector('.cw-rich-bar')`;

let browser: { proc: ChildProcess; profile: string } | undefined;

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'rich-text-'));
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
      `rich-text-${process.pid}`,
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
        tab.evaluate(`!!document.querySelector('#editor .mdx-live .story-host') || null`),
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

    const tapEdit = async (tab: Cdp, on: boolean) => {
      await tab.evaluate(
        `document.querySelector('#editor .mdx-block.has-component .mdx-edit').click(); true`,
      );
      await until(on ? 'the editor' : 'the editor to close', async () =>
        tab.evaluate(`(!!${EDITOR} === ${on}) || null`),
      );
      if (!on) return;
      // It takes the focus a frame later, which would undo a blur made before.
      await until('the focus in the editor', async () =>
        tab.evaluate(`document.activeElement === ${EDITOR} || null`),
      );
    };
    /** Put the caret after `words` in the component's editor. */
    const caret = (tab: Cdp, words: string, back = 0) =>
      tab.evaluate(`(() => {
        const { editor } = ${EDITOR};
        let at = -1;
        editor.state.doc.descendants((n, pos) => {
          const i = n.isText ? n.text.indexOf(${JSON.stringify(words)}) : -1;
          if (i >= 0) at = pos + i + ${words.length};
        });
        if (at < 0) throw new Error('no such words');
        editor.view.focus();
        editor.commands.setTextSelection({ from: at - ${back}, to: at });
        return true;
      })()`);
    const type = async (tab: Cdp, text: string) => {
      for (const ch of text) await tab.send('Input.insertText', { text: ch });
    };
    const key = async (tab: Cdp, name: string, code: string, vk: number, modifiers = 0) => {
      const base = { key: name, code, windowsVirtualKeyCode: vk, modifiers };
      const text = name === 'Enter' ? { text: '\r' } : {};
      await tab.send('Input.dispatchKeyEvent', {
        type: text.text ? 'keyDown' : 'rawKeyDown',
        ...base,
        ...text,
      });
      await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    };
    const inFile = () => /<Story id="ferry">([\s\S]*)<\/Story>/.exec(readFileSync(file, 'utf8'));
    const settled = async (what: string, has: string, not?: string) => {
      await until(what, async () => {
        const now = inFile()?.[1] ?? '';
        return now.includes(has) && !(not && now.includes(not)) ? true : null;
      }).catch((err) => step(String(err)));
      return inFile()?.[1] ?? '';
    };
    const shown = async (tab: Cdp) =>
      (await tab.evaluate(
        `[...${EDITOR}.children].flatMap((b) => /^[UO]L$/.test(b.tagName) ? [...b.children].map((li) => '- ' + li.textContent) : [b.textContent])`,
      )) as string[];

    step('both pages open the editor and type');
    await tapEdit(alice, true);
    await tapEdit(bob, true);
    await caret(alice, 'hourly.');
    await caret(bob, 'quiet');
    const [mine, theirs] = [' Say a < b.', 'er now'];
    for (let i = 0; i < mine.length; i++) {
      await Promise.all([type(alice, mine[i] ?? ''), type(bob, theirs[i] ?? '')]);
    }
    await key(alice, 'Enter', 'Enter', 13);
    await type(alice, '- one');
    await key(alice, 'Enter', 'Enter', 13);
    await type(alice, 'two');
    await until('Bob’s words on Alice’s page', async () =>
      (await shown(alice)).at(-1)?.includes('er now') ? true : null,
    ).catch((err) => step(String(err)));
    const typed = await settled('the words in the file', '- two');

    step('Alice bolds a word from the menu, then takes it back');
    await caret(alice, 'hourly', 6);
    const at = (await alice.evaluate(`(() => {
      const r = ${BAR}.querySelector('[data-cmd="bold"]').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`)) as { x: number; y: number };
    for (const kind of ['mousePressed', 'mouseReleased']) {
      await alice.send('Input.dispatchMouseEvent', {
        type: kind,
        ...at,
        button: 'left',
        clickCount: 1,
      });
    }
    const bolded = await settled('the bold in the file', '**hourly**');
    await key(alice, 'z', 'KeyZ', 90, process.platform === 'darwin' ? 4 : 2);
    const undone = await settled('the undo in the file', 'hourly', '**hourly**');
    await until('the undo on Bob’s page', async () =>
      (await bob.evaluate(`!${EDITOR}.querySelector('strong') || null`)) ? true : null,
    ).catch((err) => step(String(err)));
    const lines = { alice: await shown(alice), bob: await shown(bob) };
    const whole = readFileSync(file, 'utf8');
    const around = whole.replace(inFile()?.[0] ?? '', '');

    step('Done on both');
    await tapEdit(alice, false);
    await tapEdit(bob, false);
    await until('the newest build', async () =>
      (await alice.evaluate(`window.storyBuilt.includes('two') || null`)) ? true : null,
    ).catch((err) => step(String(err)));
    const drawn = String(await alice.evaluate('window.storyBuilt'));
    const error = String(
      await alice.evaluate(
        `document.querySelector('.mdx-live-status.is-error')?.textContent ?? ''`,
      ),
    );
    const left = Number(
      await alice.evaluate(`document.querySelectorAll('.cw-rich, .cw-rich-bar').length`),
    );

    const bars: BarReading[] = [];
    for (const [w, h] of [
      [1180, 820],
      [430, 932],
    ] as const) {
      await open(alice, w, h);
      await tapEdit(alice, true);
      const top = `${EDITOR}.getBoundingClientRect().top`;
      const hidden = `(${BAR}.hidden || null)`;
      await alice.evaluate('document.activeElement.blur(); true');
      await until('the menu to go', async () => alice.evaluate(hidden));
      const was = Number(await alice.evaluate(top));
      await alice.evaluate(`${EDITOR}.focus({ preventScroll: true }); true`);
      await until('the menu', async () => alice.evaluate(`(!${BAR}.hidden) || null`));
      const read = (await alice.evaluate(`(() => {
        const r = ${BAR}.getBoundingClientRect();
        const inside = r.width > 0 && r.left >= 0 && r.top >= 0 &&
          r.right <= innerWidth && r.bottom <= innerHeight;
        return { inside, top: ${top} };
      })()`)) as { inside: boolean; top: number };
      await alice.evaluate('document.activeElement.blur(); true');
      bars.push({
        viewport: w,
        inside: read.inside,
        textMoved: Math.round(read.top - was),
        goneAfter: (await alice.evaluate(hidden)) === true,
      });
      await tapEdit(alice, false);
    }

    const inPlace: InPlaceReading[] = [];
    const conflicts: ConflictMenuReading[] = [];
    const { bindings } = handle.docStore;
    const unsaved = () => bindings.hasPendingWrite(String(made.docId));
    for (const [w, h] of [
      [1180, 820],
      [430, 932],
    ] as const) {
      await open(alice, w, h);
      await alice.evaluate('window.storyMenuIn = true');
      await tapEdit(alice, true);
      const look = async () =>
        (await alice.evaluate(`(() => {
          const bar = ${BAR}, box = document.querySelector('.story-menu').getBoundingClientRect();
          const text = ${EDITOR}.getBoundingClientRect();
          const spots = [...bar.querySelectorAll('button')].map((b) => [b, b.getBoundingClientRect()])
            .filter(([, r]) => r.width > 0);
          return {
            top: text.top,
            position: getComputedStyle(bar).position,
            shown: getComputedStyle(bar).visibility === 'visible' && getComputedStyle(bar).display !== 'none',
            whole: spots.length > 0 && spots.every(([b, r]) =>
              r.left >= box.left - 1 && r.right <= Math.min(box.right, innerWidth) + 1 &&
              r.top >= box.top - 1 && r.bottom <= Math.min(box.bottom, text.top) + 1 &&
              b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))),
            wraps: new Set(spots.map(([, r]) => Math.round(r.top))).size > 1,
          };
        })()`)) as {
          top: number;
          position: string;
          shown: boolean;
          whole: boolean;
          wraps: boolean;
        };
      const hidden = `(${BAR}.hidden || null)`;
      await alice.evaluate('document.activeElement.blur(); true');
      await until('the menu to go', async () => alice.evaluate(hidden));
      await alice.evaluate(`${EDITOR}.scrollIntoView({ block: 'center' }); true`);
      const before = await look();
      await alice.evaluate(`${EDITOR}.focus({ preventScroll: true }); true`);
      await until('the menu', async () => alice.evaluate(`(!${BAR}.hidden) || null`));
      const during = await look();
      await alice.evaluate('document.activeElement.blur(); true');
      await until('the menu to go again', async () => alice.evaluate(hidden));
      const after = await look();
      inPlace.push({
        viewport: w,
        position: during.position,
        textMoved: [Math.round(during.top - before.top), Math.round(after.top - during.top)],
        shown: [before.shown, during.shown, after.shown],
        whole: during.whole,
        wraps: during.wraps,
      });
      step(`the file changes at ${w}`);
      conflicts.push(await conflictOverMenu(alice, w, file, unsaved, until));
      await tapEdit(alice, false);
    }
    alice.close();
    bob.close();
    const reading: RichTextReading = {
      typed,
      bolded,
      undone,
      ...lines,
      around,
      built: drawn,
      error,
      left,
      bars,
      inPlace,
      conflicts,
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
