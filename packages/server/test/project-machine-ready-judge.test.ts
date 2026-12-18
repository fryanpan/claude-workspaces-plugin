/**
 * `bun run machine:ready` (`infra/project-machine/ready.ts`): each fault a
 * machine can have fails its own check, a part nobody could read is UNKNOWN,
 * and the command exits 0 only when every check passes. Nothing reaches Fly:
 * the machine's report is a fixture.
 */
import { describe, expect, it } from 'bun:test';
import type { MacFacts } from '../../../infra/project-machine/ready-mac.ts';
import { runReady } from '../../../infra/project-machine/ready.ts';
import {
  BOARD,
  NEWEST,
  NOW,
  OLDER,
  healthyMac,
  healthyProbe,
  report,
} from './project-machine-ready-fixture.ts';

type Probe = ReturnType<typeof healthyProbe>;
type Mac = ReturnType<typeof healthyMac>;

async function ready(stdout: string | (() => string), mac: unknown) {
  const lines: string[] = [];
  const apps: string[] = [];
  const code = await runReady(['harborlight'], {
    onMachine: (app) => {
      apps.push(app);
      return typeof stdout === 'string' ? stdout : stdout();
    },
    readMac: async () => mac as MacFacts,
    now: () => NOW,
    log: (l) => lines.push(l),
  });
  const rows = lines.flatMap((l) => {
    const m = /^(PASS|FAIL|UNKNOWN) +(\S+(?: \S+)*) {2,}(.+)$/.exec(l);
    return m ? [{ verdict: m[1], name: m[2], line: m[3] ?? '' }] : [];
  });
  return { code, apps, rows, last: lines.at(-1) };
}

/** The healthy pair with one change, and the checks that then do not pass. */
async function withChange(change: (p: Probe, m: Mac) => void) {
  const p = healthyProbe();
  const m = healthyMac();
  change(p, m);
  const r = await ready(report(p), m);
  return { ...r, off: r.rows.filter((c) => c.verdict !== 'PASS') };
}

// biome-ignore lint/suspicious/noExplicitAny: a fault is often a shape the healthy type does not allow
const set = (o: any, values: Record<string, unknown>) => Object.assign(o, values);

