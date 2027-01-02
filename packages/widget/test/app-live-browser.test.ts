/**
 * A page of an attached app that is already open shows its file's new version
 * by itself, and never takes anything out of the reader's hands.
 *
 * `app-live-driver.ts` runs the app, a board server and headless Chromium.
 * This file asserts on what it read.
 *
 * audit: no-text — the driver reads a running page; nothing here reads a
 * source file, a bundle or a stylesheet.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
// Types only: importing a value would run the driver in this process.
import type { Reading } from './app-live-driver.ts';

const CHROME = chromeForSuite();
const DRIVER = join(import.meta.dirname, 'app-live-driver.ts');
const SUITE_MS = 90_000;
const SPAWN_MS = 85_000;
const COMMENT = 'Saltmarsh ferry should be first';

let reading: Reading;

describe.skipIf(CHROME === null)("an app's open page and its file", () => {
  beforeAll(() => {
    const r = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: SPAWN_MS });
    expect(r.status, r.stderr).toBe(0);
    reading = JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '') as Reading;
    for (const line of r.stderr.split('\n')) {
      if (/never:|did not reach/.test(line)) process.stderr.write(`${line}\n`);
    }
    process.stderr.write(`[app-live] a change showed after ${reading.latencyMs} ms\n`);
  }, SUITE_MS);

  it('shows the new version, its scripts run, where the reader was', () => {
    expect(reading.before).toMatchObject({
      words: 'one',
      script: 'ran: one',
      scroll: 900,
      box: 120,
    });
    expect(reading.after, JSON.stringify(reading)).toEqual({
      words: 'two',
      script: 'ran: two',
      address: '?a=1&cw-frame=1#map',
      scroll: 900,
      box: 120,
    });
  });

  it('runs a script of its own that was edited while the page stayed the same', () => {
    expect(reading.edited).toBe('edited: two');
  });

  it('leaves a page under a half-typed comment alone, and says so beside the widget', () => {
    expect(reading.held).toEqual({
      words: 'two',
      comment: COMMENT,
      line: { words: 'This page changed.', over: [], inView: true },
    });
  });

  it('reloads on the button, with the comment still in hand', () => {
    expect(reading.taken).toEqual({ words: 'three', comment: COMMENT });
  });

  it('fits the line beside the widget at 430 wide', () => {
    expect(reading.phone).toEqual({
      words: 'three',
      line: { words: 'This page changed.', over: [], inView: true },
    });
  });

  it('never reloads a page that differs on every request, though it was read again', () => {
    expect(reading.restless.sameDocument).toBe(true);
    expect(reading.restless.requests).toBeGreaterThan(4);
  });

  it('leaves a page with a stream of its own to its own app', () => {
    expect(reading.own).toEqual({ words: 'own one', sameDocument: true });
  });
});
