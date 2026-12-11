// @vitest-environment node
/**
 * Footnotes on a plain static page, in a real browser: the package is packed
 * into its tarball and installed into a fresh folder, and a hand-written HTML
 * page with no bundler imports `lib/footnotes.js` from `node_modules`.
 *
 * At 1180x820 an article with room beside it shows its notes as one-line
 * captions in the margin, each joined to its marker by a line, and opens one
 * at a time. At 430, and at 1180 in a page whose text fills the window, a
 * marker opens its note in a popover and nothing in the text moves. With no
 * script the page is the plain footnotes it was written as.
 *
 * The page's own stylesheet is the kind a site has (its own paragraph size,
 * link colour and raised `sup`), so a note that took those on would show.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import { type MapPage, mapPage, serveDir, until } from './map-page-harness.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const SUITE_MS = 180_000;
const CASE_MS = 60_000;

const LONG =
  'the count of walkers at the north gate, taken twice a term and compared with enrolment';

const page_ = (style: string) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Harborlight</title>
    <style>
      body { margin: 0 14px; font: 18px/1.6 Georgia, serif; }
      .post p { font-size: 18px; margin: 0 0 24px; }
      .post a { color: rgb(200, 0, 0); }
      sup { position: relative; top: -0.5em; font-size: 75%; }
      ${style}
    </style>
  </head>
  <body>
    <article class="post">
      <h1>Harborlight walking audit</h1>
      <p id="one">Harborlight counted its walkers.<sup class="fn"><a href="#fn-a" id="fnref-a">1</a></sup>
        Riverbend did so a year later.<sup class="fn"><a href="#fn-b" id="fnref-b">2</a></sup></p>
      <p id="two">Saltmarsh never did.<sup class="fn"><a href="#fn-c" id="fnref-c">3</a></sup></p>
      <figure style="margin: 0; width: 1000px; max-width: 80vw; height: 90px; background: #eee"></figure>
      <p id="three">Each said so again.<sup class="fn"><a href="#fn-a" id="fnref-a-2">1</a></sup></p>
      <p style="height: 1200px">The rest.</p>
      <h2>References</h2>
      <ol class="fn-list">
        <li id="fn-a"><p>Harborlight, <a href="https://example.org/a">annual report</a>, ${LONG}.</p>
          <p>A second paragraph. <code>[primary — read 2026-09-30]</code></p>
          <a href="#fnref-a" aria-label="Back to text">↩</a></li>
        <li id="fn-b">Riverbend wrote &lt;img src=x onerror="window.broke=1"&gt;, ${LONG}. <a href="#fnref-b" aria-label="Back to text">↩</a></li>
        <li id="fn-c">Unconfirmed: Saltmarsh, ${LONG}. <a href="#fnref-c" aria-label="Back to text">↩</a></li>
      </ol>
    </article>
    <script type="module">
      import { mountFootnotes } from './node_modules/@claude-workspaces/components/lib/footnotes.js';
      window.unmount = mountFootnotes();
      mountFootnotes();
    </script>
  </body>
</html>
`;

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

interface Reading {
  captions: Array<Box & { n: string; text: string; number: string; open: boolean; size: string }>;
  /** Each caption's leader, in window coordinates. */
  leaders: Array<{ x1: number; y1: number; x2: number; y2: number; dash: string }>;
  /** Where each caption's first marker's line has its baseline. */
  baselines: number[];
  expanded: string[];
  pop: (Box & { number: string; text: string; links: number }) | null;
  /** The end of the text column, the paragraph tops, and the page. */
  textRight: number;
  figure: Box;
  blocks: number[];
  scrollY: number;
  view: { width: number; height: number; scrollWidth: number };
  listShown: boolean;
  broke: boolean;
}

