/**
 * Which address a mock's frame is asked for, and what follows when the one
 * without a ticket is refused. What the frame hostname answers to each is
 * `server/test/frame-grant.test.ts`; the two in a real browser are in
 * `frame-host.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { frameOriginKept } from '../../core/src/mock-tap.ts';
import { UNPROVEN, heldKey, openFrame } from '../src/mock-frame-address.ts';

const HOUR = 60 * 60_000;
const PLAIN =
  'https://harborlight.frames.test/workspaces/w-harbor/mockups/tides?cw-frame=1&cw-fg=read';
const TICKET = `${PLAIN}&cw-ft=ticket`;

describe("a mock's frame on a hostname of its own", () => {
  let now = 0;
  const keep = window.localStorage;

  const open = (data: Record<string, string> = { plainSrc: PLAIN, ticketKind: 'read' }) => {
    const load: Array<() => void> = [];
    const replaced: string[] = [];
    const reload = vi.fn();
    const frame = {
      src: '',
      dataset: { src: TICKET, ...data } as DOMStringMap,
      addEventListener: (_type: string, fn: () => void) => load.push(fn),
      contentWindow: { location: { replace: (to: string) => replaced.push(to) } },
      ownerDocument: { defaultView: { location: { reload } } },
    };
    const held = openFrame(
      frame as unknown as HTMLIFrameElement,
      'w-harbor',
      '#map',
      () => keep,
      () => now,
    );
    return {
      frame,
      replaced,
      reload,
      started: held.started,
      loaded: () => {
        for (const fn of load) fn();
        vi.runAllTimers();
      },
    };
  };

  beforeEach(() => {
    vi.useFakeTimers();
    now = 0;
    keep.clear();
  });
  afterEach(() => vi.useRealTimers());

  it('asks with a ticket until a frame has started, and without one after', () => {
    const first = open();
    expect(first.frame.src).toBe(`${TICKET}#map`);
    // One that never started proves nothing.
    expect(open().frame.src).toBe(`${TICKET}#map`);
    first.started();
    now = 5 * HOUR;
    expect(open().frame.src).toBe(`${PLAIN}#map`);
  });

  it('asks with a ticket again while the cookie has hours left, and a start without one adds no time', () => {
    open().started();
    now = 5 * HOUR;
    open().started();
    now = 6 * HOUR + 1;
    expect(open().frame.src).toBe(`${TICKET}#map`);
  });

  it('asks with a ticket when this page grants something else, or is another board', () => {
    open().started();
    expect(open({ plainSrc: PLAIN, ticketKind: 'voice' }).frame.src).toBe(`${TICKET}#map`);
    keep.removeItem(heldKey('w-harbor'));
    expect(open().frame.src).toBe(`${TICKET}#map`);
  });

  it("asks with a ticket after an app's frame took one, which replaced the cookie", () => {
    open().started();
    open({}).started();
    expect(open().frame.src).toBe(`${TICKET}#map`);
  });

  it('always asks with a ticket when the server wrote no plain address', () => {
    open({}).started();
    expect(open({}).frame.src).toBe(`${TICKET}#map`);
  });

  it('asks again in place with its ticket when the frame was refused', () => {
    open().started();
    const again = open();
    expect(again.frame.dataset[UNPROVEN]).toBe('');
    again.loaded();
    expect(again.replaced).toEqual([`${TICKET}#map`]);
    expect(again.frame.dataset[UNPROVEN]).toBeUndefined();
    expect(open().frame.src).toBe(`${TICKET}#map`);
  });

  it('loads the page again when the refusal came after the ticket had run out', () => {
    open().started();
    const slow = open();
    now += 3 * 60_000;
    slow.loaded();
    expect(slow.replaced).toEqual([]);
    expect(slow.reload).toHaveBeenCalledTimes(1);
  });

  it('leaves a frame that started alone when it loads', () => {
    open().started();
    const good = open();
    good.started();
    good.loaded();
    expect(good.replaced).toEqual([]);
    expect(good.reload).not.toHaveBeenCalled();
  });

  it("leaves the frame's origin for the next page with a link to a mock", () => {
    open();
    expect(frameOriginKept(keep)).toBe('https://harborlight.frames.test');
    open({ src: '?cw-frame=1' });
    expect(frameOriginKept(keep)).toBeNull();
  });
});