describe('machine:ready', () => {
  it('passes every check on a healthy machine and exits 0', async () => {
    const r = await ready(report(healthyProbe()), healthyMac());
    expect(r.rows.map((c) => [c.name, c.verdict])).toEqual([
      ['Board events', 'PASS'],
      ['Background CPU', 'PASS'],
      ['Board speed', 'PASS'],
      ['Home', 'PASS'],
      ['Git', 'PASS'],
      ['Relay messages', 'PASS'],
      ['Release', 'PASS'],
      ['Lead session', 'PASS'],
    ]);
    expect(r.code).toBe(0);
    expect(r.apps).toEqual(['cw-harborlight']);
    expect(r.rows.find((c) => c.name === 'Git')?.line).toContain('a push was not tried');
  });

  const faults: Array<[string, string, RegExp, (p: Probe, m: Mac) => void]> = [
    ...['DISABLE_TELEMETRY', 'DO_NOT_TRACK', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'].map(
      (name): [string, string, RegExp, (p: Probe) => void] => [
        `${name} in the lead's environment`,
        'Board events',
        new RegExp(name),
        (p) => set(p.session, { forbiddenEnv: [name] }),
      ],
    ),
    [
      'one of them in a settings file',
      'Board events',
      /settings file .* DO_NOT_TRACK/,
      (p) => set(p.lead, { settingsEnv: ['DO_NOT_TRACK'] }),
    ],
    [
      'a session started without the channel',
      'Board events',
      /without the plugin's channel/,
      (p) => set(p.session, { channelFlag: false }),
    ],
    [
      'a lead with no event stream',
      'Board events',
      /event stream .* not connected/,
      (p) => set(p.roster, { listening: false }),
    ],
    [
      'board events nobody hands over',
      'Board events',
      /waited 42 minutes/,
      (p) => set(p.lead, { inboxMinutes: 42 }),
    ],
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
        set(p.lead, { channelAt: NOW - 3_000_000, stalled: { on: 'wake', at: NOW - 2_400_000 } }),
    ],
    [
      'a memory watch over its share',
      'Background CPU',
      /watch used 6\.10%/,
      (p) => set(p.cpu, { watchPercent: 6.1 }),
    ],
    [
      'a watch exactly at the limit',
      'Background CPU',
      /watch used 0\.50%/,
      (p) => set(p.cpu, { watchPercent: 0.5 }),
    ],
    [
      'CPU withheld by the host',
      'Background CPU',
      /31\.0% of CPU time was withheld/,
      (p) => set(p.cpu, { stealPercent: 31 }),
    ],
    [
      'no limit on the lead’s memory',
      'Background CPU',
      /Nothing limits/,
      (p) => set(p.cpu, { watchRunning: false, watchPercent: null }),
    ],
    [
      'a slow board on the machine',
      'Board speed',
      /On the machine: .* 2\.40s/,
      (p) =>
        set(p, {
          page: [
            { status: 200, ms: 90 },
            { status: 200, ms: 2400 },
          ],
        }),
    ],
    [
      'a slow board at its address',
      'Board speed',
      /public address: .* 9\.00s/,
      (_p, m) => set(m, { publicPage: [{ status: 200, ms: 9000 }] }),
    ],
    [
      'a tunnel that is down',
      'Board speed',
      /answered 530/,
      (_p, m) => set(m, { publicPage: [{ status: 530, ms: 40 }] }),
    ],
    ['a project Home does not list', 'Home', /does not list/, (_p, m) => set(m, { boards: [] })],
    [
      'a project Home cannot reach',
      'Home',
      /cannot reach/,
      (_p, m) => set(m, { boards: [{ boardId: BOARD, reached: false }] }),
    ],
    [
      'no answer key on the Mac',
      'Home',
      /no answerKeys entry/,
      (_p, m) => set(m.homeConfig, { key: 'none', keySha: null }),
    ],
    [
      'a key file others can read',
      'Home',
      /mode 600/,
      (_p, m) => set(m.homeConfig, { key: 'refused', keySha: null }),
    ],
    [
      'no public key on the machine',
      'Home',
      /no CW_HOME_ANSWER_PUBLIC_KEY/,
      (p) => set(p.answer, { keySha: null }),
    ],
    [
      'two halves of different pairs',
      'Home',
      /not the pair/,
      (p) => set(p.answer, { keySha: 'f'.repeat(64) }),
    ],
    [
      'an answer address the machine refuses',
      'Home',
      /not the machine's CW_PUBLIC_BASE_URL/,
      (p) => set(p.answer, { addressSha: 'f'.repeat(64) }),
    ],
    [
      'no push rule and no proxy',
      'Git',
      /push to no repo and has no proxy/,
      (p) => {
        set(p.git, { proxy: false });
        set(p.clones[0], { fetch: null });
      },
    ],
    [
      'a rule and no push key',
      'Git',
      /holds no usable push key/,
      (p) => set(p.git, { repos: ['alice/harborlight'], keys: false }),
    ],
    [
      'a git relay that is not connected',
      'Git',
      /proxy-offline.*not connected/,
      (p) => set(p.clones[0], { fetch: { via: 'relay', ok: false, code: 'proxy-offline' } }),
    ],
    ['a work folder with no clone', 'Git', /holds no clone/, (p) => set(p, { clones: [] })],
    [
      'an empty clone',
      'Git',
      /alice\/harborlight is empty/,
      (p) => set(p.clones[0], { empty: true, fetch: null }),
    ],
    [
      'no relay config',
      'Relay messages',
      /config is not there/,
      (_p, m) => set(m, { relay: { state: 'absent' } }),
    ],
    [
      'no seat for the project',
      'Relay messages',
      /lacks a seat for harborlight/,
      (_p, m) => set(m.relay, { project: null }),
    ],
    [
      'no seat for the Workspaces lead',
      'Relay messages',
      /lacks the Workspaces lead's seat/,
      (_p, m) => set(m.relay, { workspaces: null }),
    ],
    [
      'a relay that is not running',
      'Relay messages',
      /not running/,
      (_p, m) => set(m.relay, { running: false }),
    ],
    [
      'a seat that does not answer',
      'Relay messages',
      /harborlight-lead gets no answer/,
      (_p, m) => set(m.relay.project, { answered: false }),
    ],
    [
      'a seat for another agent',
      'Relay messages',
      /is for agent-saltmarsh/,
      (_p, m) => set(m.relay.project, { agentId: 'agent-saltmarsh' }),
    ],
    [
      'a message the relay cannot deliver',
      'Relay messages',
      /could not be delivered: workspaces:t-9/,
      (_p, m) => set(m.relay, { failing: ['workspaces:t-9'] }),
    ],
    [
      'a last message the filter held',
      'Relay messages',
      /held by the relay: harborlight-lead:t-8/,
      (_p, m) =>
        set(m.relay, {
          toWorkspaces: { id: 'harborlight-lead:t-8', verdict: 'held' },
          held: ['harborlight-lead:t-8'],
        }),
    ],
    [
      'an old release',
      'Release',
      /runs release 1990 and the newest is 1994/,
      (p) => set(p.release, OLDER),
    ],
    [
      'a release that failed there',
      'Release',
      /failed to start/,
      (p) => set(p.release, { ...OLDER, failed: [NEWEST] }),
    ],
    [
      'a release that needs an image',
      'Release',
      /needs a new image/,
      (p) => set(p.release, { ...OLDER, bun: '1.2.0' }),
    ],
    [
      'a lead its supervisor gave up on',
      'Lead session',
      /reports it down/,
      (p) => set(p.lead, { health: 'down' }),
    ],
    [
      'a lead without the seat',
      'Lead session',
      /does not hold the lead seat/,
      (p) => set(p.roster, { seat: false }),
    ],
  ];

  for (const [fault, check, line, change] of faults) {
    it(`fails ${check} on ${fault}, and only that check`, async () => {
      const r = await withChange(change);
      expect(r.off.map((c) => [c.name, c.verdict])).toEqual([[check, 'FAIL']]);
      expect(r.off[0]?.line).toMatch(line);
      expect(r.code).toBe(1);
      expect(r.last).toBe('harborlight is NOT ready: 7 of 8 checks pass.');
    });
  }

  it('fails both checks a missing session breaks', async () => {
    const r = await withChange((p) => {
      set(p.session, { running: false, channelFlag: false, startedAt: null });
      set(p.roster, { listening: false });
    });
    expect(r.off.map((c) => [c.name, c.verdict])).toEqual([
      ['Board events', 'FAIL'],
      ['Lead session', 'FAIL'],
    ]);
  });

  const unread: Array<[string, string[], (p: Probe, m: Mac) => void]> = [
    ['the session', ['Board events', 'Lead session'], (p) => set(p, { session: null })],
    ["the lead's files", ['Board events', 'Lead session'], (p) => set(p, { lead: null })],
    ['the roster', ['Board events', 'Lead session'], (p) => set(p, { roster: 'nonsense' })],
    [
      'whether a busy lead takes its events',
      ['Board events'],
      (p) => set(p.lead, { channelAt: null, stalled: { on: 'wake', at: NOW - 600_000 } }),
    ],
    ['a settings file', ['Board events'], (p) => set(p.lead, { settingsEnv: null })],
    ['a clone git refuses', ['Git'], (p) => set(p.clones[0], { empty: null, fetch: null })],
    ['the push keys', ['Git'], (p) => set(p.git, { repos: ['alice/harborlight'], keys: null })],
    ['the CPU window', ['Background CPU'], (p) => set(p, { cpu: null })],
    ['a watch that restarted', ['Background CPU'], (p) => set(p.cpu, { watchPercent: null })],
    ['a malformed figure', ['Background CPU'], (p) => set(p.cpu, { stealPercent: 'low' })],
    ['the page', ['Board speed'], (p) => set(p, { page: null })],
    [
      'a public address that refuses the token',
      ['Board speed'],
      (_p, m) => set(m, { publicPage: [{ status: 403, ms: 20 }] }),
    ],
    ["Home's list", ['Home'], (_p, m) => set(m, { boards: null })],
    [
      'a board Home has not asked yet',
      ['Home'],
      (_p, m) => set(m, { boards: [{ boardId: BOARD, reached: null }] }),
    ],
    ['the Home config', ['Home'], (_p, m) => set(m, { homeConfig: { state: 'unset' } })],
    ['the clones', ['Git'], (p) => set(p, { clones: null })],
    [
      'a fetch',
      ['Git'],
      (p) => set(p.clones[0], { fetch: { via: 'relay', ok: false, code: 'not-read' } }),
    ],
    ['launchd', ['Relay messages'], (_p, m) => set(m.relay, { running: null })],
    ['a way no message has gone', ['Relay messages'], (_p, m) => set(m.relay, { toProject: null })],
    ['the release channel', ['Release'], (_p, m) => set(m, { release: null })],
    ['the running release', ['Release'], (p) => set(p, { release: null })],
  ];
  for (const [what, names, change] of unread) {
    it(`is UNKNOWN, and never a pass, when it cannot read ${what}`, async () => {
      const r = await withChange(change);
      expect(r.off.map((c) => [c.name, c.verdict])).toEqual(names.map((n) => [n, 'UNKNOWN']));
      expect(r.code).toBe(1);
    });
  }

  it('is UNKNOWN throughout when the machine does not answer or has no probe', async () => {
    const silent = await ready(() => {
      throw new Error('fly ssh console failed: token=sekrit');
    }, healthyMac());
    const old = await ready('cw-ready-start\nno-probe\n', healthyMac());
    for (const r of [silent, old]) {
      expect(new Set(r.rows.map((c) => c.verdict))).toEqual(new Set(['UNKNOWN']));
      expect(r.rows).toHaveLength(8);
      expect(r.code).toBe(1);
    }
    expect(JSON.stringify(silent.rows)).not.toContain('sekrit');
    expect(old.rows[0]?.line).toContain('no matching probe');
  });

  it('names an older held message by id and still passes', async () => {
    const r = await withChange((_p, m) => set(m.relay, { held: ['harborlight-lead:t-3'] }));
    expect(r.code).toBe(0);
    expect(r.rows.find((c) => c.name === 'Relay messages')?.line).toContain(
      'The filter holds 1 message(s): harborlight-lead:t-3.',
    );
  });

  it('accepts a repo cloned only to read beside one that works', async () => {
    const r = await withChange((p) =>
      p.clones.push({
        repo: 'bob/riverbend',
        empty: false,
        fetch: { via: 'relay', ok: false, code: 'repo-not-listed' },
      }),
    );
    expect(r.code).toBe(0);
  });

  it('says how the last event came, and when none was seen', async () => {
    const lineOf = async (change: (p: Probe) => void) =>
      (await withChange(change)).rows.find((c) => c.name === 'Board events');
    expect((await lineOf(() => {}))?.line).toContain('reached it 2 minutes ago');
    expect(
      (await lineOf((p) => set(p.lead, { channelAt: null, wakeAt: NOW - 60_000 })))?.line,
    ).toContain('typed line');
    // An event from before this session started proves nothing about it.
    const before = await lineOf((p) => set(p.lead, { channelAt: NOW - 7_200_000 }));
    expect(before?.verdict).toBe('PASS');
    expect(before?.line).toContain('delivery itself was not seen');
  });

  it('drops a stall the supervisor noted before the last event arrived', async () => {
    const r = await withChange((p) =>
      set(p.lead, { stalled: { on: 'prompt', at: NOW - 600_000 } }),
    );
    expect(r.code).toBe(0);
  });

  it('refuses a name or window it cannot use, and asks no machine', async () => {
    for (const args of [
      [],
      ['Not A Project'],
      ['harborlight', '--seconds', '5'],
      ['harborlight', '--bogus'],
    ]) {
      let asked = 0;
      const code = await runReady(args, {
        onMachine: () => {
          asked++;
          return '';
        },
        log: () => {},
      });
      expect([code, asked]).toEqual([2, 0]);
    }
  });
});