const READ = `JSON.stringify((() => {
  const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; };
  const shown = (el) => el.getClientRects().length > 0;
  const number = (el) => getComputedStyle(el, '::before').content;
  const captions = [...document.querySelectorAll('.cw-fn-note')].filter(shown);
  const marks = [...document.querySelectorAll('sup.fn > a')];
  const pop = document.querySelector('.cw-fn-pop:popover-open');
  const list = document.querySelector('ol.fn-list');
  return {
    captions: captions.map((el) => ({ ...box(el), n: el.dataset.cwFnN, text: el.textContent, number: number(el), open: el.classList.contains('cw-fn-note-open'), size: getComputedStyle(el.querySelector('p') ?? el).fontSize })),
    leaders: [...document.querySelectorAll('.cw-leader-fn, .cw-leader-fn-unsure')].filter(shown).map((l) => {
      const m = l.getScreenCTM();
      const at = (x, y) => new DOMPoint(x, y).matrixTransform(m);
      const a = at(l.x1.baseVal.value, l.y1.baseVal.value), b = at(l.x2.baseVal.value, l.y2.baseVal.value);
      return { x1: a.x, y1: a.y, x2: b.x, y2: b.y, dash: getComputedStyle(l).strokeDasharray };
    }),
    baselines: captions.map((el) => marks.find((m) => m.textContent === el.dataset.cwFnN).parentElement.getBoundingClientRect().top),
    expanded: marks.filter((m) => m.getAttribute('aria-expanded') === 'true').map((m) => m.id),
    pop: pop && { ...box(pop), number: number(pop), text: pop.textContent, links: pop.querySelectorAll('a').length },
    textRight: document.querySelector('article').getBoundingClientRect().right,
    figure: box(document.querySelector('figure')),
    blocks: [...document.querySelectorAll('article > p, article > figure')].map((el) => el.getBoundingClientRect().top + scrollY),
    scrollY, view: { width: document.documentElement.clientWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth },
    listShown: list.checkVisibility(),
    broke: 'broke' in window,
  };
})())`;

let dir = '';
let site: Awaited<ReturnType<typeof serveDir>> | undefined;
let page: MapPage;

const read = async () => JSON.parse(String(await page.cdp.evaluate(READ))) as Reading;

/** The page settled in a state, as a reader would see it. */
const when = (what: string, ok: (r: Reading) => boolean): Promise<Reading> =>
  until(what, async () => {
    const r = await read();
    return ok(r) ? r : null;
  });

const open = async (path: string, width: number, height: number) => {
  await page.open(`${site?.origin}/${path}`, width, height);
  await until('the page was upgraded', async () =>
    (await page.cdp.evaluate(`typeof window.unmount === 'function' || null`)) ? true : null,
  );
};

const press = async (x: number, y: number, modifiers = 0) => {
  const at = { x, y, button: 'left', clickCount: 1, modifiers };
  await page.cdp.send('Input.dispatchMouseEvent', { ...at, type: 'mousePressed' });
  await page.cdp.send('Input.dispatchMouseEvent', { ...at, type: 'mouseReleased' });
};

/** A real press on the middle of `selector`. */
const click = async (selector: string) => {
  const at = JSON.parse(
    String(
      await page.cdp.evaluate(`JSON.stringify((() => {
        const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
        return { x: r.left + Math.min(r.width / 2, 30), y: (r.top + r.bottom) / 2 };
      })())`),
    ),
  ) as { x: number; y: number };
  await press(at.x, at.y);
};

const key = async (name: string) => {
  const text = name === 'Enter' ? '\r' : undefined;
  const windowsVirtualKeyCode = name === 'Enter' ? 13 : 27;
  const at = { key: name, code: name, windowsVirtualKeyCode };
  await page.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...at, text });
  await page.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...at });
};

const openCaptions = (r: Reading) => r.captions.filter((c) => c.open).map((c) => c.n);
const tall = (b: Box) => b.bottom - b.top;

