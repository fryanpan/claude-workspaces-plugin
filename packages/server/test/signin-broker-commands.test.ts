/**
 * The commands a person runs for the shared sign-in service: `keys.ts` sends
 * its secrets to CI, `project.ts` switches one project over and
 * back (`signin-broker-mac.test.ts` is the Mac's). The Keychain, `gh`, `fly`, and the servers are fakes.
 */
import { describe, expect, it } from 'bun:test';
import type { TfOutputs } from '../../../infra/cloudflare/outputs.ts';
import { BROKER_MASTER_ENTRY } from '../../../infra/project-machine/settings.ts';
import { type KeysIo, SENT, keys } from '../../../infra/signin-broker/keys.ts';
import { type ProjectIo, switchProject } from '../../../infra/signin-broker/project.ts';
import { createBroker } from '../../../infra/signin-broker/src/broker.ts';
import { secretProblem, wayOf } from '../../../infra/signin-broker/way.ts';
import { brokerSecretFor } from '../src/auth/signin-broker-client.ts';
import { CI_ENVIRONMENT } from '../src/provisioning/github-ci.ts';
import { ENTRIES, HOST, MASTER, says } from './signin-broker-command-fixtures.ts';
import { brokerHarness } from './signin-broker-harness.ts';

describe('keys.ts', () => {
  const MAIN_ONLY = {
    rules: {
      deployment_branch_policy: { custom_branch_policies: true, protected_branches: false },
    },
    policies: { branch_policies: [{ name: 'main', type: 'branch' }] },
  };
  function run(
    argv: string[],
    entries: Record<string, string> = { ...ENTRIES },
    github: { rules: unknown; policies: unknown } = MAIN_ONLY,
  ) {
    const set: { args: string[]; input?: string }[] = [];
    let read = 0;
    let printed = '';
    const io: KeysIo = {
      has: (e) => e in entries,
      read: (e) => {
        read++;
        return entries[e] ?? '';
      },
      create: (e, v) => {
        entries[e] = v;
      },
      random: () => 'r'.repeat(43),
      gh: (args, input) => {
        if (args[0] === 'api') {
          const body = args[1]?.endsWith('policies') ? github.policies : github.rules;
          return { status: 0, stdout: JSON.stringify(body), stderr: '' };
        }
        set.push({ args, ...(input === undefined ? {} : { input }) });
        return { status: 0, stdout: '', stderr: '' };
      },
      out: (s) => {
        printed += s;
      },
    };
    return { code: keys(argv, io), set, read, printed, entries };
  }

  it('sends all three to the deploy environment on stdin, and prints names only', () => {
    const r = run(['send']);
    expect(r.code).toBe(0);
    expect(r.set.map((s) => s.input)).toEqual(SENT.map((s) => ENTRIES[s.entry]));
    for (const [i, s] of r.set.entries()) {
      expect(s.args.slice(0, 3)).toEqual(['secret', 'set', SENT[i]?.github ?? '']);
      expect(s.args).toContain(CI_ENVIRONMENT);
    }
    const shown = r.printed + JSON.stringify(r.set.map((s) => s.args));
    for (const s of SENT) expect(shown).not.toContain(ENTRIES[s.entry]);
  });

  it('a dry run reads no value and writes none', () => {
    const r = run(['send', '--dry-run']);
    expect([r.code, r.read, r.set.length]).toEqual([0, 0, 0]);
    for (const s of SENT) expect(r.printed).toContain(s.github);
  });

  it('writes nothing with an entry missing, a malformed value, or an environment other branches can use', () => {
    const { [BROKER_MASTER_ENTRY]: _gone, ...noMaster } = ENTRIES;
    const swapped = { ...ENTRIES, 'signin-broker-google-client-id': 'fixture-not-an-id' };
    const anyBranch = { ...MAIN_ONLY, rules: { deployment_branch_policy: null } };
    const alsoDev = {
      ...MAIN_ONLY,
      policies: { branch_policies: [{ name: 'main' }, { name: 'dev' }] },
    };
    for (const r of [
      run(['send'], noMaster),
      run(['send'], swapped),
      run(['send'], { ...ENTRIES }, anyBranch),
      run(['send'], { ...ENTRIES }, alsoDev),
      run(['send'], { ...ENTRIES }, { rules: null, policies: null }),
    ]) {
      expect(r.code).toBe(1);
      expect(r.set).toEqual([]);
      expect(r.printed).not.toContain('fixture-not-an-id');
    }
  });

  it('makes the master key once and never replaces it', () => {
    expect(run(['make-master', '--dry-run'], {}).entries).toEqual({});
    const made = run(['make-master'], {});
    expect(made.entries[BROKER_MASTER_ENTRY]).toBe('r'.repeat(43));
    expect(made.printed).not.toContain('r'.repeat(43));
    const again = run(['make-master'], { [BROKER_MASTER_ENTRY]: MASTER });
    expect([again.code, again.entries[BROKER_MASTER_ENTRY]]).toEqual([0, MASTER]);
  });

  it('refuses a command or a flag it does not know', () => {
    for (const argv of [[], ['sned'], ['send', '--dryrun']]) {
      const r = run(argv);
      expect([r.code, r.read, r.set.length]).toEqual([2, 0, 0]);
    }
  });
});

