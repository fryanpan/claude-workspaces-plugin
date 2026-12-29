/**
 * `board-presence-strip.ts`: the plain strip at once, then the Web Awesome one
 * in its place when its chunk has loaded.
 *
 * The board-level cases are `presence-strip-webawesome.test.ts`; these pin
 * the parts a boot cannot reach on purpose: a load that ends after the strip
 * is gone, and a chunk that fails to load.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PresenceChip } from '../src/board/board-presence-model.ts';
import { type WaStrip, mountBoardPresence, stripToast } from '../src/board/board-presence-strip.ts';
import { presenceData } from '../src/board/presence-island.tsx';

const tick = () => new Promise((r) => setTimeout(r, 0));

const alice: PresenceChip = {
  key: 'p-Alice',
  label: 'Alice',
  kind: 'person',
  where: 'board',
  title: 'Alice · in board · just now',
};

/** A stand-in for the Web Awesome module whose load the test ends. */
function deferredLoad() {
  const loads: Array<(ok: boolean) => void> = [];
  const mounted: string[] = [];
  const toasts: string[] = [];
  const load = () =>
    new Promise<WaStrip>((resolve, reject) => {
      loads.push((ok) =>
        ok
          ? resolve({
              mountWaPresenceIsland: (host) => {
                const marker = document.createElement('i');
                marker.className = 'stand-in-wa';
                host.appendChild(marker);
                mounted.push('wa');
                return () => marker.remove();
              },
              showWaToast: (message) => toasts.push(message),
            })
          : reject(new Error('chunk 404')),
      );
    });
  return { load, loads, mounted, toasts };
}

let host: HTMLElement;
let dispose: () => void = () => {};
beforeEach(() => {
  presenceData.value = { chips: [alice], followedKey: null };
  host = document.createElement('div');
  host.className = 'board-presence board-people';
  document.body.appendChild(host);
});
afterEach(() => {
  dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const face = () =>
  host.querySelector('.stand-in-wa')
    ? 'wa'
    : host.querySelector('.board-presence-circle')
      ? 'plain'
      : 'none';
const mount = (load?: () => Promise<WaStrip>) => {
  dispose = mountBoardPresence(host, { onTap: vi.fn(), onLongPress: vi.fn() }, load);
};

describe('mountBoardPresence', () => {
  it('draws the plain strip while the chunk loads, then the loaded one in its place', async () => {
    const d = deferredLoad();
    mount(d.load);
    await tick();
    expect(face()).toBe('plain');

    d.loads[0]?.(true);
    await tick();
    expect(face()).toBe('wa');
    expect(host.querySelector('.board-presence-circle')).toBeNull();
  });

  it('shows the strip’s toasts in the face the strip is drawn in', async () => {
    const d = deferredLoad();
    const board: string[] = [];
    const boardToast = (m: string) => board.push(m);
    mount(d.load);
    stripToast('Stopped following', boardToast);

    d.loads[0]?.(true);
    await tick();
    stripToast('Stopped following Alice', boardToast);

    dispose();
    stripToast('Also here: Bob', boardToast);

    expect(board).toEqual(['Stopped following', 'Also here: Bob']);
    expect(d.toasts).toEqual(['Stopped following Alice']);
  });

  it('draws nothing when the load ends after the strip is gone', async () => {
    const d = deferredLoad();
    mount(d.load);
    dispose();
    d.loads[0]?.(true);
    await tick();
    expect(face()).toBe('none');
    expect(d.mounted).toEqual([]);
  });

  it('keeps the plain strip when the chunk fails to load', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const d = deferredLoad();
    mount(d.load);
    d.loads[0]?.(false);
    await tick();
    expect(face()).toBe('plain');
    expect(errors).toHaveBeenCalled();
  });
});
