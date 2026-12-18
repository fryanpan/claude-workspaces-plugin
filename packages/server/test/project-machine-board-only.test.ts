/**
 * A board-only project machine (Riverbend here): one that takes one existing board from the Mac and
 * signs its people in with the board's own sign-in, with no Access
 * application in front, so a member's agent can connect by link
 * (docs/architecture/agent-connect.md). Its lead stays on the Mac and
 * reaches the board with a board agent token, so the machine runs no lead.
 *
 * Pure: one list entry and stand-in Terraform outputs and
 * Keychain. No Fly, Cloudflare or Keychain is touched.
 */
import { describe, expect, it } from 'bun:test';
import type { TfOutputs } from '../../../infra/cloudflare/outputs.ts';
import { deployArgs, parseMachines } from '../../../infra/project-machine/machines.ts';
import {
  GOOGLE_CLIENT_ID_ENTRY,
  GOOGLE_CLIENT_SECRET_ENTRY,
  OWNER_EMAIL_ENTRY,
  readSettings,
} from '../../../infra/project-machine/settings.ts';
import { vmSizeFor } from '../../../infra/project-machine/vm-size.ts';
import { signInFromEnv } from '../src/middleware/signin-door.ts';

const riverbend = () => {
  const [m] = parseMachines('{"machines":[{"project":"riverbend","memory":1024}]}');
  if (!m) throw new Error('the entry did not parse');
  return m;
};

describe('a board-only project in the machine list', () => {
  it('on a named tunnel, sized for a board server with no lead', () => {
    const m = riverbend();
    expect(m.tunnel).toBe('named');
    expect(m.memory).toBe(1024);
    expect(vmSizeFor(m.memory ?? 0)).toBe('shared-cpu-1x');
  });

  it('runs no lead and holds no write key: the board arrives by move, not by seed', () => {
    const m = riverbend();
    expect(m.leadBoard).toBeUndefined();
    expect(m.leadToken).toBeUndefined();
    expect(m.seedBoard).toBeUndefined();
    expect(m.pushRepos).toBeUndefined();
    expect(m.remoteControl).toBeUndefined();
  });

  it("fly-provision's deploy arguments are the entry's and nothing more", () => {
    expect(deployArgs(riverbend(), 'a'.repeat(40), false, true)).toEqual([
      '--project',
      'riverbend',
      '--tunnel',
      'named',
      '--ref',
      'a'.repeat(40),
      '--memory',
      '1024',
      '--no-terraform-outputs',
    ]);
  });
});

describe('with its route applied and no Access application, Riverbend signs in on its own host', () => {
  const HOST = 'riverbend-workspaces.harborlight.test';
  const routed = (): TfOutputs => ({
    access: { saltmarsh: { aud: 'aud-s', hosts: ['saltmarsh-workspaces.harborlight.test'] } },
    accessTeamDomain: 'harborlight.cloudflareaccess.test',
    tunnels: {},
    routerRoutes: { riverbend: `${HOST}/*` },
  });
  const KEYCHAIN: Record<string, string> = {
    [OWNER_EMAIL_ENTRY]: 'owner@harborlight.test',
    [GOOGLE_CLIENT_ID_ENTRY]: 'shared-client',
    [GOOGLE_CLIENT_SECRET_ENTRY]: 'stub-secret',
  };
  const read = () =>
    readSettings(riverbend().project, {
      outputs: routed,
      keychainHas: (n) => n in KEYCHAIN,
      keychainRead: (n) => KEYCHAIN[n] ?? '',
    });

  it("the Mac's deploy turns Better Auth on and sets no Access audience", () => {
    const found = read();
    const env = Object.fromEntries(found.settings.map((s) => [s.name, s.value()]));
    expect(env.CW_SIGNIN).toBe('better-auth');
    expect(env.CW_PROXIED_TRUSTED_HOSTS).toBe(HOST);
    expect(env).not.toHaveProperty('CF_ACCESS_AUD');
    expect(env).not.toHaveProperty('CF_ACCESS_HOST_AUDS');
    expect(signInFromEnv(env)).toEqual({
      setting: {
        mode: 'better-auth',
        origin: `https://${HOST}`,
        google: { clientId: 'shared-client', clientSecret: 'stub-secret' },
      },
    });
  });

  it('names the Google return address the owner registers', () => {
    expect(read().notes).toEqual([
      expect.stringContaining(`https://${HOST}/api/auth/callback/google`),
    ]);
  });
});
