import { describe, expect, it } from 'vitest';
import {
  APP_VIEW_MAX_BYTES,
  appStateSeedJson,
  parseAppFollowMessage,
  parseAppStateClientMessage,
  parseAppStateSeed,
  parseAppView,
  parseAppViewMessage,
} from './app-state.ts';

describe('the app state wire', () => {
  it('reads set, push and delete, and nothing else', () => {
    expect(
      parseAppStateClientMessage('{"type":"set","path":"pins.a","value":1,"id":"w1"}'),
    ).toEqual({ type: 'set', path: 'pins.a', value: 1, id: 'w1' });
    expect(
      parseAppStateClientMessage('{"type":"push","path":["notes"],"value":{"t":"Riverbend"}}'),
    ).toEqual({ type: 'push', path: ['notes'], value: { t: 'Riverbend' } });
    expect(parseAppStateClientMessage('{"type":"delete","path":"pins.a"}')).toEqual({
      type: 'delete',
      path: 'pins.a',
    });
    expect(parseAppStateClientMessage('{"type":"set","path":"pins.a"}')).toBeNull();
    expect(parseAppStateClientMessage('{"type":"replace","path":"a","value":1}')).toBeNull();
    expect(parseAppStateClientMessage('{"type":"set","path":"","value":1}')).toBeNull();
    expect(parseAppStateClientMessage('not json')).toBeNull();
  });

  it('takes a view up to 2 KB and refuses a larger one', () => {
    expect(parseAppView({ center: [1, 2], zoom: 3 })).toEqual({ center: [1, 2], zoom: 3 });
    expect(parseAppView('x'.repeat(APP_VIEW_MAX_BYTES))).toBeUndefined();
    expect(parseAppView(null)).toBeUndefined();
    expect(parseAppViewMessage({ cw: 'app-view', view: { zoom: 4 }, user: true })).toEqual({
      view: { zoom: 4 },
      user: true,
    });
    expect(parseAppViewMessage({ cw: 'here', view: { zoom: 4 } })).toBeNull();
  });

  it('reads a follow request by presence key, or a stop', () => {
    expect(parseAppFollowMessage({ cw: 'app-follow', key: 'p-riverbend' })).toEqual({
      key: 'p-riverbend',
    });
    expect(parseAppFollowMessage({ cw: 'app-follow', key: null })).toEqual({ key: null });
    expect(parseAppFollowMessage({ cw: 'app-follow', key: 'javascript:x' })).toBeNull();
  });

  it('round-trips the seed, and the role decides whether it writes', () => {
    const seed = {
      socket: '/workspaces/w-1/docs/d-1/app-state',
      token: 'as1.x',
      expiresAt: 1,
      viewer: { id: 'p1', name: 'Riverbend </script>', role: 'view' as const, canWrite: true },
    };
    const json = appStateSeedJson(seed);
    expect(json).not.toContain('</script>');
    expect(parseAppStateSeed(json)?.viewer).toEqual({
      id: 'p1',
      name: 'Riverbend </script>',
      role: 'view',
      canWrite: false,
    });
    expect(parseAppStateSeed('{"socket":"/elsewhere","token":"t","expiresAt":1}')).toBeNull();
  });
});
