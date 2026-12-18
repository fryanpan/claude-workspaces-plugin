/**
 * `idle()` against real pages: it waits for what a fixed sleep of the same
 * length would have seen, stops early when nothing is left, and never runs
 * past that length. Which of the two it was is its answer, so no case here
 * reads a clock.
 */
import type { ChildProcess } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CALM_FRAMES, idle, watchIdle } from './browser-idle.ts';
import { chromeForSuite } from './browser-tests.ts';
import { Cdp, launchChrome, pageSocketUrl, stopBrowser } from './headless-chrome.ts';
import { STARTUP_TIMEOUT_MS, chromeLaunchArgs } from './ui-shot-lib.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const PAGE = `data:text/html,${encodeURIComponent(`<!doctype html>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>#card{width:100px;height:40px;opacity:1;transition:opacity 120ms linear}#card.off{opacity:0}</style>
<button id="go" style="width:200px;height:80px">Harborlight</button><div id="card">Riverbend</div>
<script>window.said = []; go.addEventListener('click', () => said.push('click'));</script>`)}`;

describe.skipIf(CHROME === null)('waiting for a page to go idle', () => {
  let browser: { proc: ChildProcess; profile: string } | undefined;
  let cdp: Cdp;

  beforeAll(async () => {
    const b = await launchChrome(
      CHROME ?? '',
      (profile) => chromeLaunchArgs({ width: 430, height: 932 }, profile),
      STARTUP_TIMEOUT_MS,
      `idle${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    await watchIdle(cdp);
    const loaded = cdp.once('Page.loadEventFired');
    await cdp.send('Page.navigate', { url: PAGE });
    await loaded;
  }, 60_000);

  afterAll(async () => {
    cdp?.close();
    if (browser) await stopBrowser(browser.proc, browser.profile);
  });

  it('stops at once on a page with nothing left to do', async () => {
    expect(await idle(cdp, 20_000)).toBe('idle');
  }, 15_000);

  it('waits for a timer due inside the window, and for the one that timer starts', async () => {
    await cdp.evaluate(
      `setTimeout(() => setTimeout(() => said.push('second'), 150), 150); said.length = 0`,
    );
    expect(await idle(cdp, 20_000)).toBe('idle');
    expect(await cdp.evaluate('said')).toEqual(['second']);
  }, 60_000);

  it('does not wait for a timer the same sleep would not have seen', async () => {
    await cdp.evaluate(`said.length = 0; window.late = setTimeout(() => said.push('late'), 60000)`);
    expect(await idle(cdp, 20_000)).toBe('idle');
    expect(await cdp.evaluate('clearTimeout(late), said')).toEqual([]);
  }, 60_000);

  it('waits for an interval due inside the window, however long its gap', async () => {
    // 600ms into a 1000ms gap: due in 400, inside a window of 500.
    await cdp.evaluate(`said.length = 0; window.beat = setInterval(() => said.push('beat'), 1000);
      new Promise((r) => setTimeout(r, 600))`);
    await idle(cdp, 500);
    expect(await cdp.evaluate('clearInterval(beat), said')).toContain('beat');
  }, 60_000);

  it('waits for a transition to finish', async () => {
    await cdp.evaluate(`card.className = 'off'`);
    expect(await idle(cdp, 20_000)).toBe('idle');
    expect(await cdp.evaluate('getComputedStyle(card).opacity')).toBe('0');
  }, 60_000);

  it('waits for the click a lifted finger is owed', async () => {
    await cdp.evaluate('said.length = 0');
    const touchPoints = [{ x: 60, y: 40 }];
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    expect(await idle(cdp, 20_000)).toBe('idle');
    expect(await cdp.evaluate('said')).toEqual(['click']);
  }, 60_000);

  it('gives a page that never goes quiet the whole window', async () => {
    await cdp.evaluate('window.beat = setInterval(() => {}, 20)');
    expect(await idle(cdp, 400)).toBe('at most');
    await cdp.evaluate('clearInterval(beat)');
    expect(await idle(cdp, 20_000)).toBe('idle');
  }, 60_000);

  it('says so when nobody installed it', async () => {
    expect(CALM_FRAMES).toBeGreaterThan(1);
    await cdp.evaluate('window.kept = __cwIdle; window.__cwIdle = async () => undefined');
    await expect(idle(cdp, 50)).rejects.toThrow('watchIdle');
    await cdp.evaluate('window.__cwIdle = kept');
  });
});