describe.skipIf(CHROME === null)('footnotes on a static page from the packed tarball', () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'components-footnotes-'));
    const packed = spawnSync('bun', [join(import.meta.dirname, '..', 'scripts', 'pack.ts'), dir], {
      encoding: 'utf8',
      timeout: 90_000,
    });
    if (packed.status !== 0) throw new Error(`pack failed:\n${packed.stderr}`);
    const tarball = packed.stdout.trim().split('\n').at(-1) ?? '';
    const root = join(dir, 'site');
    mkdirSync(root);
    copyFileSync(tarball, join(root, basename(tarball)));
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'harborlight-site',
        private: true,
        dependencies: { '@claude-workspaces/components': `file:./${basename(tarball)}` },
      }),
    );
    const install = spawnSync('bun', ['install', '--ignore-scripts'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 60_000,
    });
    if (install.status !== 0) throw new Error(`install failed:\n${install.stderr}`);
    writeFileSync(join(root, 'column.html'), page_('.post { max-width: 720px; margin: 0 auto; }'));
    writeFileSync(join(root, 'full.html'), page_(''));
    site = await serveDir(root);
    page = await mapPage(CHROME as string, site.origin, 'components-footnotes');
  }, SUITE_MS);

  afterAll(async () => {
    await page?.close();
    await site?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it(
    'shows one-line captions in the right margin at 1180x820, joined to their lines',
    async () => {
      await open('column.html', 1180, 820);
      const r = await when('captions', (p) => p.captions.length === 3);

      expect(r.captions.map((c) => c.n)).toEqual(['1', '2', '3']);
      expect(r.captions.map((c) => c.number)).toEqual(['"1"', '"2"', '"3"']);
      for (const c of r.captions) {
        expect(tall(c)).toBeLessThan(20);
        expect(c.left).toBeGreaterThan(r.textRight);
        expect(c.right).toBeLessThanOrEqual(r.view.width);
        // The site's own paragraph size stays out of a note.
        expect(c.size).toBe('12px');
        // Its link back to the text is the list's alone.
        expect(c.text).not.toContain('↩');
      }
      // Two notes on neighbouring lines stack rather than overlap.
      for (const [i, c] of r.captions.entries()) {
        const next = r.captions[i + 1];
        if (next) expect(next.top).toBeGreaterThanOrEqual(c.bottom);
      }
      expect(r.leaders).toHaveLength(3);
      for (const [i, l] of r.leaders.entries()) {
        const c = r.captions[i] as Box;
        expect(Math.abs(l.x1 - r.textRight)).toBeLessThan(2);
        expect(Math.abs(l.y1 - (r.baselines[i] as number))).toBeLessThan(2);
        expect(Math.abs(l.x2 - c.left)).toBeLessThan(2);
        expect(l.y2).toBeGreaterThan(c.top);
        expect(l.y2).toBeLessThan(c.bottom);
      }
      // A note that says it is unconfirmed has a dotted line, as on a board.
      expect(r.leaders.map((l) => l.dash !== 'none')).toEqual([false, false, true]);
      expect(r.view.scrollWidth).toBe(r.view.width);
      expect(r.pop).toBeNull();
      // The list at the end is folded, and the words of a note ran nothing.
      expect(r.listShown).toBe(false);
      expect(r.broke).toBe(false);
      expect(r.captions[1]?.text).toContain('<img src=x');
      expect(page.stray).toEqual([]);
      // The styles it added carry no comment to the site's readers.
      const css = String(
        await page.cdp.evaluate(
          `document.querySelector('style[data-cw-components-footnotes]').textContent`,
        ),
      );
      expect(css).toContain('.cw-fn-note');
      expect(css).not.toContain('/*');
    },
    CASE_MS,
  );

  it(
    'opens one margin note at a time, and closes it',
    async () => {
      await open('column.html', 1180, 820);
      const rest = await when('captions', (p) => p.captions.length === 3);

      await click('#fnref-a');
      const first = await when('note 1 open', (p) => openCaptions(p).join() === '1');
      expect(tall(first.captions[0] as Box)).toBeGreaterThan(40);
      // Every marker that names the note says it is open.
      expect(first.expanded).toEqual(['fnref-a', 'fnref-a-2']);
      // Its neighbour makes room, and the text has not moved.
      expect(first.captions[1]?.top).toBeGreaterThanOrEqual(first.captions[0]?.bottom ?? 0);
      expect(first.blocks).toEqual(rest.blocks);
      expect(first.scrollY).toBe(rest.scrollY);
      // The figure reaches into the margin, and no note lies over it.
      expect(first.figure.right).toBeGreaterThan(first.captions[0]?.left ?? 0);
      for (const c of first.captions) {
        expect(c.top >= first.figure.bottom || c.bottom <= first.figure.top).toBe(true);
      }

      await click('.cw-fn-note[data-cw-fn-n="2"]');
      const second = await when('note 2 open', (p) => openCaptions(p).join() === '2');
      expect(tall(second.captions[0] as Box)).toBeLessThan(20);

      await key('Escape');
      await when('Escape closed it', (p) => openCaptions(p).length === 0);

      // The keyboard opens a note from its marker.
      await page.cdp.evaluate(`document.querySelector('#fnref-c').focus()`);
      await key('Enter');
      await when('Enter opened note 3', (p) => openCaptions(p).join() === '3');
      await click('#one');
      const closed = await when('a tap in the text closed it', (p) => openCaptions(p).length === 0);
      expect(closed.captions.map((c) => c.top)).toEqual(rest.captions.map((c) => c.top));
      expect(closed.expanded).toEqual([]);
    },
    CASE_MS,
  );

  for (const {
    name,
    file,
    size: [width, height],
  } of [
    { name: 'at 430', file: 'column.html', size: [430, 932] },
    { name: 'at 1180 with no margin', file: 'full.html', size: [1180, 820] },
  ] satisfies Array<{ name: string; file: string; size: [number, number] }>) {
    it(
      `opens a note in a popover ${name}`,
      async () => {
        await open(file, width, height);
        const rest = await read();
        expect(rest.captions).toEqual([]);
        expect(rest.leaders).toEqual([]);
        expect(rest.pop).toBeNull();
        expect(rest.view.scrollWidth).toBe(rest.view.width);

        await click('#fnref-a');
        const one = await when('note 1 in a popover', (p) => p.pop !== null);
        expect(one.pop?.number).toBe('"1"');
        expect(one.pop?.text).toContain('Harborlight, annual report');
        expect(one.pop?.links).toBe(1);
        expect(one.expanded).toEqual(['fnref-a']);
        expect(one.pop?.left).toBeGreaterThanOrEqual(0);
        expect(one.pop?.right).toBeLessThanOrEqual(one.view.width);
        expect(one.pop?.bottom).toBeLessThanOrEqual(one.view.height);
        // Under the paragraph, so the words it is about stay in view.
        expect(one.pop?.top).toBeGreaterThan(one.blocks[0] ?? 0);
        // Nothing in the text moved.
        expect(one.blocks).toEqual(rest.blocks);
        expect(one.scrollY).toBe(rest.scrollY);

        // Its own marker closes it.
        await click('#fnref-a');
        await when('a second tap closed it', (p) => p.pop === null && p.expanded.length === 0);

        // Another marker's note takes its place.
        await click('#fnref-c');
        await when('note 3 in a popover', (p) => p.pop?.number === '"3"');
        await click('#fnref-b');
        const two = await when('note 2 in a popover', (p) => p.pop?.number === '"2"');
        expect(two.expanded).toEqual(['fnref-b']);

        await key('Escape');
        await when('Escape closed it', (p) => p.pop === null && p.expanded.length === 0);

        await page.cdp.evaluate(`document.querySelector('#fnref-b').focus()`);
        await key('Enter');
        await when('Enter opened note 2', (p) => p.pop?.number === '"2"');
        await key('Enter');
        await when('Enter closed it', (p) => p.pop === null);

        await click('#fnref-b');
        await when('note 2 again', (p) => p.pop !== null);
        await press(5, height - 5);
        const last = await when('a tap elsewhere closed it', (p) => p.pop === null);
        expect(last.broke).toBe(false);
      },
      CASE_MS,
    );
  }

  it(
    'moves an open page between the margin and the popover as it is resized',
    async () => {
      await open('column.html', 430, 932);
      await click('#fnref-a');
      await when('a popover', (p) => p.pop !== null);
      const size = (width: number) =>
        page.cdp.send('Emulation.setDeviceMetricsOverride', {
          width,
          height: 820,
          deviceScaleFactor: 1,
          mobile: false,
        });
      await size(1180);
      await when('the margin instead', (p) => p.pop === null && p.captions.length === 3);
      await click('#fnref-a');
      await when('note 1 open', (p) => openCaptions(p).join() === '1');
      await size(430);
      const narrow = await when('no margin', (p) => p.captions.length === 0);
      expect(narrow.expanded).toEqual([]);
    },
    CASE_MS,
  );

  it(
    'leaves the page as plain footnotes with no script, and after its cleanup',
    async () => {
      const plain = `JSON.stringify({
        list: document.querySelector('ol.fn-list').checkVisibility(),
        note: document.querySelector('#fn-b').innerText.slice(0, 9),
        href: document.querySelector('#fnref-b').getAttribute('href'),
        size: getComputedStyle(document.querySelector('#fnref-b')).fontSize,
        upgraded: document.querySelectorAll('[class*=cw-fn]').length,
      })`;
      await page.cdp.send('Emulation.setScriptExecutionDisabled', { value: true });
      await page.open(`${site?.origin}/column.html`, 1180, 820);
      const noScript = JSON.parse(String(await page.cdp.evaluate(plain)));
      await page.cdp.send('Emulation.setScriptExecutionDisabled', { value: false });
      expect(noScript).toEqual({
        list: true,
        note: 'Riverbend',
        href: '#fn-b',
        size: '13.5px',
        upgraded: 0,
      });

      await open('column.html', 1180, 820);
      await when('captions', (p) => p.captions.length === 3);
      await page.cdp.evaluate('window.unmount()');
      expect(JSON.parse(String(await page.cdp.evaluate(plain)))).toEqual(noScript);
    },
    CASE_MS,
  );
});
