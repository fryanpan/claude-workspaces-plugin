/**
 * A widget inlined in a frame sandboxed without `allow-same-origin` — how a
 * served mock carries it — still talks to the server that served the frame.
 * The document's origin is "null" there, so a server address built from it
 * would be `null`, and the mock's socket and fetches would all miss.
 *
 * Chromium's `location.origin` reads the URL, not the document, and stays
 * `http://…` in this frame, so this case passes whether the widget builds the
 * address from `location.origin` or from protocol and host. It cannot tell
 * those two apart here; what it holds is that the address names the frame's
 * host, which an origin-based read (`self.origin`, `document.origin`) breaks.
 *
 * audit: no-text — the driver reads a running browser; nothing here reads a
 * source file, a bundle or a stylesheet.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { OpaqueReading } from './opaque-origin-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

describe.skipIf(CHROME === null)('a widget in an opaque origin', () => {
  it('connects to the host that served its frame', () => {
    const r = spawnSync('bun', [join(import.meta.dirname, 'opaque-origin-driver.ts')], {
      encoding: 'utf8',
      timeout: 170_000,
    });
    expect(r.status, r.stderr).toBe(0);
    const reading = JSON.parse(r.stdout) as OpaqueReading;
    // The control: the sandbox really did make the origin opaque.
    expect(reading.origin).toBe('null');
    expect(reading.serverUrl).toBe(`ws://${reading.host}`);
  }, 180_000);
});
