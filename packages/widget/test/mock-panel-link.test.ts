/**
 * The frame's end of the line to the host page's comment list
 * (`mock-panel-link.ts`): only the window holding the frame, at the board's
 * origin, is heard, and only a thread id crosses either way.
 */
import { describe, expect, it } from 'vitest';
import { linkHostPanel } from '../src/mock-panel-link.ts';

const BOARD = 'https://harborlight.test';

function frameWindow() {
  const parent = {};
  const heard: Array<{ type: string; detail?: unknown }> = [];
  let listener: ((ev: MessageEvent) => void) | null = null;
  const win = {
    parent,
    addEventListener: (type: string, fn: (ev: MessageEvent) => void) => {
      if (type === 'message') listener = fn;
    },
    dispatchEvent: (ev: Event) => heard.push({ type: ev.type, detail: (ev as CustomEvent).detail }),
  } as unknown as Window & typeof globalThis & { cwHostList?: boolean };
  const posted: unknown[] = [];
  const link = linkHostPanel(win, BOARD, (m) => posted.push(m));
  const send = (data: unknown, from: { source?: unknown; origin?: string } = {}) =>
    listener?.({
      data,
      source: 'source' in from ? from.source : parent,
      origin: from.origin ?? BOARD,
    } as MessageEvent);
  return { win, heard, posted, link, send };
}

describe('the frame and the host page’s comment list', () => {
  it('takes the host’s word that it lists the threads, and a thread it picked', () => {
    const f = frameWindow();
    f.send({ cw: 'host-list' });
    expect(f.win.cwHostList).toBe(true);
    f.send({ cw: 'thread', id: 't-ferry_1' });
    expect(f.heard).toEqual([
      { type: 'cw-host-list', detail: undefined },
      { type: 'cw-thread', detail: 't-ferry_1' },
    ]);
  });

  it('gives the frame its own view back when the host takes its list down', () => {
    const f = frameWindow();
    f.send({ cw: 'host-list' });
    f.send({ cw: 'host-unlist' }, { origin: 'https://riverbend.example' });
    expect(f.win.cwHostList).toBe(true);
    f.send({ cw: 'host-unlist' });
    expect(f.win.cwHostList).toBe(false);
  });

  it('hears nothing from another window, another origin, or an id that is not one', () => {
    const f = frameWindow();
    f.send({ cw: 'host-list' }, { source: {} });
    f.send({ cw: 'host-list' }, { origin: 'https://riverbend.example' });
    f.send({ cw: 'host-list' }, { origin: 'null' });
    f.send({ cw: 'thread', id: '"><img src=x>' });
    f.send({ cw: 'thread', id: 'x'.repeat(201) });
    f.send({ cw: 'thread', id: 7 });
    expect(f.win.cwHostList).toBeUndefined();
    expect(f.heard).toEqual([]);
  });

  it('tells the host a tapped pin’s thread id, and nothing that is not one', () => {
    const f = frameWindow();
    f.link.pin('t-saltmarsh');
    f.link.pin('<b>');
    expect(f.posted).toEqual([{ cw: 'pin', thread: 't-saltmarsh' }]);
  });
});
