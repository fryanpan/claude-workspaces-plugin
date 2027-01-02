import { describe, expect, it } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { BOARD_TIMINGS, DEFAULT_BOARD_TIMINGS } from '../src/board-timings.ts';
import { scaleTimings } from '../src/doc-store-timings.ts';
import { MAX_WAIT_MS, POLL_MS, SETTLE_MS } from '../src/folder-watch.ts';
import { LANDING_COALESCE_MS } from '../src/landing-changes.ts';
import { LEAD_MEETING_BATCH_MS } from '../src/lead-chat/meeting-feed.ts';
import { NUDGE_COALESCE_MS } from '../src/page-nudges.ts';
import { AGENT_TURN_PAUSE, SPOKEN_TAP_PAUSE } from '../src/spoken-reply/session.ts';
import { DEBOUNCE_MS } from '../src/summarize.ts';

const PRODUCTION = {
  taskSaveMs: 200,
  bodySnapshotMs: 300,
  pageNudgeMs: 150,
  landingMs: 250,
  folderSettleMs: 150,
  folderMaxWaitMs: 500,
  folderPollMs: 1000,
  summaryMs: 3000,
  tapPauseMs: 2000,
  tapPauseUnfinishedMs: 3000,
  agentPauseMs: 2500,
  agentPauseUnfinishedMs: 3500,
  leadMeetingBatchMs: 1000,
  appPageMs: 400,
  appPageHoldMs: 1200,
};

describe('board timings', () => {
  it('reads the production numbers in a process with the variable unset', async () => {
    // Only a fresh process can answer this: the suite runs scaled, and the
    // value is resolved at module load.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => k !== 'CW_TEST_TIMING_SCALE'),
    );
    const proc = Bun.spawn(
      [
        process.execPath,
        '-e',
        [
          "const m = await import('./packages/server/src/board-timings.ts');",
          'console.log(JSON.stringify(m.BOARD_TIMINGS));',
        ].join(''),
      ],
      {
        cwd: fileURLToPath(new URL('../../..', import.meta.url)),
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expect(JSON.parse(out.trim())).toEqual(PRODUCTION);
  });

  it('holds the same numbers the modules default to on their own', () => {
    expect(DEFAULT_BOARD_TIMINGS).toMatchObject({
      pageNudgeMs: NUDGE_COALESCE_MS,
      landingMs: LANDING_COALESCE_MS,
      folderSettleMs: SETTLE_MS,
      folderMaxWaitMs: MAX_WAIT_MS,
      folderPollMs: POLL_MS,
      summaryMs: DEBOUNCE_MS,
      tapPauseMs: SPOKEN_TAP_PAUSE.finishedMs,
      tapPauseUnfinishedMs: SPOKEN_TAP_PAUSE.unfinishedMs,
      agentPauseMs: AGENT_TURN_PAUSE.finishedMs,
      agentPauseUnfinishedMs: AGENT_TURN_PAUSE.unfinishedMs,
      leadMeetingBatchMs: LEAD_MEETING_BATCH_MS,
    });
  });

  it('runs this suite scaled by the one factor, the page nudge aside', () => {
    expect(process.env.CW_TEST_TIMING_SCALE).toBe('0.1');
    expect(BOARD_TIMINGS).toEqual({
      taskSaveMs: 20,
      bodySnapshotMs: 30,
      pageNudgeMs: 150,
      landingMs: 25,
      folderSettleMs: 15,
      folderMaxWaitMs: 50,
      folderPollMs: 100,
      summaryMs: 300,
      tapPauseMs: 200,
      tapPauseUnfinishedMs: 300,
      agentPauseMs: 250,
      agentPauseUnfinishedMs: 350,
      leadMeetingBatchMs: 100,
      appPageMs: 40,
      appPageHoldMs: 120,
    });
  });

  it('ignores a scale that is unusable or would slow the server', () => {
    for (const scale of [undefined, '', '   ', 'fast', 'NaN', '-1', '0', '1.5', '10']) {
      expect(scaleTimings(DEFAULT_BOARD_TIMINGS, scale)).toEqual(PRODUCTION);
    }
  });
});
