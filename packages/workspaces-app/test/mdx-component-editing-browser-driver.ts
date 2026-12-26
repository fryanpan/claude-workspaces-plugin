#!/usr/bin/env bun
/**
 * A component that edits its own tag, on two open doc pages in headless
 * Chromium against a real server and the real doc bundle.
 *
 * The component takes over the block's Edit button and opens a text box over
 * its words. Two pages open it and type into it turn by turn, key by key; the
 * driver reads what each page and the file on disk end with, how often each
 * page drew the component, and what one page's undo leaves. The file is then
 * changed on disk under an open box and under the doc's own editor
 * (`mdx-component-follow-browser-phase.ts`), and last the tag is taken out of
 * it. It reads the pencil and microphone in the page's corner before, during
 * and after an edit, at 1180x820 and at 430 wide.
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
import {
  ALICE,
  BOB,
  DOC,
  PLAIN,
  STEPS,
  STORY,
  WATCH_BOX,
  WORDS,
} from './mdx-component-editing-story.ts';
import { type FollowReading, followPhase } from './mdx-component-follow-browser-phase.ts';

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
  /** What could have cost either page a key as both typed. */
  lost: [string[], string[]];
  /** How often each page drew the component while both typed. */
  drawsWhileEditing: [number, number];
  /** The words on both pages once Alice undid everything Alice typed. */
  aliceUndone: string;
  bobAfterUndo: string;
  /** The words built into the component that mounted on Alice's page after Done. */
  drawnAfterDone: string;
  /** The file changed on disk, in the tag and around it, under Alice's box. */
  changed: {
    draws: number;
    /** The box is the one that was open, still shown and still typed into. */
    sameBox: boolean;
    focused: boolean;
    /** The box's words once Alice typed one more key, then the whole file. */
    box: string;
    file: string;
    /** The words after Alice's undo. */
    undone: string;
  };
  /** The tag taken out of the file while Alice's box is open. */
  gone: {
    cleanups: number;
    boxes: number;
    canWrite: boolean;
    edit: unknown;
    file: string;
  };
  /** The file changed under the doc's own editor. */
  follow: FollowReading;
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
    writeFileSync(join(repo, 'parts', 'steps.tsx'), STEPS);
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
    // The doc's editor takes the focus a frame later. Left to a slow page, that
    // comes after the next step's box has it, and takes that box's keys.
    await until('the focus in the source', async () =>
      alice.evaluate(`document.activeElement?.matches('#editor .ProseMirror') || null`),
    );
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
    for (const tab of [alice, bob]) await tab.evaluate(WATCH_BOX);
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
    const lostOn = async (tab: Cdp) => (await tab.evaluate('window.storyLost')) as string[];
    const typed = {
      alice: await words(alice),
      bob: await words(bob),
      disk: onDisk(),
      lost: [await lostOn(alice), await lostOn(bob)] as [string[], string[]],
    };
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

    step('the file changes on disk under Alice’s open box');
    const read = () => readFileSync(file, 'utf8');
    const inBox = async () =>
      String(await alice.evaluate(`document.querySelector('.story-box')?.value`));
    await until('the undo in the file', async () => (onDisk().length === left ? true : null));
    await tapEdit(alice);
    await caret(alice, left);
    await alice.evaluate(`window.openBox = document.querySelector('.story-box'); true`);
    const drewOpen = await draws(alice);
    writeFileSync(
      file,
      read()
        .replace('The ferry log.', 'The new log.\n\nTwo boats now.')
        .replace('<Story id="ferry">', '<Story id="ferry" pace={2}>')
        .replace('Riverbend notes below.', 'Saltmarsh notes below.'),
    );
    await until('the change in the tag', async () =>
      alice.evaluate(`window.storySource.text().includes('pace={2}') || null`),
    ).catch((err) => step(String(err)));
    await until('the paragraph below', async () =>
      alice.evaluate(
        `document.querySelector('#editor .ProseMirror').textContent.includes('Saltmarsh notes') || null`,
      ),
    ).catch((err) => step(String(err)));
    const box = (await alice.evaluate(`(() => {
      const now = document.querySelector('.story-box');
      return {
        sameBox: now === window.openBox && now.isConnected && !now.hidden,
        focused: document.activeElement === now,
      };
    })()`)) as { sameBox: boolean; focused: boolean };
    await alice.send('Input.insertText', { text: '!' });
    await until('the next key in the file', async () =>
      read().includes('agrees.!</Story>') ? true : null,
    ).catch((err) => step(String(err)));
    const changed: EditingReading['changed'] = {
      draws: (await draws(alice)) - drewOpen,
      ...box,
      box: await inBox(),
      file: read(),
      undone: '',
    };
    await alice.evaluate('window.storySource.undo(); true');
    changed.undone = await words(alice);
    await tapEdit(alice);

    await until('Alice’s undo in the file', async () =>
      read().includes('agrees.</Story>') ? true : null,
    );
    const follow = await followPhase({ alice, bob, file }, until, step);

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

    step('the tag is taken out of the file under Alice’s open box');
    await tapEdit(alice);
    await until('Alice’s undo in the file', async () =>
      read().includes('agrees.</Story>') ? true : null,
    ).catch((err) => step(String(err)));
    writeFileSync(file, read().replace(/<Story [^\n]*<\/Story>\n\n/, ''));
    await until('the component to go', async () =>
      alice.evaluate(`!document.querySelector('.story-box') || null`),
    ).catch((err) => step(String(err)));
    const gone = (await alice.evaluate(`({
      cleanups: window.storyCleanups ?? 0,
      boxes: document.querySelectorAll('.story-box').length,
      canWrite: window.storySource.canWrite,
      edit: window.storySource.edit([{ from: 0, to: 0, insert: 'x' }]),
    })`)) as Omit<EditingReading['gone'], 'file'>;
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
      changed,
      gone: { ...gone, file: read() },
      follow,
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
