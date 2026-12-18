/**
 * Saltmarsh, the throwaway project that proves a new project's lead deploys
 * on a token from the central list with no new sign-in. Its entry in the
 * committed `machines.example.json` pins the listed label `claude-account-1`, and
 * what provisioning reads from it is that label: the deploy looks the token up on the list by label at run
 * time, so no token value is ever in a list or on a command line.
 *
 * Pure: the committed file and stand-in list entries. No Keychain, Fly or
 * machine is touched.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { TOKEN_LABEL } from '../../../infra/project-machine/lead-usage.ts';
import { EXAMPLE_FILE } from '../../../infra/project-machine/machine-list.ts';
import { deployArgs, readMachines } from '../../../infra/project-machine/machines.ts';
import { isSetupToken } from '../../../infra/project-machine/org-signin.ts';
import {
  type ListedToken,
  pinnedToken,
  tokenMarker,
} from '../../../infra/project-machine/token-list.ts';

const LABEL = 'claude-account-1';
const pad = (s: string) => `${s}-${'x'.repeat(108 - s.length - 1)}`;
const tok = (label: string, token: string): ListedToken => ({ label, token, added: '2026-11-24' });
// The pinned label sits second, behind one no project pins, so a lookup by
// position or by "first free" would pick the wrong one.
const FREE = tok('spare-account', pad('sk-ant-oat01-fixture-riverbend-spare-1Aa'));
const PINNED = tok(LABEL, pad('sk-ant-oat01-fixture-saltmarsh-pinned-2Bb'));
const LIST = [FREE, PINNED];

const saltmarsh = () => {
  const m = readMachines().find((x) => x.project === 'saltmarsh');
  if (!m) throw new Error('machines.json lists no saltmarsh');
  return m;
};

describe('the committed example lists Saltmarsh', () => {
  it('pins the listed label claude-account-1 on it', () => {
    expect(saltmarsh().leadToken).toBe(LABEL);
  });

  it('sizes it for a lead and admits nobody beyond the owner', () => {
    const m = saltmarsh();
    expect(m.memory).toBeGreaterThanOrEqual(2048);
    expect(m.tunnel).toBe('named');
    // An owner-only seed board: the board its lead will lead, with no
    // collaborator let in. No push repos: no write key. No Remote Control.
    // The lead board comes in a later PR, once the seed board's id is known.
    expect(m.seedBoard).toBe('Saltmarsh lead');
    expect(m.seedOwnerOnly).toBe(true);
    expect(m.pushRepos).toBeUndefined();
    expect(m.sharePushRepos).toBeUndefined();
    expect(m.remoteControl).toBeUndefined();
    expect(m.leadBoard).toBeUndefined();
  });
});

describe('provisioning reads the token by label, never by value', () => {
  it("the deploy's lookup returns the token labelled claude-account-1, not the first listed", () => {
    expect(pinnedToken(LIST, 'saltmarsh', readMachines())).toEqual(PINNED);
  });

  it('a token replaced under the same label is what the next deploy takes, with no list change', () => {
    const rotated = tok(LABEL, pad('sk-ant-oat01-fixture-saltmarsh-rotated-3Cc'));
    expect(pinnedToken([FREE, rotated], 'saltmarsh', readMachines())?.token).toBe(rotated.token);
  });

  it('a list without the label stops the deploy, naming only the label', () => {
    let message = '';
    try {
      pinnedToken([FREE], 'saltmarsh', readMachines());
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    expect(message).toBe(`no token labelled ${LABEL} is on the list; nothing was changed`);
    expect(message).not.toContain(FREE.token.slice(0, 20));
  });

  it('the list holds a label and no value anywhere', () => {
    expect(TOKEN_LABEL.test(saltmarsh().leadToken ?? '')).toBe(true);
    const strings: string[] = [];
    JSON.parse(readFileSync(EXAMPLE_FILE, 'utf8'), (_k, v) => {
      if (typeof v === 'string') strings.push(v);
      return v;
    });
    expect(strings).toContain(LABEL);
    expect(strings.filter(isSetupToken)).toEqual([]);
  });

  it("fly-provision's deploy arguments carry no token and no token flag", () => {
    const args = deployArgs(saltmarsh(), 'a'.repeat(40), false, true);
    expect(args).toEqual([
      '--project',
      'saltmarsh',
      '--tunnel',
      'named',
      '--ref',
      'a'.repeat(40),
      '--memory',
      '2048',
      '--seed-board',
      'Saltmarsh lead',
      '--seed-owner-only',
      '--no-terraform-outputs',
    ]);
    expect(args.some(isSetupToken)).toBe(false);
  });

  it('the marker the machine checks names the label and binds Saltmarsh, without the value', () => {
    const marker = tokenMarker('saltmarsh', LABEL, PINNED.token);
    expect(marker.startsWith(`listed:${LABEL}:`)).toBe(true);
    expect(marker).not.toContain(PINNED.token.slice(0, 20));
    expect(marker).not.toBe(tokenMarker('riverbend', LABEL, PINNED.token));
  });
});
