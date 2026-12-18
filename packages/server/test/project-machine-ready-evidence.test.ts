/**
 * `bun run machine:ready` passes a check only on evidence it read: an event
 * the lead did not hear and a clone it cannot fetch are faults, and what was
 * not read is UNKNOWN, never a pass and never a fault.
 */
import { describe, expect, it } from 'bun:test';
import { type Mac, NOW, type Probe, set, withChange } from './project-machine-ready-fixture.ts';

type Change = (p: Probe, m: Mac) => void;
const minutes = (n: number) => NOW - n * 60_000;
const fetched = (code: string, via = 'relay') => ({ fetch: { via, ok: false, code } });

describe('what machine:ready takes as a fault', () => {
  const faults: Array<[string, string, RegExp, Change]> = [
    [
      'a session waiting on the channel prompt',
      'Board events',
      /development channel prompt/,
      (p) => set(p.lead, { channelAt: null, stalled: { on: 'prompt', at: NOW - 60_000 } }),
    ],
    [
      'events owed to a session that is never idle',
      'Board events',
      /waited over 40 minutes/,
      (p) =>
        set(p.lead, {
          channelAt: NOW - 3_000_000,
          sent: { at: null },
          stalled: { on: 'wake', at: NOW - 2_400_000 },
        }),
    ],
    [
      'an event the transcript does not show',
      'Board events',
      /has waited at least 20 minutes and the transcript does not show it/,
      (p) => set(p.lead, { channelAt: minutes(50), sent: { at: minutes(20) } }),
    ],
    [
      'a Mac git relay that does not list the project',
      'Git',
      /lists no repo for this project/,
      (_p, m) => set(m, { gitRepos: [] }),
    ],
    [
      'a clone of another repo only',
      'Git',
      /holds no clone of alice\/harborlight/,
      (p) => set(p.clones[0], { repo: 'bob/riverbend' }),
    ],
    [
      'a broken clone of the project beside one that works',
      'Git',
      /cannot fetch alice\/harborlight \(repo-not-listed\)/,
      (p) => {
        set(p.clones[0], fetched('repo-not-listed'));
        p.clones.push({
          repo: 'bob/riverbend',
          empty: false,
          fetch: { via: 'relay', ok: true, code: 'ok' },
        });
      },
    ],
    [
      'a deploy key GitHub refuses',
      'Git',
      /GitHub refused the lead's deploy key/,
      (p) => set(p.clones[0], fetched('refused', 'key')),
    ],
    [
      'a fetch that failed with no refusal',
      'Git',
      /GitHub gave no refusal/,
      (p) => set(p.clones[0], fetched('git-failed', 'key')),
    ],
  ];
  for (const [fault, check, line, change] of faults) {
    it(`fails ${check} on ${fault}, and only that check`, async () => {
      const r = await withChange(change);
      expect(r.off.map((c) => [c.name, c.verdict])).toEqual([[check, 'FAIL']]);
      expect(r.off[0]?.line).toMatch(line);
      expect(r.code).toBe(1);
    });
  }
});

describe('what machine:ready does not call a pass or a fault', () => {
  const unread: Array<[string, string[], Change]> = [
    [
      'whether a busy lead takes its events',
      ['Board events'],
      (p) => set(p.lead, { channelAt: null, stalled: { on: 'wake', at: NOW - 600_000 } }),
    ],
    ['a settings file', ['Board events'], (p) => set(p.lead, { settingsEnv: null })],
    ['a clone git refuses', ['Git'], (p) => set(p.clones[0], { empty: null, fetch: null })],
    ['the push keys', ['Git'], (p) => set(p.git, { repos: ['alice/harborlight'], keys: null })],
    [
      'a reason the supervisor gives that it does not know',
      ['Board events'],
      (p) => set(p.lead, { stalled: { on: 'unknown', at: minutes(60) } }),
    ],
    ['the health file', ['Board events', 'Lead session'], (p) => set(p.lead, { health: null })],
    [
      'the transcript',
      ['Board events'],
      (p) => set(p.lead, { transcript: null, channelAt: null, sent: { at: minutes(50) } }),
    ],
    [
      'far enough back in the transcript',
      ['Board events'],
      (p) => set(p.lead, { transcript: 'cut', channelAt: null, sent: { at: minutes(50) } }),
    ],
    ['the folder of events', ['Board events'], (p) => set(p.lead, { sent: null })],
    [
      'an event that came minutes ago',
      ['Board events'],
      (p) => set(p.lead, { channelAt: minutes(50), sent: { at: minutes(5) } }),
    ],
    ['a fetch that timed out', ['Git'], (p) => set(p.clones[0], fetched('timeout'))],
    ['a fetch past the limit', ['Git'], (p) => set(p.clones[0], fetched('not-tried'))],
    ["the Mac's git-relay.json", ['Git'], (_p, m) => set(m, { gitRepos: null })],
    [
      'a clone whose config the lead cannot read',
      ['Git'],
      (p) => set(p.clones[0], { repo: null, empty: null, fetch: null }),
    ],
    ['the relay files', ['Relay messages'], (_p, m) => set(m, { relay: { state: 'unread' } })],
    ['the Home file', ['Home'], (_p, m) => set(m, { homeConfig: { state: 'unread' } })],
  ];
  for (const [what, names, change] of unread) {
    it(`is UNKNOWN when it cannot read ${what}`, async () => {
      const r = await withChange(change);
      expect(r.off.map((c) => [c.name, c.verdict])).toEqual(names.map((n) => [n, 'UNKNOWN']));
      expect(r.code).toBe(1);
    });
  }

  it('drops a stall the supervisor noted before the last event arrived', async () => {
    const r = await withChange((p) =>
      set(p.lead, { stalled: { on: 'prompt', at: NOW - 600_000 } }),
    );
    expect(r.code).toBe(0);
  });

  it('does not hold an event from before the session against it', async () => {
    const r = await withChange((p) => set(p.lead, { channelAt: null, sent: { at: minutes(300) } }));
    expect(r.code).toBe(0);
  });
});
