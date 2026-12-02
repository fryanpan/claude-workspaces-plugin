/**
 * An owner-only seed board: `seedOwnerOnly: true` in `machines.json` gives a
 * new project's server a board at boot that lets in nobody but the owner, so
 * its lead has a board to lead with no sign-in and no collaborator. The
 * deploy sets the board's name alone and never asks the Keychain for the
 * collaborator list. Stand-ins for the Keychain and the outputs; nothing
 * here runs a deploy.
 */
import { describe, expect, it } from 'bun:test';
import type { TfOutputs } from '../../../infra/cloudflare/outputs.ts';
import {
  type Observed,
  plan,
  projectConfig,
  requiredSecrets,
} from '../../../infra/project-machine/deploy-plan.ts';
import { deployArgs, listedArgs, parseMachines } from '../../../infra/project-machine/machines.ts';
import { SEED_MEMBERS_ENTRY, readSettings } from '../../../infra/project-machine/settings.ts';
import { parseSeedBoard } from '../src/seed-board.ts';

const list = (machines: unknown) => JSON.stringify({ machines });
const outputs = (): TfOutputs => ({ access: {}, accessTeamDomain: '', tunnels: {} });
const SHA = 'a'.repeat(40);

describe('seedOwnerOnly in machines.json', () => {
  it('parses, and becomes --seed-owner-only after --seed-board', () => {
    const [m] = parseMachines(
      list([{ project: 'saltmarsh', seedBoard: 'Saltmarsh lead', seedOwnerOnly: true }]),
    );
    expect(m?.seedOwnerOnly).toBe(true);
    expect(deployArgs(m as never, SHA, false).slice(-3)).toEqual([
      '--seed-board',
      'Saltmarsh lead',
      '--seed-owner-only',
    ]);
  });

  it('refuses it without a seed board, and as anything but true or false', () => {
    expect(() => parseMachines(list([{ project: 'saltmarsh', seedOwnerOnly: true }]))).toThrow(
      'seedOwnerOnly needs a seedBoard',
    );
    expect(() =>
      parseMachines(list([{ project: 'saltmarsh', seedBoard: 'X', seedOwnerOnly: 'yes' }])),
    ).toThrow('seedOwnerOnly is true or false');
    expect(() =>
      projectConfig({ project: 'saltmarsh', imageLabel: SHA, seedOwnerOnly: true }),
    ).toThrow('needs --seed-board');
  });

  it('a hand run gets the flag added from the entry, and is refused it where the entry has none', () => {
    const machines = parseMachines(
      list([
        { project: 'saltmarsh', seedBoard: 'Saltmarsh lead', seedOwnerOnly: true },
        { project: 'riverbend', seedBoard: 'Riverbend sign-in check' },
      ]),
    );
    const r = listedArgs(['--project', 'saltmarsh'], machines);
    expect(r.args).toContain('--seed-owner-only');
    expect(r.added).toContain('--seed-owner-only');
    expect(() => listedArgs(['--project', 'riverbend', '--seed-owner-only'], machines)).toThrow(
      'no --seed-owner-only',
    );
  });
});

describe('the settings an owner-only seed derives', () => {
  it('sets the name alone, never asking the Keychain for collaborators', () => {
    const asked: string[] = [];
    const found = readSettings(
      'saltmarsh',
      {
        outputs,
        keychainHas: (n) => {
          asked.push(n);
          return n === SEED_MEMBERS_ENTRY;
        },
        keychainRead: (n) => {
          asked.push(n);
          return 'alice@example.com';
        },
      },
      { seedBoard: 'Saltmarsh lead', seedOwnerOnly: true },
    );
    const names = found.settings.map((s) => s.name);
    expect(names).toContain('CW_SEED_BOARD_NAME');
    expect(names).not.toContain('CW_SEED_BOARD_MEMBERS');
    expect(asked).not.toContain(SEED_MEMBERS_ENTRY);
    // What the server reads from that: the board, with nobody let in.
    const name = found.settings.find((s) => s.name === 'CW_SEED_BOARD_NAME')?.value();
    expect(parseSeedBoard({ CW_SEED_BOARD_NAME: name })).toEqual({
      name: 'Saltmarsh lead',
      members: [],
    });
  });

  it('CONTROL: without the flag the collaborators still come from the Keychain', () => {
    const found = readSettings(
      'riverbend',
      {
        outputs,
        keychainHas: (n) => n === SEED_MEMBERS_ENTRY,
        keychainRead: () => 'alice@example.com',
      },
      { seedBoard: 'Riverbend sign-in check' },
    );
    expect(found.settings.map((s) => s.name)).toContain('CW_SEED_BOARD_MEMBERS');
  });
});

describe('the deploy plan for an owner-only seed', () => {
  const observed = (extra: string[]): Observed => {
    const cfg = projectConfig({ project: 'saltmarsh', imageLabel: SHA });
    return {
      app: true,
      volumes: 1,
      keychain: new Set([cfg.keychain.identity, cfg.keychain.bucketAdmin, cfg.keychain.writer]),
      snapshots: true,
      lifecycle: false,
      secrets: new Set([...requiredSecrets('quick'), ...extra]),
      machines: [{ id: 'm1', state: 'started', imageTag: SHA, memoryMb: 512 }],
      browser: true,
    };
  };
  const ownerOnly = projectConfig({
    project: 'saltmarsh',
    imageLabel: SHA,
    seedBoard: 'Saltmarsh lead',
    seedOwnerOnly: true,
  });

  it('takes away an address list an earlier seed set, keeping the name', () => {
    expect(
      plan(ownerOnly, observed(['CW_SEED_BOARD_NAME', 'CW_SEED_BOARD_MEMBERS'])),
    ).toContainEqual({ kind: 'unset-secrets', names: ['CW_SEED_BOARD_MEMBERS'] });
  });

  it('CONTROL: unsets nothing when no address list was ever set', () => {
    const kinds = plan(ownerOnly, observed(['CW_SEED_BOARD_NAME'])).map((a) => a.kind);
    expect(kinds).not.toContain('unset-secrets');
  });
});