describe('wayOf', () => {
  it('reads the server’s answer past what fly ssh prints, and knows an older server', () => {
    expect(wayOf(`Connecting to fdaa::1...\n${says('broker')}\n`)).toBe('broker');
    expect(wayOf(says('client'))).toBe('google');
    expect(wayOf(says(null))).toBe('none');
    expect(wayOf(says())).toBe('too-old');
    expect(wayOf('')).toBeNull();
    expect(wayOf('{"error":"not found"}')).toBeNull();
  });
});

describe('secretProblem', () => {
  it('asks the real service, which knows a good secret from a bad one and spends nothing', async () => {
    const h = brokerHarness();
    h.env.MASTER_KEY = MASTER;
    const broker = createBroker({ log: () => {} });
    const send = (req: Request) => broker.fetch(req, h.env);
    const good = brokerSecretFor(MASTER, HOST);
    expect(await secretProblem(HOST, good, send)).toBeNull();
    expect(await secretProblem(HOST, brokerSecretFor(`${MASTER}x`, HOST), send)).toContain(
      'refuses the secret',
    );
    expect(await secretProblem('saltmarsh-workspaces.fryanpan.com', good, send)).toContain(
      'refuses the secret',
    );
    for (const broken of [
      async () => new Response('oops', { status: 500 }),
      async () => Promise.reject(new Error('down')),
    ]) {
      expect(await secretProblem(HOST, good, broken)).toContain('did not say');
    }
  });
});

