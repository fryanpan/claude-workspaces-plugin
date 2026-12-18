/**
 * What `bun run machine:ready` reads in the lead's own folders
 * (`infra/project-machine/ready-roles.ts`): settings, health, inbox, events,
 * transcript and clones, all made in temp folders.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type GitRun,
  checkouts,
  lastHeard,
  leadFiles,
} from '../../../infra/project-machine/ready-roles.ts';
import { NOW, set, withChange } from './project-machine-ready-fixture.ts';

const tmp = mkdtempSync(join(tmpdir(), 'machine-ready-lead-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const dir = (name: string) => mkdtempSync(join(tmp, `${name}-`));

const SECRET = 'sekrit-value-never-reported';

describe('the lead’s own files', () => {
  const at = (minute: number) => `2026-12-18T12:0${minute}:00.000Z`;
  const channel =
    '<channel source="plugin:claude-workspaces:claude-workspaces" event="comment">look</channel>';

  it('finds the last event the session heard, by channel and by typed line', () => {
    const line = (o: object) => JSON.stringify(o);
    const user = (minute: number, content: string) =>
      line({ type: 'user', timestamp: at(minute), message: { content } });
    expect(
      lastHeard([
        user(1, channel),
        user(2, 'New board activity: read each file in /data/lead/board-events you have not read'),
        line({
          type: 'attachment',
          timestamp: at(3),
          attachment: { type: 'queued_command', prompt: channel },
        }),
        user(4, `somebody quoted ${channel}`),
        line({ type: 'queue-operation', timestamp: at(5), content: channel }),
        'not json',
      ]),
    ).toEqual({ channelAt: Date.parse(at(3)), wakeAt: Date.parse(at(2)) });
    expect(lastHeard([user(1, 'hello')])).toEqual({ channelAt: null, wakeAt: null });
  });

  it('reads settings by name, the health state and a waiting inbox', () => {
    const home = dir('home');
    const root = dir('lead');
    mkdirSync(join(home, '.claude'));
    expect(leadFiles(0, home, root)).toEqual({
      settingsEnv: [],
      health: null,
      stalled: null,
      inboxMinutes: null,
      channelAt: null,
      wakeAt: null,
      transcript: null,
      sent: { at: null },
    });
    writeFileSync(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({ env: { DISABLE_TELEMETRY: SECRET, OTHER: SECRET } }),
    );
    writeFileSync(join(root, 'lead-health.json'), '{"state":"down","why":"x"}');
    writeFileSync(join(root, 'board-inbox.md'), 'an event');
    utimesSync(join(root, 'board-inbox.md'), 1000, 1000);
    const files = leadFiles(1000_000 + 42 * 60_000, home, root);
    expect(files).toMatchObject({
      settingsEnv: ['DISABLE_TELEMETRY'],
      health: 'down',
      inboxMinutes: 42,
    });
    expect(JSON.stringify(files)).not.toContain(SECRET);
    writeFileSync(join(home, '.claude', 'settings.local.json'), '{"env": ');
    expect(leadFiles(0, home, root).settingsEnv).toBeNull();
    const stalled = (why: string) => {
      writeFileSync(
        join(root, 'lead-health.json'),
        JSON.stringify({ state: 'running', at: 1700, why, restarts: 0 }),
      );
      return leadFiles(0, home, root).stalled;
    };
    expect(stalled('the development channel prompt was not answered')).toEqual({
      on: 'prompt',
      at: 1_700_000,
    });
    expect(stalled('a board wake is owed and the session is not idle')?.on).toBe('wake');
    expect(stalled('a board wake was typed and has not been answered')?.on).toBe('wake');
    expect(stalled('supervisor started')).toBeNull();
    expect(stalled('some new reason')?.on).toBe('unknown');
  });

  it('does not read a settings file it cannot open as one with nothing set', () => {
    const home = dir('home');
    mkdirSync(join(home, '.claude', 'settings.json'), { recursive: true });
    expect(leadFiles(0, home, dir('lead')).settingsEnv).toBeNull();
    const big = dir('home');
    mkdirSync(join(big, '.claude'));
    writeFileSync(join(big, '.claude', 'settings.json'), `{}${' '.repeat(300 * 1024)}`);
    expect(leadFiles(0, big, dir('lead')).settingsEnv).toBeNull();
  });

  it('ages the inbox by its oldest event', () => {
    const root = dir('lead');
    const inbox = join(root, 'board-inbox.md');
    writeFileSync(inbox, `### ${at(1)} event=a\n\nx\n\n### ${at(9)} event=b\n\ny\n`);
    const now = Date.parse(at(9));
    utimesSync(inbox, now / 1000, now / 1000);
    expect(leadFiles(now, dir('home'), root).inboxMinutes).toBe(8);
  });

  it('finds the newest filed event, and how much of the transcript it read', () => {
    const home = dir('home');
    const root = dir('lead');
    mkdirSync(join(root, 'board-events'));
    for (const [name, s] of [
      ['a.md', 2000],
      ['b.md', 1000],
      ['other', 9000],
    ] as const) {
      writeFileSync(join(root, 'board-events', name), 'x');
      utimesSync(join(root, 'board-events', name), s, s);
    }
    const folder = join(home, '.claude/projects', join(root, 'work').replace(/[^a-zA-Z0-9]/g, '-'));
    mkdirSync(folder, { recursive: true });
    const record = JSON.stringify({
      type: 'user',
      timestamp: at(1),
      message: { content: channel },
    });
    writeFileSync(join(folder, 's.jsonl'), `${record}\n`);
    expect(leadFiles(0, home, root)).toMatchObject({
      sent: { at: 2_000_000 },
      transcript: 'whole',
      channelAt: Date.parse(at(1)),
    });
    // Longer than the tail that is read.
    writeFileSync(join(folder, 's.jsonl'), `${record}\n${'x'.repeat(9 * 1024 * 1024)}\n`);
    expect(leadFiles(0, home, root)).toMatchObject({ transcript: 'cut', channelAt: null });
  });

  describe('an event in each of the supervisor’s folders', () => {
    /** Board events, judged from files: the last event heard, and one file per folder, by age in minutes. */
    async function judged(heardAgo: number, files: Record<string, number>) {
      const home = dir('home');
      const root = dir('lead');
      const ago = (minutes: number) => NOW - minutes * 60_000;
      writeFileSync(
        join(root, 'lead-health.json'),
        JSON.stringify({ state: 'running', at: ago(59) / 1000, why: 'supervisor started' }),
      );
      const folder = join(
        home,
        '.claude/projects',
        join(root, 'work').replace(/[^a-zA-Z0-9]/g, '-'),
      );
      mkdirSync(folder, { recursive: true });
      const timestamp = new Date(ago(heardAgo)).toISOString();
      writeFileSync(
        join(folder, 's.jsonl'),
        `${JSON.stringify({ type: 'user', timestamp, message: { content: channel } })}\n`,
      );
      for (const [name, minutes] of Object.entries(files)) {
        mkdirSync(join(root, name));
        writeFileSync(join(root, name, 'a.md'), 'x');
        utimesSync(join(root, name, 'a.md'), ago(minutes) / 1000, ago(minutes) / 1000);
      }
      const lead = leadFiles(NOW, home, root);
      const { rows } = await withChange((p) => set(p, { lead }));
      return rows.find((r) => r.name === 'Board events');
    }

    it('passes one the channel delivered', async () => {
      const r = await judged(20, { 'board-queue': 50, 'board-events': 50, 'board-delivered': 20 });
      expect(r?.verdict).toBe('PASS');
    });

    it('fails one that stays queued and was not heard', async () => {
      const r = await judged(50, { 'board-queue': 20, 'board-delivered': 50 });
      expect(r?.verdict).toBe('FAIL');
      expect(r?.line).toContain('has waited at least 20 minutes');
    });

    it('does not mind a folder that was never made', async () => {
      expect((await judged(20, { 'board-delivered': 20 }))?.verdict).toBe('PASS');
      expect((await judged(50, { 'board-delivered': 20 }))?.verdict).toBe('FAIL');
    });

    it('is unread when one of them cannot be listed', () => {
      const root = dir('lead');
      mkdirSync(join(root, 'board-delivered'));
      writeFileSync(join(root, 'board-queue'), 'a file, not a folder');
      expect(leadFiles(NOW, dir('home'), root).sent).toBeNull();
    });
  });

  it('tells a clone from an empty one and a plain folder', () => {
    const work = dir('work');
    const git = (cwd: string, ...args: string[]) =>
      spawnSync('git', ['-c', 'user.name=Alice', '-c', 'user.email=alice@example.com', ...args], {
        cwd,
      });
    for (const name of ['full', 'empty']) {
      mkdirSync(join(work, name));
      git(join(work, name), 'init', '-q');
      git(join(work, name), 'remote', 'add', 'origin', `git@github.com:alice/${name}.git`);
    }
    git(join(work, 'full'), 'commit', '-q', '--allow-empty', '-m', 'one');
    mkdirSync(join(work, 'notes'));
    // Git fails on this one, which is not the same as a clone with no commit.
    mkdirSync(join(work, 'broken', '.git'), { recursive: true });
    writeFileSync(
      join(work, 'broken', '.git', 'config'),
      '[remote "origin"]\n\turl = git@github.com:harborlight/broken.git\n',
    );
    const found = checkouts([work, join(work, 'missing')]);
    expect(
      (found ?? [])
        .map((c) => [c.repo, c.empty, c.have.length])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ['alice/empty', true, 0],
      ['alice/full', false, 1],
      ['harborlight/broken', null, 0],
    ]);
  });

  it('trusts one clone for one command, and starts nothing its config names', () => {
    const work = dir('work');
    mkdirSync(join(work, 'x', '.git'), { recursive: true });
    writeFileSync(join(work, 'x', '.git', 'config'), '');
    const ran: Array<{ args: string[]; env: Record<string, string> | undefined }> = [];
    const shas = Array.from({ length: 60 }, (_, i) => i.toString(16).padStart(40, '0'));
    const git: GitRun = (args, _ms, env) => {
      ran.push({ args, env });
      return { status: 0, out: args.includes('for-each-ref') ? shas.join('\n') : '', err: '' };
    };
    // Every origin ref, up to what one fetch may name.
    expect(checkouts([work], git)?.[0]?.have).toHaveLength(50);
    for (const { args, env } of ran) {
      expect(args.filter((a) => a.startsWith('safe.directory='))).toEqual([
        `safe.directory=${join(work, 'x')}`,
      ]);
      expect(env).toMatchObject({ GIT_ALLOW_PROTOCOL: 'none', GIT_NO_LAZY_FETCH: '1' });
    }
    const late: GitRun = () => ({ status: -1, out: '', err: '' });
    expect(checkouts([work], late)?.[0]?.empty).toBeNull();
  });

  it('reads a clone another user owns, which git alone refuses', () => {
    const work = dir('work');
    const clone = join(work, 'shared');
    mkdirSync(clone);
    const git = (...args: string[]) =>
      spawnSync('git', [
        '-C',
        clone,
        '-c',
        'user.name=Bob',
        '-c',
        'user.email=b@x.example',
        ...args,
      ]);
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'one');
    const env = {
      // Git's own switch for its ownership tests: every folder is someone else's.
      GIT_TEST_ASSUME_DIFFERENT_OWNER: '1',
      // A CI runner's own config can trust every folder.
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    };
    const before = Object.keys(env).map((name) => [name, process.env[name]] as const);
    Object.assign(process.env, env);
    try {
      const plain = spawnSync('git', ['-C', clone, 'rev-parse', 'HEAD'], { env: process.env });
      expect(plain.status).toBe(128);
      expect(checkouts([work])?.map((c) => [c.empty, c.have.length])).toEqual([[false, 1]]);
    } finally {
      for (const [name, value] of before) {
        if (value === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = value;
      }
    }
  });

  it('reports no list of clones when a folder cannot be listed', () => {
    const file = join(dir('work'), 'file');
    writeFileSync(file, '');
    expect(checkouts([file])).toBeNull();
  });
});
