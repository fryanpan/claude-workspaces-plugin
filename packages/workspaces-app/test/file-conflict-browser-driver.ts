#!/usr/bin/env bun
/**
 * A person types in a doc while its file changes, in headless Chromium
 * against a real server and the real doc bundle, at 1180x820 and 430x932.
 *
 * The doc keeps the typed words and writes them over the file, and the page
 * says so. For each size, once with the caret in the middle of the page and
 * once on its last visible line: the driver types, changes the file while the
 * typed words are still waiting to be written, waits for the notice, types
 * on, dismisses it, and types again.
 *
 * Spawned by `file-conflict-browser.test.ts`, which reads the JSON it prints.
 * `CW_BROWSER_SHOTS=<dir>` also writes a screenshot of each notice.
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
import type { ConflictReading, TypingSpot } from './file-conflict-browser-reading.ts';

const LINES = Array.from({ length: 40 }, (_, i) => `Harborlight line ${i + 1}.`);
const DOC = `# Riverbend ferry notes\n\n${LINES.join('\n\n')}\n`;
const NOTICE = '.file-conflict';

const step = (what: string): void => {
  process.stderr.write(`[file-conflict-driver] ${what}\n`);
};

async function until<T>(what: string, read: () => Promise<T | null> | T | null): Promise<T> {
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    const v = await read();
    if (v !== null && v !== undefined && v !== false) return v;
    await sleep(50);
  }
  throw new Error(`never happened: ${what}`);
}

let browser: { proc: ChildProcess; profile: string } | undefined;

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'file-conflict-'));
  const shots = process.env.CW_BROWSER_SHOTS;
  if (shots) mkdirSync(shots, { recursive: true });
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
    const server = createServer({
      port: 0,
      dataDir: join(dir, 'data'),
      markdownAppDistDir: appDist,
      requireSignInToWrite: false,
    });
    handle = server;
    const base = `http://127.0.0.1:${server.port}`;
    const post = async (path: string, payload: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
      return (await res.json()) as Record<string, unknown>;
    };
    const file = join(dir, 'ferry-notes.md');
    writeFileSync(file, DOC);
    const ws = (
      (await post('/workspaces', { name: 'Harborlight' })) as { workspace: { id: string } }
    ).workspace.id;
    const docId = String(
      (
        await post(`/workspaces/${ws}/docs`, {
          docId: 'ferry-notes',
          type: 'markdown',
          sourceUrl: file,
        })
      ).docId,
    );

    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width: 1180, height: 820 }, profile),
      STARTUP_TIMEOUT_MS,
      `file-conflict-${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `try { localStorage.setItem('feedback-user-name', 'Alice'); } catch {}`,
    });
    const type = (text: string) => cdp.send('Input.insertText', { text });
    const noticeUp = async () =>
      Boolean(await cdp.evaluate(`!!document.querySelector('${NOTICE}')`));
    /** Where the line being typed, the caret and the scroller are. */
    const spot = async (): Promise<TypingSpot> =>
      (await cdp.evaluate(`(() => {
        const s = getSelection();
        const at = s.focusNode;
        const line = (at instanceof Element ? at : at?.parentElement)?.closest('p');
        return {
          top: line?.getBoundingClientRect().top ?? -1,
          scroll: document.getElementById('editor').scrollTop,
          offset: s.focusOffset,
          inEditor: !!document.activeElement?.closest('#editor .ProseMirror'),
        };
      })()`)) as TypingSpot;

    const conflict = async (
      width: number,
      height: number,
      caretIn: 'middle' | 'bottom',
    ): Promise<ConflictReading> => {
      const tag = `${caretIn}-${width}`;
      step(tag);
      await cdp.evaluate(`(() => {
        const pane = document.getElementById('editor').getBoundingClientRect();
        const floor = Math.min(pane.bottom, innerHeight);
        const seen = [...document.querySelectorAll('#editor .ProseMirror p')].filter((p) => {
          const r = p.getBoundingClientRect();
          return r.top > pane.top + 8 && r.bottom < floor - 8;
        });
        const p = ${caretIn === 'bottom' ? 'seen.at(-1)' : 'seen[Math.floor(seen.length / 2)]'};
        document.querySelector('#editor .ProseMirror').focus({ preventScroll: true });
        const r = document.createRange();
        r.selectNodeContents(p);
        r.collapse(false);
        const s = getSelection();
        s.removeAllRanges();
        s.addRange(r);
      })()`);
      // A first key, saved, so what follows is typing and not the first tap.
      await type(` ${tag}`);
      await until('the first words in the file', () =>
        readFileSync(file, 'utf8').includes(tag) ? true : null,
      );
      const { bindings } = server.docStore;
      await until('nothing waiting to be written', () =>
        bindings.hasPendingWrite(docId) ? null : true,
      );
      const upBefore = await noticeUp();

      // One key the file does not have yet, then the file changes before the
      // server writes it: checked and written in one turn, so no write lands
      // in between. A slow runner that lost the window types another key.
      const other = `Saltmarsh version ${tag}`;
      const before = await until('a key waiting to be written', async () => {
        await type('x');
        const read = await spot();
        const landed = readFileSync(file, 'utf8');
        if (!bindings.hasPendingWrite(docId)) return null;
        writeFileSync(file, `${landed}\n${other}\n`);
        return read;
      });
      await until('the notice', async () => ((await noticeUp()) ? true : null));
      const after = await spot();
      const seen = (await cdp.evaluate(`(() => {
        const bar = document.querySelector('${NOTICE}');
        const n = bar.getBoundingClientRect();
        const at = getSelection().focusNode;
        const line = (at instanceof Element ? at : at.parentElement).closest('p');
        const l = line.getBoundingClientRect();
        return {
          words: [...bar.childNodes].filter((c) => c.nodeName !== 'BUTTON')
            .map((c) => c.textContent).join(''),
          coversLine: n.top < l.bottom && l.top < n.bottom,
          inWindow: n.left >= 0 && n.top >= 0 && n.right <= innerWidth && n.bottom <= innerHeight,
        };
      })()`)) as {
        words: string;
        coversLine: boolean;
        inWindow: boolean;
      };
      if (shots) {
        const png = (await cdp.send('Page.captureScreenshot', { format: 'png' })) as {
          data: string;
        };
        writeFileSync(
          join(shots, `file-conflict-${width}x${height}-${caretIn}.png`),
          Buffer.from(png.data, 'base64'),
        );
      }
      const has = async (text: string) =>
        Boolean(
          await cdp.evaluate(
            `document.querySelector('#editor .ProseMirror').textContent.includes(${JSON.stringify(text)})`,
          ),
        );
      await type(`-on-${tag}`);
      const typedOn = await has(`x-on-${tag}`);

      // Put the caret on a line that lies under the notice, then back.
      const movedUnder = Boolean(
        await cdp.evaluate(`(() => {
          const n = document.querySelector('${NOTICE}').getBoundingClientRect();
          const under = [...document.querySelectorAll('#editor .ProseMirror :is(h1, p)')].find((p) => {
            const r = p.getBoundingClientRect();
            return r.bottom > n.top && r.top < n.bottom;
          });
          const s = getSelection();
          window.__back = [s.focusNode, s.focusOffset];
          if (under) s.collapse(under.firstChild, 1);
          return !!under;
        })()`),
      );
      const overLine = `(() => {
        const n = document.querySelector('${NOTICE}').getBoundingClientRect();
        const l = getSelection().focusNode.parentElement.closest('h1, p').getBoundingClientRect();
        return n.top < l.bottom && l.top < n.bottom;
      })()`;
      const coversNextLine = await until('the notice off that line', async () =>
        (await cdp.evaluate(overLine)) ? null : 'clear',
      ).then(
        () => false,
        () => true,
      );
      await cdp.evaluate('getSelection().collapse(...window.__back)');
      // Where its button is, once the page has heard of the caret's move.
      const x = await until('the notice to stay put', async () => {
        const at = () =>
          cdp.evaluate(`(() => {
            const r = document.querySelector('${NOTICE} button').getBoundingClientRect();
            return [r.left + r.width / 2, r.top + r.height / 2];
          })()`) as Promise<[number, number]>;
        const first = await at();
        await sleep(100);
        const next = await at();
        return first[1] === next[1] ? { x: next[0], y: next[1] } : null;
      });
      for (const kind of ['mousePressed', 'mouseReleased']) {
        await cdp.send('Input.dispatchMouseEvent', {
          type: kind,
          ...x,
          button: 'left',
          clickCount: 1,
        });
      }
      const dismissed = !(await noticeUp());
      await type(`-after-${tag}`);
      const typedAfterDismiss = await has(`x-on-${tag}-after-${tag}`);
      const saved = await until('the typed words in the file', () => {
        const f = readFileSync(file, 'utf8');
        return f.includes(`-after-${tag}`) ? f : null;
      });
      return {
        width,
        caretIn,
        words: seen.words,
        before: upBefore,
        still: { before, after },
        coversLine: seen.coversLine,
        coversNextLine,
        movedUnder,
        inWindow: seen.inWindow,
        typedOn,
        dismissed,
        typedAfterDismiss,
        fileKeptEdit: saved.includes(`x-on-${tag}-after-${tag}`) && !saved.includes(other),
      };
    };

    const readings: ConflictReading[] = [];
    for (const [width, height] of [
      [1180, 820],
      [430, 932],
    ] as const) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: width <= 1100,
      });
      const loaded = cdp.once('Page.loadEventFired');
      await cdp.send('Page.navigate', { url: `${base}/workspaces/${ws}/docs/${docId}` });
      await loaded;
      await until('the doc, saved and editable', async () =>
        (await cdp.evaluate(`(() => {
          const pm = document.querySelector('#editor .ProseMirror');
          return pm?.getAttribute('contenteditable') === 'true' &&
            pm.textContent.includes('Harborlight line 40') &&
            (document.getElementById('save-state')?.textContent ?? '').includes('saved');
        })()`))
          ? true
          : null,
      );
      readings.push(await conflict(width, height, 'middle'));
      readings.push(await conflict(width, height, 'bottom'));
    }
    cdp.close();
    process.stdout.write(`\n${JSON.stringify(readings)}\n`);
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