describe('project.ts', () => {
  /** As `release-store.ts` writes it. */
  const releaseState = (trial: unknown) => JSON.stringify({ current: null, trial }, null, 2);
  const outputs = (): TfOutputs => ({
    access: {},
    accessTeamDomain: null,
    tunnels: {},
    routerRoutes: { riverbend: `${HOST}/*` },
  });
  /** A project on Fly: its secrets, staged and live, and its one server. */
  function world(held: string[], opts: Partial<ProjectIo> & { answer?: string } = {}) {
    const live = new Set(held);
    const staged = new Map<string, string | null>();
    const calls: string[] = [];
    const inputs: string[] = [];
    let printed = '';
    const way = () => {
      if (live.has('CW_GOOGLE_CLIENT_ID')) return 'client';
      return live.has('CW_SIGNIN_BROKER_SECRET') ? 'broker' : null;
    };
    const io: ProjectIo = {
      outputs,
      has: (e) => e in ENTRIES,
      read: (e) => ENTRIES[e] ?? '',
      secretNames: () => [...live],
      fly: (args, input) => {
        calls.push(args.join(' '));
        if (input !== undefined) inputs.push(input);
        if (args[1] === 'import')
          for (const l of (input ?? '').trim().split('\n')) staged.set(l.split('=')[0] ?? '', l);
        if (args[1] === 'unset')
          for (const n of args.slice(2)) if (live.has(n)) staged.set(n, null);
        if (args[1] === 'deploy')
          for (const [n, v] of staged) v === null ? live.delete(n) : live.add(n);
      },
      ask: () => opts.answer ?? says(way()),
      start: () => void calls.push('machine start'),
      releases: () => '{"current":null,"trial":null}',
      images: () => ['a-new-commit'],
      imageKnows: (c) => c === 'a-new-commit',
      secretProblem: async () => null,
      brokerReady: async () => true,
      sleep: async () => {},
      out: (s) => {
        printed += s;
      },
      ...opts,
    };
    return { io, live, calls, inputs, printed: () => printed };
  }
  const PAIR = ['CW_GOOGLE_CLIENT_ID', 'CW_GOOGLE_CLIENT_SECRET'];
  const BROKER = 'CW_SIGNIN_BROKER_SECRET';

  it('switches to the service with one restart, then back to exactly the old pair', async () => {
    const w = world([...PAIR, 'CW_SIGNIN']);
    expect(await switchProject('riverbend', 'broker', false, w.io)).toBe(0);
    expect([...w.live].sort()).toEqual(['CW_SIGNIN', BROKER]);
    expect(w.inputs).toEqual([`${BROKER}=${brokerSecretFor(MASTER, HOST)}\n`]);
    expect(w.calls.map((c) => c.split(' ')[1])).toEqual(['import', 'unset', 'deploy', 'start']);
    expect(w.calls.slice(0, 2).every((c) => c.endsWith('--stage'))).toBe(true);

    expect(await switchProject('riverbend', 'google', false, w.io)).toBe(0);
    expect([...w.live].sort()).toEqual([...PAIR, 'CW_SIGNIN'].sort());
    const shown = w.printed() + w.calls.join();
    for (const value of [...Object.values(ENTRIES), brokerSecretFor(MASTER, HOST)]) {
      expect(shown).not.toContain(value);
    }
  });

  it('a dry run says what it would do and reads no value', async () => {
    const w = world(PAIR, {
      read: () => {
        throw new Error('read a value');
      },
    });
    expect(await switchProject('riverbend', 'broker', true, w.io)).toBe(0);
    expect(w.calls).toEqual([]);
    expect(w.printed()).toContain(`would set ${BROKER} for ${HOST}, remove ${PAIR.join(', ')}`);
  });

  it('changes nothing for a server or a service that is not ready for it', async () => {
    for (const [project, opts] of [
      ['riverbend', { answer: says() }],
      ['riverbend', { answer: 'no answer' }],
      ['riverbend', { brokerReady: async () => false }],
      ['riverbend', { images: () => ['a-new-commit', 'an-old-commit'] }],
      ['riverbend', { images: () => [] }],
      ['riverbend', { secretProblem: async () => 'the service refuses it' }],
      ['riverbend', { answer: says('client', 'https://saltmarsh-workspaces.fryanpan.com') }],
      [
        'riverbend',
        {
          outputs: () => ({
            ...outputs(),
            routerRoutes: { riverbend: 'riverbend-workspaces.harborlight.test/*' },
          }),
        },
      ],
      ['riverbend', { releases: () => releaseState({ commit: 'a', serial: 7 }) }],
      [
        'riverbend',
        {
          releases: () => {
            throw new Error('ssh failed');
          },
        },
      ],
      [
        'riverbend',
        {
          secretNames: () => {
            throw new Error('fly failed');
          },
        },
      ],
      ['riverbend', { has: () => false }],
      ['saltmarsh', {}],
      ['River bend', {}],
    ] as [string, Parameters<typeof world>[1]][]) {
      const w = world(PAIR, opts);
      expect(await switchProject(project, 'broker', false, w.io)).toBe(1);
      expect(w.calls).toEqual([]);
      expect(w.printed()).toContain('Nothing was changed');
    }
  });

  it('goes back to Google even when the service is down, which is when it matters', async () => {
    const w = world([BROKER], { brokerReady: async () => false });
    expect(await switchProject('riverbend', 'google', false, w.io)).toBe(0);
    expect([...w.live].sort()).toEqual([...PAIR].sort());
  });

  it('goes back for a server that does not answer, and one older than the service', async () => {
    let asked = 0;
    let started = false;
    const silent = world([BROKER], {
      start: () => {
        started = true;
      },
      images: () => ['an-old-commit'],
      ask: () => {
        // It boots again once it holds the old pair.
        if (!started || ++asked < 3) throw new Error('no answer');
        return says('client');
      },
    });
    expect(await switchProject('riverbend', 'google', false, silent.io)).toBe(0);
    expect([...silent.live].sort()).toEqual([...PAIR].sort());
    const old = world([BROKER], { answer: says() });
    expect(await switchProject('riverbend', 'google', false, old.io)).toBe(0);
    expect([...old.live].sort()).toEqual([...PAIR].sort());
  });

  it('goes back with Terraform’s outputs unreadable, or naming no address for it', async () => {
    const unreadable = () => {
      throw new Error('the outputs are 40 hours old');
    };
    for (const read of [unreadable, () => ({ ...outputs(), routerRoutes: {} })]) {
      const w = world([BROKER], { outputs: read });
      expect(await switchProject('riverbend', 'google', false, w.io)).toBe(0);
      expect([...w.live].sort()).toEqual([...PAIR].sort());
    }
  });

  it('goes back when the service’s secret cannot be removed', async () => {
    const w = world([BROKER]);
    const fly = w.io.fly;
    w.io.fly = (args, input) => {
      if (args[1] === 'unset') throw new Error('fly said no');
      fly(args, input);
    };
    expect(await switchProject('riverbend', 'google', false, w.io)).toBe(0);
    expect([...w.live].sort()).toEqual([...PAIR, BROKER].sort());
  });

  it('goes back when the settings cannot be listed, and says what it left', async () => {
    const w = world([BROKER], {
      secretNames: () => {
        throw new Error('fly said no');
      },
    });
    expect(await switchProject('riverbend', 'google', false, w.io)).toBe(0);
    expect([...w.live].sort()).toEqual([...PAIR, BROKER].sort());
    expect(w.printed()).toContain(`${BROKER} stays`);
  });

  it('is done once a server with sign-in off answers, and names the secret’s address', async () => {
    let asked = 0;
    const back = world([BROKER], {
      ask: () => {
        if (++asked < 3) throw new Error('no answer');
        return says(null);
      },
    });
    expect(await switchProject('riverbend', 'google', false, back.io)).toBe(0);
    expect(back.printed()).toContain('CW_SIGNIN off');
    const over = world([], { answer: says(null) });
    expect(await switchProject('riverbend', 'broker', false, over.io)).toBe(0);
    expect(over.printed()).toContain(`only while it signs in at ${HOST}`);
  });

  it('says what was under way when Fly fails, and how to finish or go back', async () => {
    const w = world(PAIR);
    const fly = w.io.fly;
    w.io.fly = (args, input) => {
      if (args[1] === 'unset') throw new Error('fly said no');
      fly(args, input);
    };
    expect(await switchProject('riverbend', 'broker', false, w.io)).toBe(1);
    expect(w.printed()).toContain(`failed to remove ${PAIR.join(', ')}: fly said no`);
    expect(w.printed()).toContain('may be staged');
    expect([...w.live].sort()).toEqual([...PAIR].sort());
  });

  it('switches a machine with no release on trial, or that never took one', async () => {
    for (const state of ['null\n', releaseState(null)]) {
      const w = world(PAIR, { releases: () => `Connecting to fdaa::1...\n${state}` });
      expect(await switchProject('riverbend', 'broker', false, w.io)).toBe(0);
    }
    const trial = world(PAIR, { releases: () => releaseState({ commit: 'a' }) });
    expect(await switchProject('riverbend', 'broker', false, trial.io)).toBe(1);
    expect(trial.printed()).toContain('on trial');
  });

  it('says so when the server never confirms, and names the way back', async () => {
    const w = world(PAIR, { answer: says('client') });
    expect(await switchProject('riverbend', 'broker', false, w.io)).toBe(1);
    expect(w.printed()).toContain('run this again with google');
  });
});
