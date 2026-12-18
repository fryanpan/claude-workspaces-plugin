/**
 * Which screens let the lead's supervisor type its wake line and press Enter
 * when the transcript gives no answer (`input_box_holds` in
 * infra/project-machine/lead.sh). An Enter at a permission prompt would
 * approve it, so every screen but the normal input box has to be refused.
 *
 * The first half runs the function itself on one screen at a time. The second
 * runs the supervisor, as `project-machine-lead-wake.test.ts` does.
 */
import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BASH, lines, machineDir } from './project-machine-harness.ts';
import {
  PERMISSION,
  WORDS,
  block,
  pollsGo,
  wakeFixture,
} from './project-machine-lead-wake-harness.ts';
import { waitFor } from './wait-for.ts';

const supervisor = wakeFixture();
const RULE = '────────────';
const BOX = `${RULE}\n❯ LINE\n${RULE}\n`;

/**
 * The bottom of an idle lead's terminal, copied from a project machine (200
 * columns, auto mode), no-break space after the ❯ included.
 */
const WIDE = '─'.repeat(200);
const REAL = `${WIDE}\n❯\u00a0LINE\n${WIDE}\n  claude-account-1 7d 0%\n  ⏵⏵ auto mode on (shift+tab to cycle)\n`;

/** What lead.sh's two screen checks say of a screen; LINE stands for the wake line. */
function checks(screen: string, holds: 'line' | 'empty' = 'line', label = 'claude-account-1') {
  const script = `source "$1" || exit 70
tmux() { [ "$1" = has-session ] || printf '%s' "\${SCREEN//LINE/$WAKE_LINE}"; }
want=$WAKE_LINE; [ "$2" = line ] || want=""
screen_clear && echo clear
input_box_holds "$want" && echo box
exit 0`;
  const r = spawnSync(
    BASH as string,
    ['-c', script, 'checks', join(machineDir, 'lead.sh'), holds],
    {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '',
        HOME: '/home/lead',
        CW_LEAD_ROOT: '/data/lead',
        CW_LEAD_TOKEN_LABEL: label,
        SCREEN: screen,
      },
    },
  );
  expect(r.status, r.stderr).toBe(0);
  return { clear: r.stdout.includes('clear'), box: r.stdout.includes('box') };
}

describe.skipIf(BASH === null)('the input box check (lead.sh, input_box_holds)', () => {
  it('passes the line alone in the box, with known footer lines or none', () => {
    const wrapped = BOX.replace('LINE', 'New board activity: read each file in');
    const rest =
      '  /data/lead/board-events you have not read yet, oldest first, and act on each event in it.';
    for (const screen of [
      BOX,
      BOX.replace('❯ ', '❯\u00a0'),
      `● Done.\n\n${BOX}  claude-account-1 5h 12% 7d 34%\n  ? for shortcuts\n`,
      wrapped.replace('file in\n', `file in\n${rest}\n`),
    ]) {
      expect(checks(screen), screen).toEqual({ clear: true, box: true });
    }
  });

  it("passes a real lead's screen, with the line typed and empty", () => {
    expect(checks(REAL)).toEqual({ clear: true, box: true });
    const empty = REAL.replace('LINE', '');
    expect(checks(empty, 'empty')).toEqual({ clear: true, box: true });
    expect(checks(empty).box).toBe(false);
    expect(checks(REAL, 'empty').box).toBe(false);
    expect(checks(`${REAL}  Run it?\n`).box).toBe(false);
    // The status line starts with this lead's own label, and only that one.
    expect(checks(REAL, 'line', 'claude-account-2').box).toBe(false);
  });

  it('refuses a prompt under or around the box that the menu check lets through', () => {
    for (const screen of [
      `${BOX}Allow? (y/n)\n`,
      `${BOX}${RULE}\n Bash command\n git push\n`,
      `${BOX}│ ❯ Yes\n│   No\n`,
      `${BOX}> Yes\n`,
      `${BOX}  Run it?\n`,
      `Permission: git push\n${BOX}`,
      `${BOX}  ? for shortcuts\n  Run it?\n`,
    ]) {
      expect(checks(screen), screen).toEqual({ clear: true, box: false });
    }
  });

  it('refuses a screen without the line alone in a whole box', () => {
    for (const screen of [
      '',
      'Riverbend\n',
      '❯ LINE\n\n● Reading.\n',
      `${RULE}\n❯ LINE\n`,
      BOX.replace('LINE', 'a draft LINE'),
      BOX.replace('LINE', ''),
    ]) {
      expect(checks(screen).box, screen).toBe(false);
    }
  });

  it('tells an empty box from a draft', () => {
    expect(checks(BOX.replace('LINE', ''), 'empty').box).toBe(true);
    expect(checks(BOX.replace('LINE', 'Try "fix the tests"'), 'empty').box).toBe(true);
    expect(checks(BOX.replace('LINE', 'a draft'), 'empty').box).toBe(false);
    expect(checks('', 'empty').box).toBe(false);
  });
});

