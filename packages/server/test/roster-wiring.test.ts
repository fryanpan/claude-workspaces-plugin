import { afterEach, describe, expect, it } from 'bun:test';
import { Identities } from '../src/identities.ts';
import { wireRosters } from '../src/roster-wiring.ts';
import { type WiringStores, wiringStores } from './wiring-stores.ts';

let s: WiringStores | null = null;
afterEach(() => {
  s?.close();
  s = null;
});

describe('wireRosters', () => {
  it('reads agents off the roster and accepts a comment addressed to nobody', () => {
    s = wiringStores('roster-wiring');
    const identities = new Identities({ dataDir: s.dataDir });
    const bot = identities.upsertAgent('riverbend-bot', 'Riverbend');
    const alice = identities.upsertByEmail('alice@example.com', { displayName: 'Alice' });
    const rosters = wireRosters({
      identities,
      taskStore: s.taskStore,
      personAccessOn: () => null,
      boardsForDoc: () => new Set<string>(),
      requestAddress: () => '127.0.0.1',
    });
    expect(rosters.presenceRoster.isAgent(bot?.id ?? '')).toBe(true);
    expect(rosters.presenceRoster.isAgent(alice.id)).toBe(false);
    expect(rosters.presenceRoster.reservedName?.('  ALICE ')).toBe(true);
    expect(rosters.addresseesFor('d-tides', undefined)).toEqual({ ok: true });
  });

  it('warns about an owner nobody here knows, and not about a member', () => {
    s = wiringStores('roster-wiring');
    const identities = new Identities({ dataDir: s.dataDir });
    const alice = identities.upsertByEmail('alice@example.com', { displayName: 'Alice' });
    identities.upsertByEmail('bob@example.com', { displayName: 'Bob' });
    const { id: workspaceId } = s.taskStore.createWorkspace('Riverbend');
    const { assigneeWarningFor } = wireRosters({
      identities,
      taskStore: s.taskStore,
      personAccessOn: (_board, person) => (person.id === alice.id ? 'edit' : null),
      boardsForDoc: () => new Set<string>(),
      requestAddress: () => '127.0.0.1',
    });
    expect(assigneeWarningFor({ workspaceId, assignee: 'alice' }, null)).toBeUndefined();
    expect(
      assigneeWarningFor({ workspaceId, assignee: 'alice@example.com' }, null),
    ).toBeUndefined();
    // Known to the server, not a member of this board.
    expect(assigneeWarningFor({ workspaceId, assignee: 'Bob' }, null)).toContain('does not know');
  });

  it('stamps an unproven loopback browser as a known author', () => {
    s = wiringStores('roster-wiring');
    const rosters = wireRosters({
      identities: new Identities({ dataDir: s.dataDir }),
      taskStore: s.taskStore,
      personAccessOn: () => null,
      boardsForDoc: () => new Set<string>(),
      requestAddress: () => '127.0.0.1',
    });
    const author = rosters.unprovenBrowserAuthor(new Request('http://127.0.0.1/'), undefined);
    expect(author.kind).toBe('known');
  });
});
