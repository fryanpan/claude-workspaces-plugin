/**
 * A tour with the lead: the owner follows it from one doc to another with
 * the lead chat open and voice on, at 1180x820 and 430x932. The follow
 * holds, voice and the chat's history survive the page move, the words
 * being heard show, and a `show_person` while following lands and stays.
 * `follow-tour-browser-driver.ts` drives a real server and the real
 * bundles; these cases assert on its JSON.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
// Types only: importing a value would run the driver in this process.
import type { TourRun } from './follow-tour-browser-driver.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

const DRIVER = join(import.meta.dirname, 'follow-tour-browser-driver.ts');
const SUITE_MS = 220_000;
const SPAWN_MS = 210_000;

let run: TourRun | null = null;
const result = (): TourRun => {
  if (!run) throw new Error('the driver printed nothing');
  return run;
};

describe.skipIf(CHROME === null)('a tour with the lead', () => {
  beforeAll(() => {
    const r = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: SPAWN_MS });
    expect(r.status, r.stderr).toBe(0);
    run = JSON.parse(r.stdout.trim().split('\n').pop() ?? '') as TourRun;
  }, SUITE_MS);

  it('runs at both sizes', () => {
    expect(result().cases.map((c) => c.width)).toEqual([1180, 430]);
  }, 60_000);

  it('keeps following after the lead comments on another doc and the page opens it', () => {
    const { workspaceId, docId, otherDocId, cases } = result();
    const B = `/workspaces/${workspaceId}`;
    for (const c of cases) {
      expect(c.movedTo, `${c.width}`).toMatch(new RegExp(`^${B}/docs/${otherDocId}\\?thread=`));
      expect(c.followingAfter, `${c.width}`).toBe('a-agent-house-lead');
      expect(c.carriedBack, `${c.width}`).toBe(`${B}/docs/${docId}`);
    }
  }, 60_000);

  it('keeps voice on, the chat open and its history after the follow opens another page', () => {
    for (const c of result().cases) {
      expect(
        { listening: c.listeningAfter, paneOpen: c.paneOpenAfter, history: c.historyAfter },
        `${c.width}: ${c.said}`,
      ).toEqual({ listening: true, paneOpen: true, history: true });
    }
  }, 60_000);

  it('shows the words being heard on the page the follow opened, not a bare ellipsis', () => {
    for (const c of result().cases) {
      expect(c.heardShown, `${c.width}`).toContain(`The ferry at Saltmarsh, at ${c.width}`);
    }
  }, 60_000);

  it('stays on the doc the lead shows with show_person, still following', () => {
    const { workspaceId, docId, otherDocId, cases } = result();
    const B = `/workspaces/${workspaceId}`;
    for (const c of cases) {
      expect(c.shownTo, `${c.width}`).toBe(`${B}/docs/${otherDocId}`);
      expect(c.followingAfterShow, `${c.width}`).toBe('a-agent-house-lead');
      expect(c.carriedAfterShow, `${c.width}`).toBe(`${B}/docs/${docId}`);
    }
  }, 60_000);
});
