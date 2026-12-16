/**
 * A page an attachment opens gets a window of its own, and every link from a
 * mock or an app to the board still arrives, as an ordinary tab.
 *
 * `host-window-driver.ts` opens the pages from a real board server in headless
 * Chromium. The headers themselves are `packages/server/test/host-window.test.ts`.
 *
 * audit: no-text — the driver reads a running page and server; nothing here
 * reads a source file, a bundle or a stylesheet.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
// Types only: importing a value would run the driver in this process.
import type { HostWindowReading } from './host-window-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const DRIVER = join(import.meta.dirname, 'host-window-driver.ts');
const SUITE_MS = 120_000;
const SPAWN_MS = 110_000;

describe.skipIf(CHROME === null)('the windows an attachment opens', () => {
  let reading: HostWindowReading;

  beforeAll(() => {
    const r = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: SPAWN_MS });
    expect(r.status, r.stderr).toBe(0);
    reading = JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '') as HostWindowReading;
  }, SUITE_MS);

  it.each(['an app', 'a mock', 'a blank page', 'a page by name', 'as it reads itself'])(
    'are windows of their own: %s',
    (name) => {
      expect(reading.windows[name]).toEqual({ loaded: true, separate: true });
    },
  );

  it.each([
    'app to app',
    'app to mock',
    'mock to app',
    'script',
    'script, no opener',
    'through another site',
    'same tab',
    'same tab, from an opaque mock',
  ])('show the attachment a link names: %s', (name) => {
    expect(reading.links[name]).toMatchObject({
      origin: reading.base,
      storage: true,
      loaded: true,
    });
  });

  it('show another board a link names', () => {
    expect(reading.links['app to another board']).toMatchObject({
      origin: reading.base,
      storage: true,
    });
  });

  it('leave the sign-in popup its opener', () => {
    expect(reading.popupHasOpener).toBe(true);
  });
});
