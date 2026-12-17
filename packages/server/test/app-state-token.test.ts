/**
 * The app state token (`app-state/token.ts`) and who is handed which role
 * (`app-state/gate.ts`).
 */
import { describe, expect, it } from 'bun:test';
import {
  appStateBelowEdit,
  appStateFrameGrant,
  appStateViewer,
  appStateViewerRole,
  refuseAppState,
} from '../src/app-state/gate.ts';
import {
  APP_STATE_TOKEN_TTL_MS,
  appStateTokenKey,
  checkAppStateToken,
  mintAppStateToken,
} from '../src/app-state/token.ts';
import { appVoiceTokenKey, mintAppVoiceToken } from '../src/app-voice/token.ts';

const KEY = appStateTokenKey('a'.repeat(64));
const NOW = 1_800_000_000_000;

describe('the app state token', () => {
  it('names the board, the doc, the viewer and the role', () => {
    const { token, expiresAt } = mintAppStateToken(KEY, 'w-1', 'd-map', 'p-riverbend', 'edit', NOW);
    expect(token.startsWith('as1.')).toBe(true);
    expect(expiresAt).toBe(NOW + APP_STATE_TOKEN_TTL_MS);
    expect(checkAppStateToken(KEY, token, 'w-1', 'd-map', NOW)).toEqual({
      ok: true,
      viewer: 'p-riverbend',
      role: 'edit',
    });
  });

  it('refuses another doc, another board, an expired token and another key', () => {
    const { token } = mintAppStateToken(KEY, 'w-1', 'd-map', 'p-riverbend', 'view', NOW);
    expect(checkAppStateToken(KEY, token, 'w-1', 'd-other', NOW).ok).toBe(false);
    expect(checkAppStateToken(KEY, token, 'w-2', 'd-map', NOW).ok).toBe(false);
    expect(
      checkAppStateToken(KEY, token, 'w-1', 'd-map', NOW + APP_STATE_TOKEN_TTL_MS + 1).ok,
    ).toBe(false);
    expect(
      checkAppStateToken(appStateTokenKey('b'.repeat(64)), token, 'w-1', 'd-map', NOW).ok,
    ).toBe(false);
  });

  it('is not opened by an app voice token for the same doc', () => {
    const voice = mintAppVoiceToken(appVoiceTokenKey('a'.repeat(64)), 'w-1', 'd-map', NOW);
    expect(checkAppStateToken(KEY, voice.token, 'w-1', 'd-map', NOW).ok).toBe(false);
    expect(checkAppStateToken(KEY, null, 'w-1', 'd-map', NOW).ok).toBe(false);
  });
});

describe('who is handed which role', () => {
  const base = {
    visitor: false,
    member: false,
    belowEdit: false,
    mustSignIn: false,
    frameGrant: null,
  };
  it('the owner on this machine and an editor member write', () => {
    expect(appStateViewerRole(base)).toBe('edit');
    expect(appStateViewerRole({ ...base, visitor: true, member: true })).toBe('edit');
  });
  it('a commenter, a read-only member and a share visitor only read', () => {
    expect(appStateViewerRole({ ...base, visitor: true, member: true, belowEdit: true })).toBe(
      'view',
    );
    expect(appStateViewerRole({ ...base, visitor: true })).toBe('view');
  });
  it('a browser that proved nobody where sign-in is required only reads', () => {
    expect(appStateViewerRole({ ...base, mustSignIn: true })).toBe('view');
  });
  it('a frame whose ticket names an editing reader writes as that reader', () => {
    const riverbend = { id: 'p-riverbend', name: 'Riverbend' };
    const owner = () => ({ id: 'known-owner', name: 'Harborlight Owner' });
    const framed = { ...base, mustSignIn: true, person: null, frameGrant: riverbend };
    expect(appStateViewer(framed, owner, () => 'g')).toEqual({
      ...riverbend,
      role: 'edit',
      canWrite: true,
    });
    // A visitor's frame is judged by the membership, never by a grant.
    expect(appStateViewerRole({ ...framed, visitor: true })).toBe('view');
  });
  it('writes a grant into the ticket only for an editing reader who is not a visitor', () => {
    const owner = () => ({ id: 'known-owner', name: 'Harborlight Owner' });
    const riverbend = { id: 'p-riverbend', name: 'Riverbend' };
    expect(appStateFrameGrant({ ...base, person: riverbend }, owner)).toEqual(riverbend);
    expect(appStateFrameGrant({ ...base, person: null }, owner)).toEqual(owner());
    expect(appStateFrameGrant({ ...base, person: null, mustSignIn: true }, owner)).toBeUndefined();
    expect(
      appStateFrameGrant({ ...base, person: riverbend, visitor: true, member: true }, owner),
    ).toBeUndefined();
  });
  it('names the proven person, else the owner here, else a guest', () => {
    const owner = () => ({ id: 'known-owner', name: 'Harborlight Owner' });
    const guest = () => 'guest-1';
    const riverbend = { id: 'p-riverbend', name: 'Riverbend' };
    expect(appStateViewer({ ...base, person: riverbend }, owner, guest)).toEqual({
      ...riverbend,
      role: 'edit',
      canWrite: true,
    });
    expect(appStateViewer({ ...base, person: null }, owner, guest).id).toBe('known-owner');
    // Where sign-in is required, a page that proved nobody is not the owner.
    expect(appStateViewer({ ...base, person: null, mustSignIn: true }, owner, guest)).toEqual({
      id: 'guest-1',
      name: 'Guest',
      role: 'view',
      canWrite: false,
    });
    expect(appStateViewer({ ...base, visitor: true, person: null }, owner, guest)).toEqual({
      id: 'guest-1',
      name: 'Guest',
      role: 'view',
      canWrite: false,
    });
  });
});

describe('a visitor below edit', () => {
  it('writes nothing only on a board that enforces roles, as the serve decides', () => {
    for (const role of ['view', 'comment'] as const) {
      expect(appStateBelowEdit(role, 'enforce')).toBe(true);
      expect(appStateBelowEdit(role, 'report-only')).toBe(false);
    }
    for (const role of ['edit', 'owner'] as const) {
      expect(appStateBelowEdit(role, 'enforce')).toBe(false);
    }
  });
});

describe('the upgrade', () => {
  const ok = { ok: true as const, viewer: 'p-riverbend', role: 'edit' as const };
  const u = { origin: 'null', originAllowed: false, frameOrigin: null, token: ok };
  it('opens from an opaque frame with a good token', () => {
    expect(refuseAppState(u)).toBeNull();
  });
  it('refuses another site, then a bad token', () => {
    expect(refuseAppState({ ...u, origin: 'https://elsewhere.example' })?.status).toBe(403);
    expect(refuseAppState({ ...u, token: { ok: false, reason: 'expired' } })?.status).toBe(401);
  });
});