describe.skipIf(BASH === null)('a wake when the transcript gives no answer', () => {
  it('types when the transcript cannot be read, after the retype window', async () => {
    const sup = supervisor();
    await waitFor(sup.started, { timeout: 10_000, describe: 'the session' });
    writeFileSync(join(sup.log, '.pane-box'), '');
    sup.raw({ type: 'summary' });
    writeFileSync(sup.transcript, 'not a transcript\n');
    const from = sup.now();
    writeFileSync(sup.inbox, block(WORDS[0] as string));
    await waitFor(() => sup.keys().length === 2, { timeout: 15_000, describe: 'the wake' });
    expect(sup.keys()).toEqual(sup.typedWake);
    const typed = Number(lines(sup.log, '.keys-at')[0]?.split(' ')[0]);
    expect(typed - from).toBeGreaterThanOrEqual(120);
  }, 45_000);

  for (const [what, screen] of [
    ['a permission prompt', PERMISSION],
    ['a prompt drawn under the input box', `${BOX}Allow git push? (y/n)\n`],
    ['a screen it does not know', 'Allow this command? (y/n)\n'],
    ['an input box that holds more', BOX.replace('LINE', 'x LINE')],
  ] as const) {
    it(`sends no Enter at ${what} that opens while the line is typed`, async () => {
      const sup = supervisor();
      await waitFor(sup.started, { timeout: 10_000, describe: 'the session' });
      writeFileSync(join(sup.log, '.pane-box'), '');
      writeFileSync(join(sup.log, '.pane-on-type'), screen.replace('LINE', sup.wakeLine));
      sup.raw({ type: 'summary' });
      writeFileSync(sup.inbox, block(WORDS[0] as string));
      await waitFor(() => sup.keys().length === 2, { timeout: 15_000, describe: 'the clearing' });
      await pollsGo(sup, 10);
      expect(sup.keys()).toEqual([`-l ${sup.wakeLine}`, 'C-u']);
      // Still owed: sent on a later try, into the box the clearing left empty.
      await waitFor(() => sup.keys().length === 4, { timeout: 15_000, describe: 'the wake' });
      expect(sup.keys().slice(2)).toEqual(sup.typedWake);
    }, 45_000);
  }

  it('types nothing over a draft, or into a screen it does not know', async () => {
    const sup = supervisor();
    await waitFor(sup.started, { timeout: 10_000, describe: 'the session' });
    const pane = join(sup.log, '.pane');
    writeFileSync(join(sup.log, '.pane-box'), '');
    writeFileSync(pane, BOX.replace('LINE', 'a draft'));
    sup.raw({ type: 'summary' });
    writeFileSync(sup.inbox, block(WORDS[0] as string));
    await waitFor(() => sup.eventFiles().length === 1, { timeout: 15_000, describe: 'the move' });
    await pollsGo(sup, 10);
    writeFileSync(pane, 'Riverbend\n');
    await pollsGo(sup, 10);
    expect(sup.keys()).toEqual([]);
    rmSync(pane);
    await waitFor(() => sup.keys().length === 2, { timeout: 15_000, describe: 'the wake' });
    expect(sup.keys()).toEqual(sup.typedWake);
  }, 60_000);

  it('waits between tries when only the check before Enter cannot run', async () => {
    const sup = supervisor();
    await waitFor(sup.started, { timeout: 10_000, describe: 'the session' });
    const broken = join(sup.log, '.clock.idle-check-fails');
    writeFileSync(broken, '');
    writeFileSync(sup.inbox, block(WORDS[0] as string));
    await waitFor(() => sup.keys().length === 2, { timeout: 15_000, describe: 'the clearing' });
    await pollsGo(sup, 10);
    expect(sup.keys()).toEqual([`-l ${sup.wakeLine}`, 'C-u']);
    rmSync(broken);
    await waitFor(() => sup.keys().length === 4, { timeout: 15_000, describe: 'the wake' });
    expect(sup.keys().slice(2)).toEqual(sup.typedWake);
  }, 45_000);

  it('hands every event over when the check itself cannot run', async () => {
    const sup = supervisor();
    await waitFor(sup.started, { timeout: 10_000, describe: 'the session' });
    writeFileSync(join(sup.log, '.clock.wake-check-fails'), '');
    writeFileSync(join(sup.log, '.pane-box'), '');
    writeFileSync(sup.inbox, block(WORDS[0] as string));
    await waitFor(() => sup.keys().length === 2, { timeout: 15_000, describe: 'the wake' });
    expect(sup.keys()).toEqual(sup.typedWake);
    expect(sup.eventFiles()).toHaveLength(1);
    // With no way to see the line arrive it is typed again, ever less often.
    await waitFor(() => sup.keys().length === 6, { timeout: 30_000, describe: 'two retypes' });
    const [first, second, third] = lines(sup.log, '.keys-at')
      .filter((l) => l.endsWith(' Enter'))
      .map((l) => Number(l.split(' ')[0])) as [number, number, number];
    expect(second - first).toBeGreaterThanOrEqual(120);
    expect(third - second).toBeGreaterThanOrEqual(240);
  }, 60_000);
});
