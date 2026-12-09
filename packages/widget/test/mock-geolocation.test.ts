/**
 * A mock's or app's own "my location" button: where the frame lets the call
 * through to the browser, and the browser asks the viewer.
 *
 * `mock-geolocation-driver.ts` serves one small mock that calls
 * `navigator.geolocation` from a real board server into headless Chromium,
 * with Chrome's permission set to each answer a viewer could give. The
 * CONTROL is the same HTML served unsandboxed on loopback: a refusal in the
 * frame is then the frame, not the browser or its flags.
 *
 * The board's frame (`server/src/mockup-frame.ts`) lists `geolocation` in its
 * `allow` attribute. Without it Chrome refuses the call in both frames with
 * "Geolocation has been disabled in this document by permissions policy",
 * whatever the viewer answered — measured before the change. The server sends
 * no `Permissions-Policy` header on the host page or the frame, so the
 * attribute is the whole chain. Unlike the microphone, the opaque frame gets a
 * position too.
 *
 * audit: no-text — the driver reads a running page; nothing here reads a
 * source file, a bundle or a stylesheet.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
// Types only: importing a value would run the driver in this process.
import type { GeoReading, GeoSight } from './mock-geolocation-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const DRIVER = join(import.meta.dirname, 'mock-geolocation-driver.ts');
/** A widget build, three servers, one launch and three pages. */
const SUITE_MS = 120_000;
const SPAWN_MS = 110_000;
/** The driver's emulated position, as the page prints it. */
const AT = 'ok:37.7793,-122.4193';
const USER_DENIED = 'refused:1: User denied Geolocation';

let reading: GeoReading;

/** The call reached the browser's own permission check, and its answer decided. */
function asksTheViewer(sight: GeoSight | null): void {
  expect(sight, 'the page never reported').not.toBeNull();
  expect(sight?.before).toBe('prompt');
  expect(sight?.denied).toBe(USER_DENIED);
  expect(sight?.granted).toBe(AT);
}

describe.skipIf(CHROME === null)("a served mock's own geolocation", () => {
  beforeAll(() => {
    const r = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: SPAWN_MS });
    expect(r.status, r.stderr).toBe(0);
    const last = r.stdout.trim().split('\n').at(-1) ?? '';
    reading = JSON.parse(last) as GeoReading;
  }, SUITE_MS);

  it('CONTROL: the same mock, unsandboxed in its own tab, asks the viewer', () => {
    asksTheViewer(reading.control);
  });

  it("reaches the viewer's permission prompt from the board's opaque frame", () => {
    expect(reading.framed?.origin).toBe('null');
    asksTheViewer(reading.framed);
  });

  it("reaches the viewer's permission prompt from a frame on the frame-only hostname", () => {
    expect(reading.frameHost?.origin).toMatch(/^http:\/\/frames\.localhost:\d+$/);
    asksTheViewer(reading.frameHost);
  });
});
