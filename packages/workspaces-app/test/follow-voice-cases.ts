/**
 * A voice message says where it was said, and a spoken answer survives a
 * follow moving the page, in a real browser at 1180x820 and 430x932.
 * `follow-voice-browser-driver.ts` drives a real server and the real
 * bundles for one part; these cases assert on its JSON.
 *
 * One test file per part (`follow-voice-exact-browser.test.ts`,
 * `follow-voice-pages-browser.test.ts`, `follow-voice-handover-browser.test.ts`),
 * not one file for all of them: the whole run
 * took 82-91s on CI and vitest runs a file's suites one after the other, so
 * that file alone set the slowest browser shard's time. Each case moved
 * whole; none of them changed.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { MOCK_PHRASE } from './follow-browser-phrases.ts';
// Types only: importing a value would run the driver in this process.
import type { FollowVoiceRun } from './follow-voice-browser-driver.ts';
import type { FollowVoicePart } from './follow-voice-parts.ts';

const DRIVER = join(import.meta.dirname, 'follow-voice-browser-driver.ts');
const SUITE_MS = 220_000;
const SPAWN_MS = 210_000;

type Case = [title: string, check: (run: FollowVoiceRun) => void];

const CASES: Record<FollowVoicePart, Case[]> = {
  exact: [
    [
      'names the exact tab, thread, panel, settings pane and list it was said on',
      ({ workspaceId, taskId, goalId, contexts }) => {
        const B = `/workspaces/${workspaceId}`;
        for (const width of [1180, 430]) {
          const at = (where: string) =>
            contexts.find((c) => c.width === width && c.where === where);
          const link = (where: string) => at(where)?.link;
          expect(link('task activity tab')).toBe(`${B}?task=${taskId}&tab=activity`);
          expect(link('task thread')).toBe(
            `${B}?task=${taskId}&thread=${at('task thread')?.threadId}`,
          );
          expect(link('goal panel')).toBe(`${B}?goal=${goalId}`);
          expect(link('settings pane')).toBe(`${B}?settings=notifications`);
          expect(link('library list')).toBe(`${B}/library?list=files`);
        }
      },
    ],
  ],
  pages: [
    [
      'names the board tab and the open task panel the question was said on',
      ({ workspaceId, taskId, contexts }) => {
        const B = `/workspaces/${workspaceId}`;
        for (const width of [1180, 430]) {
          const at = (where: string) =>
            contexts.find((c) => c.width === width && c.where === where);
          expect(at('board tab')).toMatchObject({ link: `${B}/library`, surface: 'board' });
          expect(at('task panel')).toMatchObject({
            link: `${B}?task=${taskId}`,
            surface: 'task',
          });
        }
      },
    ],
    [
      'names the mock and the section on screen in its frame',
      ({ workspaceId, mockId, contexts }) => {
        const mocks = contexts.filter((c) => c.where === 'mock section');
        expect(mocks.map((c) => c.width)).toEqual([1180, 430]);
        for (const c of mocks) {
          expect(c).toMatchObject({
            link: `/workspaces/${workspaceId}/mockups/${mockId}`,
            visibleHeading: MOCK_PHRASE,
          });
        }
      },
    ],
    [
      'names the doc and the section on screen in it',
      ({ workspaceId, docId, contexts }) => {
        const docs = contexts.filter((c) => c.where === 'doc section');
        expect(docs.map((c) => c.width)).toEqual([1180, 430]);
        for (const c of docs) {
          expect(c).toMatchObject({
            link: `/workspaces/${workspaceId}/docs/${docId}`,
            surface: 'doc',
            visibleHeading: 'Tides',
          });
        }
      },
    ],
  ],
  handover: [
    [
      'says the answer on the page a follow moved the asker to, without a tap',
      ({ workspaceId, docId, handovers }) => {
        // The driver records a trace only for a handover that went wrong;
        // compare without it and print it as the failure's message.
        const traces = handovers.filter((h) => h.trace !== undefined);
        expect(
          handovers.map(({ trace: _trace, ...h }) => h),
          traces.length > 0 ? JSON.stringify(traces) : undefined,
        ).toEqual(
          [1180, 430].map((width) => ({
            width,
            movedTo: `/workspaces/${workspaceId}/docs/${docId}`,
            delivered: true,
            heardOnNewPage: true,
            tapped: false,
          })),
        );
      },
    ],
  ],
};

/**
 * The cases for one part. `chrome` is the caller's `chromeForSuite()`: the
 * call stays in each test file, because that call is how
 * `scripts/vitest-sequencer.ts` knows a file launches a browser.
 */
export function describeFollowVoice(chrome: string | null, part: FollowVoicePart): void {
  describe.skipIf(chrome === null)(`voice and following, ${part}`, () => {
    let run: FollowVoiceRun | null = null;

    beforeAll(() => {
      const r = spawnSync('bun', [DRIVER, part], { encoding: 'utf8', timeout: SPAWN_MS });
      expect(r.status, r.stderr).toBe(0);
      run = JSON.parse(r.stdout.trim().split('\n').pop() ?? '') as FollowVoiceRun;
    }, SUITE_MS);

    for (const [title, check] of CASES[part]) {
      it(title, () => {
        if (!run) throw new Error('the driver printed nothing');
        check(run);
      }, 60_000);
    }
  });
}
