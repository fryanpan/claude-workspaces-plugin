/**
 * The mock render check the building-a-mock skill ships, run as an agent in
 * another repository runs it: `node check-mock-render.mjs --url …`, against a
 * mock served by a real board server through its host page and sandboxed
 * frame. `check-mock-render-driver.ts` sets up the server and prints what the
 * check said about four mocks.
 *
 * audit: no-text — the driver reads a running server and the check's output;
 * nothing here reads a source file, a bundle or a stylesheet.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
// Types only: importing a value would run the driver in this process.
import type { RenderReading } from './check-mock-render-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const DRIVER = join(import.meta.dirname, 'check-mock-render-driver.ts');
const CHECK = join(import.meta.dirname, '../skills/building-a-mock/check-mock-render.mjs');
/** A widget build, two servers, and five checks of three sizes each. */
const SUITE_MS = 240_000;
const SPAWN_MS = 230_000;

describe('the check refuses to run on bad input, without launching anything', () => {
  it('exits 2 and prints usage when no url is given', () => {
    const r = spawnSync('node', [CHECK], { encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--url must be an http(s) address');
  });

  it('exits 2 on a malformed size', () => {
    const r = spawnSync('node', [CHECK, '--url', 'http://127.0.0.1:1/', '--sizes', '430'], {
      encoding: 'utf8',
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('bad size "430"');
  });
});

describe('a Chrome that does not come up', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** Runs the check on a stand-in Chrome: `body` is shell, where `$n` is which
   *  launch this is and `$prof` the profile it was given. `launchMs` has to
   *  outlast a shell's start on a loaded runner wherever `$n` matters. */
  const checkWith = (body: string, launchMs: number) => {
    const dir = mkdtempSync(join(tmpdir(), 'cw-fake-chrome-'));
    dirs.push(dir);
    const bin = join(dir, 'chrome');
    const count = join(dir, 'launches');
    writeFileSync(
      bin,
      `#!/bin/sh
for a in "$@"; do case "$a" in --user-data-dir=*) prof="\${a#--user-data-dir=}";; esac; done
echo x >> '${count}'; n=$(wc -l < '${count}')
${body}
`,
      { mode: 0o755 },
    );
    const args = ['--url', 'http://127.0.0.1:1/', '--chrome', bin];
    args.push('--launch-timeout', String(launchMs));
    const r = spawnSync('node', [CHECK, ...args], { encoding: 'utf8' });
    const launches = existsSync(count) ? readFileSync(count, 'utf8').trim().split('\n').length : 0;
    return { ...r, launches };
  };

  it('is started again once when it says nothing, and the second one is used', () => {
    const r = checkWith(
      `[ "$n" -le 1 ] && exec sleep 60
printf '1\\n/devtools/browser/fake\\n' > "$prof/DevToolsActivePort"
exec sleep 60`,
      6_000,
    );
    expect(r.launches).toBe(2);
    expect(r.stderr).toContain('relaunching it once');
    // Nothing listens on the port the stand-in names, so the check stops at
    // connecting to it: past the launch.
    expect(r.stderr).not.toContain('never came up');
    expect(r.status).toBe(2);
  }, 60_000);

  it('fails after two silent launches, and says so', () => {
    // Silent however late the shell starts, so no launch is counted here.
    const r = checkWith('exec sleep 60', 300);
    expect(r.stderr).toContain('no DevTools port in 300ms, on its second launch');
    expect(r.status).toBe(2);
  }, 60_000);

  it('is not started again when it exited, and the exit is named', () => {
    const r = checkWith('exit 3', 30_000);
    expect(r.launches).toBe(1);
    expect(r.stderr).toContain('it exited (3)');
    expect(r.status).toBe(2);
  }, 60_000);
});

let reading: RenderReading;

describe.skipIf(CHROME === null)('the check, against a mock served by a real board', () => {
  beforeAll(() => {
    const r = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: SPAWN_MS });
    expect(r.status, r.stderr).toBe(0);
    const last = r.stdout.trim().split('\n').at(-1) ?? '';
    reading = JSON.parse(last) as RenderReading;
  }, SUITE_MS);

  it('passes a mock that fits a phone and carries the widget, at all three sizes', () => {
    expect(reading.fits.status, reading.fits.stderr).toBe(0);
    expect(reading.fits.verdict?.results.map((r) => [r.size, r.pass])).toEqual([
      ['1900x1200', true],
      ['1180x820', true],
      ['430x932', true],
    ]);
  });

  it('fails a mock that scrolls sideways at 430, and only at 430', () => {
    expect(reading.wide.status).toBe(1);
    const bySize = Object.fromEntries(
      (reading.wide.verdict?.results ?? []).map((r) => [r.size, r.failures]),
    );
    expect(bySize['1180x820']).toEqual([]);
    expect(bySize['430x932']).toEqual(['scrolls sideways: 1000px content in 430px']);
  });

  it('fails when the board served no widget', () => {
    expect(reading.noWidget.status).toBe(1);
    for (const r of reading.noWidget.verdict?.results ?? []) {
      // Exactly: the host page's widget scripts 404 on this server too, and are not the mock's.
      expect(r.failures).toEqual(['widget missing or hidden']);
      // The page loaded and was read: a page that never loaded also has no widget.
      expect(r.documents.length, r.size).toBeGreaterThan(0);
    }
    expect(reading.noWidget.verdict?.results).toHaveLength(3);
  });

  it('fails a mock whose own stylesheet and script links answer 404, naming each', () => {
    expect(reading.deadLinks.status, reading.deadLinks.stderr).toBe(1);
    const { boardOrigin, otherOrigin } = reading;
    const results = reading.deadLinks.verdict?.results ?? [];
    expect(results).toHaveLength(3);
    for (const r of results) {
      expect(r.failures, r.size).toEqual([
        `dead link: 404 ${boardOrigin}/app/board-0123abcd.css`,
        `dead link: 404 ${boardOrigin}/app/board-0123abcd.js`,
      ]);
      // Another origin's stylesheet was requested and answered 404, and is not counted.
      expect(r.linked, r.size).toContainEqual({
        url: `${otherOrigin}/app/vendor-0123abcd.css`,
        status: 404,
        fromMock: true,
      });
      // The board's host page has dead links of its own on this test server
      // (it has no client build); they are the host's, not the mock's.
      const hostDead = r.linked.filter((l) => !l.fromMock && l.status === 404);
      expect(hostDead.length, r.size).toBeGreaterThan(0);
      for (const l of hostDead) expect(r.failures.join('\n')).not.toContain(l.url);
    }
  });

  it('fails the same mock with no host page, though it holds an iframe of its own', () => {
    expect(reading.deadLinksAlone.status, reading.deadLinksAlone.stderr).toBe(1);
    const results = reading.deadLinksAlone.verdict?.results ?? [];
    expect(results).toHaveLength(3);
    for (const r of results) {
      expect(r.failures, r.size).toEqual([
        'widget missing or hidden',
        `dead link: 404 ${reading.staticOrigin}/app/board-0123abcd.css`,
        `dead link: 404 ${reading.staticOrigin}/app/board-0123abcd.js`,
      ]);
    }
  });
});
