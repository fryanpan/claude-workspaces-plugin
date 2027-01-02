/**
 * Anyone on any page can sign out or switch account from the top bar, and a
 * switch leaves nothing of the first person on the device.
 *
 * Real browser, real server, real bundles. The driver is
 * `account-menu-browser-driver.ts`; CI keeps its screenshots of every open
 * menu in the `browser-shots-<shard>` artifact (`account-menu-*.png`).
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import type { AccountMenuReading } from './account-menu-probes.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

/** A bundle build, one launch and some thirty page loads. */
const SUITE_MS = 260_000;
const SPAWN_MS = 240_000;
const CASE_MS = 60_000;

let r: AccountMenuReading;

describe.skipIf(CHROME === null)('the account menu', () => {
  beforeAll(() => {
    const run = spawnSync('bun', [join(import.meta.dirname, 'account-menu-browser-driver.ts')], {
      encoding: 'utf8',
      timeout: SPAWN_MS,
    });
    expect(run.status, run.stderr).toBe(0);
    r = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '') as AccountMenuReading;
  }, SUITE_MS);

  it(
    'is on every kind of page at both widths, and says who is signed in',
    () => {
      const pages = [
        ...['list', 'board', 'home', 'doc', 'diff', 'mock', 'whiteboard', 'settings'],
        ...['who has access', 'review', 'voice', 'member list', 'member doc'],
      ];
      expect(r.menus.map((m) => `${m.page} ${m.width}`)).toEqual(
        [1180, 430].flatMap((w) => pages.map((p) => `${p} ${w}`)),
      );
      for (const m of r.menus) {
        expect(m.items, `${m.page} ${m.width}`).toEqual(['Sign out or switch account']);
        expect(m.signedInAs, `${m.page} ${m.width}`).not.toBe('');
      }
    },
    CASE_MS,
  );

  it(
    'fits the bar, lies over the page, and opening it moves nothing and scrolls nothing sideways',
    () => {
      for (const { page, width, sideways, moved, onScreen, onTop, covers } of r.menus) {
        expect({ page, width, sideways, moved, onScreen, onTop, covers }).toEqual({
          page,
          width,
          sideways: 0,
          moved: [],
          onScreen: true,
          onTop: true,
          covers: [],
        });
      }
    },
    CASE_MS,
  );

  it(
    'asks before unsent words are lost, and Cancel keeps them',
    () => {
      expect(r.unsent.asked).toContain('not sent');
      expect(r.unsent.afterCancel.path).toContain('/docs/');
      expect(r.unsent.afterCancel.drafts).toBe(1);
    },
    CASE_MS,
  );

  it(
    'says so when sign-out fails, and clears nothing',
    () => {
      expect(r.failed.said).toContain('Couldn’t sign out');
      expect(r.failed.path).toContain('/docs/');
      expect(r.failed.copies).toBeGreaterThan(0);
    },
    CASE_MS,
  );

  it(
    'leaves nothing of the first person on the device',
    () => {
      const personal = (keys: string[]) =>
        keys.filter((k) => /^(cw-frame-held:|feedback-user|cfw:draft:)/.test(k));
      // Seeded first, so an empty answer after is the clearing's doing.
      expect(r.switched.before.copies).toBeGreaterThan(0);
      expect(personal(r.switched.before.localKeys).length).toBeGreaterThanOrEqual(2);
      expect(personal(r.switched.before.sessionKeys)).toEqual(['cfw:draft:tides']);
      expect(r.switched.after.copies).toBe(0);
      expect(personal(r.switched.after.localKeys)).toEqual([]);
      expect(r.switched.after.sessionKeys).toEqual([]);
    },
    CASE_MS,
  );

  it(
    'takes the other tab off the old person’s page, and both end as the new one',
    () => {
      expect(new URL(r.switched.returnTo).pathname).toBe('/');
      expect(r.switched.otherTab.said).toContain('signed out');
      expect(r.switched.otherTab.showsDoc).toBe(false);
      expect(r.switched.thenSignedInAs).toEqual([
        'bob@harborlight.example',
        'bob@harborlight.example',
      ]);
    },
    CASE_MS,
  );

  it(
    'comes back to the page that refused the person',
    () => {
      expect(r.refused).toEqual({
        heading: 'You don’t have access to this workspace',
        returnTo: 'https://share.example.test:<port>/workspaces/<board>/home',
      });
    },
    CASE_MS,
  );

  it(
    'takes the pages the service worker kept, so the next person starts from none',
    () => {
      // Kept and in use first, so an empty answer after is the sign-out's doing.
      expect(r.kept.first).toEqual({
        fromCopy: { board: true, doc: true },
        keys: ['/__cw/board-shell', '/__cw/doc-shell'],
        name: 'Alice',
      });
      expect({ keysAfter: r.kept.keysAfter, next: r.kept.next }).toEqual({
        keysAfter: [],
        next: { fromCopy: { board: false, doc: false }, name: 'Bob' },
      });
    },
    CASE_MS,
  );

  it(
    'throws nothing on the way',
    () => {
      expect(r.errors).toEqual([]);
    },
    CASE_MS,
  );
});
