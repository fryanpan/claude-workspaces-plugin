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
