/**
 * The pure half of `relay:install` (`infra/org-relay/install-plan.ts`): the
 * seat list's checks, which servers need an Access service token, and the
 * dry run's redaction. The install itself is `relay-install.test.ts`.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TfOutputs } from '../../../infra/cloudflare/outputs.ts';
import { parseArgs } from '../../../infra/org-relay/install-cli.ts';
import {
  homeAgentId,
  inboxBody,
  localOutputs,
  mergeSeats,
  outboxBody,
  parseSeatList,
  redacted,
  serverPlans,
} from '../../../infra/org-relay/install-plan.ts';
import { agentIdForName } from '../../core/src/identity.ts';

const RELAY = 'agent-relay';
const OWNER = 'owner@harborlight.test';
const HOST = 'riverbend.example';
const SEATS = JSON.stringify({
  relayAgentId: RELAY,
  macOrganization: 'harborlight',
  seats: [
    { id: 'team-lead', server: 'mac', agentId: 'agent-team-lead', crossOrganization: true },
    { id: 'riverbend-lead', project: 'riverbend', restartFrom: ['team-lead'] },
  ],
});
const OUTPUTS: TfOutputs = {
  access: {},
  accessTeamDomain: null,
  tunnels: {
    riverbend: { account_id: 'a', id: 't', name: 'riverbend', origin: 'o', public_host: HOST },
  },
};

describe('relay:install plan', () => {
  const list = (extra: Record<string, unknown> = {}) =>
    parseSeatList(
      JSON.stringify({
        relayAgentId: RELAY,
        macOrganization: 'harborlight',
        seats: [{ id: 'riverbend-lead', project: 'riverbend', ...extra }],
      }),
      ['riverbend'],
    );
  const access = { ...OUTPUTS, access: { riverbend: { aud: 'x', hosts: [HOST] } } };

  it('a server behind Access needs the seat to name its service token', () => {
    expect(() => serverPlans(list(), access)).toThrow('accessToken');
    expect(serverPlans(list({ accessToken: 'relay riverbend' }), access)[0]).toMatchObject({
      accessInFront: true,
      accessToken: 'relay riverbend',
    });
    expect(serverPlans(list(), OUTPUTS)[0]?.accessInFront).toBe(false);
  });

  it("a project seat's agent is the lead name the install sets on its machine", () => {
    // The default is the name entrypoint.sh gives a lead with no
    // CW_LEAD_AGENT_NAME; a named one is what the install sets it to.
    expect(list().seats[0]).toMatchObject({
      agentName: 'riverbend-lead',
      agentId: agentIdForName('riverbend-lead'),
    });
    expect(list({ agentName: 'Riverbend Lead' }).seats[0]).toMatchObject({
      agentName: 'Riverbend Lead',
      agentId: 'agent-riverbend-lead',
    });
    // It goes into a Fly secrets import, one setting per line.
    expect(() => list({ agentName: 'riverbend\nCW_RELAY_AGENT_ID=x' })).toThrow('agentName');
    expect(() => list({ agentName: '' })).toThrow('agentName');
  });

  it('refuses a project machines.json does not list, and a restartFrom seat that does not exist', () => {
    expect(() => parseSeatList(SEATS, [])).toThrow('machines.json');
    expect(() => list({ restartFrom: ['nobody'] })).toThrow('restartFrom');
  });

  it('an outbox names the seats its lead reaches, and Home keeps the Team Lead seat', () => {
    const seats = [
      { id: 'workspaces', server: 'mac', agentId: 'agent-workspaces', crossOrganization: true },
      { id: 'team-lead', server: 'mac', agentId: 'agent-team-lead', crossOrganization: true },
      { id: 'riverbend-lead', project: 'riverbend' },
      { id: 'saltmarsh-lead', project: 'saltmarsh' },
    ];
    const parsed = parseSeatList(
      JSON.stringify({ relayAgentId: RELAY, macOrganization: 'harborlight', seats }),
      ['riverbend', 'saltmarsh'],
    );
    const reached = (id: string) => {
      const seat = parsed.seats.find((s) => s.id === id);
      if (!seat) throw new Error(`no seat ${id}`);
      return outboxBody(parsed, seat).match(/reaches: (.*)\.$/)?.[1];
    };
    expect(reached('riverbend-lead')).toBe('workspaces, team-lead');
    expect(reached('workspaces')).toBe('team-lead, riverbend-lead, saltmarsh-lead');
    // Listed second here, so this is the seat by its id and not the first one.
    expect(homeAgentId(parsed)).toBe('agent-team-lead');
  });

  it('gives actsForOwner to Team Lead’s seat and the Workspaces lead’s, and to no other', () => {
    const text = readFileSync(join(import.meta.dir, '../../../infra/org-relay/seats.json'), 'utf8');
    const acting = parseSeatList(text, []).seats.filter((s) => s.actsForOwner);
    expect(acting.map((s) => s.id)).toEqual(['team-lead', 'workspaces']);
    expect(list().seats[0]?.actsForOwner).toBe(false);
    expect(() => list({ actsForOwner: 'yes' })).toThrow('actsForOwner');
  });

  it('adds the private seats to the committed ones, and a project seat may restart from either', () => {
    const open = JSON.stringify({
      relayAgentId: RELAY,
      macOrganization: 'harborlight',
      seats: [{ id: 'team-lead', server: 'mac', agentId: 'agent-team-lead' }],
    });
    const own = (seat: unknown) => JSON.stringify({ seats: [seat] });
    const merged = mergeSeats(
      open,
      own({ id: 'riverbend-lead', project: 'riverbend', restartFrom: ['team-lead'] }),
    );
    expect(parseSeatList(merged, ['riverbend']).seats.map((s) => s.id)).toEqual([
      'team-lead',
      'riverbend-lead',
    ]);
    expect(parseSeatList(mergeSeats(open, '{"seats":[]}'), []).seats).toHaveLength(1);
  });

  it('refuses a project in the public list, and a Mac or owner seat in the unreviewed one', () => {
    const mac = JSON.stringify({ seats: [{ id: 'team-lead', server: 'mac', agentId: 'a' }] });
    const own = (seat: unknown) => JSON.stringify({ seats: [seat] });
    expect(() => mergeSeats(own({ id: 'r', project: 'riverbend' }), mac)).toThrow(
      'committed seats.json names a project',
    );
    expect(() => mergeSeats(mac, mac)).toThrow("is not a project's seat");
    expect(() =>
      mergeSeats(mac, own({ id: 'r', project: 'riverbend', actsForOwner: true })),
    ).toThrow('takes a merge');
    expect(() => mergeSeats(mac, '{')).toThrow('private seats.json is not JSON');
  });

  it('tells a lead it can answer on the thread it received, in both tasks', () => {
    const parsed = list();
    const seat = parsed.seats[0];
    if (!seat) throw new Error('no seat');
    expect(outboxBody(parsed, seat)).toContain(
      'reply on its thread in the task "Relay inbox: riverbend-lead"',
    );
    expect(inboxBody(seat)).toContain('To answer one, reply on its thread.');
    expect(inboxBody(seat)).toContain(
      'Reply only when you have something the sender needs; every reply wakes them.',
    );
  });

  it('redacts token values and the service secret, keeping the record id', () => {
    const text = redacted(
      '{"bearers": {"w": "at2.rec1.agent-relay.w.99.MAC"}, "clientSecret": "s3cret"}',
    );
    expect(text).toContain('at2.rec1.<redacted>');
    expect(text).not.toContain('MAC');
    expect(text).not.toContain('s3cret');
  });

  it('--no-terraform-outputs takes each host and Access from the files Terraform is given', () => {
    expect(parseArgs(['--no-terraform-outputs']).noOutputs).toBe(true);
    expect(parseArgs([]).noOutputs).toBeUndefined();
    const router = {
      zone: 'example.test',
      oneAddress: 'boards.example.test',
      projects: { riverbend: 'riverbend-origin.example.test' },
      boards: {},
    };
    const files = (access: unknown): Record<string, string> => ({
      'infra/board-router-worker/router.local.json': JSON.stringify(router),
      'infra/access-apps/access.local.json': JSON.stringify(access),
    });
    const plan = (f: Record<string, string>, extra: Record<string, unknown> = {}) =>
      serverPlans(
        list(extra),
        localOutputs((p) => f[p] ?? null),
      )[0];
    expect(plan(files({ projects: {} }))).toMatchObject({
      baseUrl: 'https://riverbend-boards.example.test',
      accessInFront: false,
    });
    const behind = files({
      projects: { riverbend: { hosts: ['riverbend-boards.example.test'], emails: [OWNER] } },
    });
    expect(plan(behind, { accessToken: 'relay riverbend' })?.accessInFront).toBe(true);
    expect(() => localOutputs(() => null)).toThrow('router.local.json, and this checkout has none');
    const { 'infra/access-apps/access.local.json': _, ...noAccess } = files({});
    expect(() => plan(noAccess)).toThrow('access.local.json, and this checkout has none');
  });
});
