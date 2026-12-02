/**
 * The part of a mock's frame on the reader's screen: measured by the host
 * page (`frameView`) and cut out of the frame's own visual viewport
 * (`screenBox`). The real-browser case — a phone comment box staying above
 * the shrunken screen — is `mock-keyboard.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { frameView } from '../src/mock-host-view.ts';
import { screenBox } from '../src/widget-screen.ts';

/** A frame under a 44px bar on a 430 by 932 phone. */
const FRAME = { left: 0, top: 44, width: 430, height: 834 };

describe('frameView', () => {
  it('is the whole frame when the screen holds all of it', () => {
    const vv = { offsetLeft: 0, offsetTop: 0, width: 430, height: 932 };
    expect(frameView(FRAME, vv)).toEqual([0, 0, 430, 834]);
  });

  it('stops at the top of a keyboard that covers the bottom 400px', () => {
    const vv = { offsetLeft: 0, offsetTop: 0, width: 430, height: 532 };
    expect(frameView(FRAME, vv)).toEqual([0, 0, 430, 488]);
  });

  it('follows a screen panned down and in, in the frame coordinates', () => {
    const vv = { offsetLeft: 100, offsetTop: 300, width: 215, height: 466 };
    expect(frameView(FRAME, vv)).toEqual([100, 256, 315, 722]);
  });
});

describe('screenBox', () => {
  const win = window as unknown as { cwHostView?: number[] };
  /** A phone's visual viewport, pinched and panned: happy-dom has none. */
  const VV = { offsetLeft: 20, offsetTop: 30, width: 215, height: 466 };
  beforeEach(() => {
    Object.defineProperty(window, 'visualViewport', { value: VV, configurable: true });
  });
  afterEach(() => {
    win.cwHostView = undefined;
  });

  it('is the visual viewport on a page outside a mock frame', () => {
    expect(screenBox()).toBe(VV);
  });

  it("is cut to the host's view of the frame", () => {
    win.cwHostView = [0, 100, 430, 400];
    expect(screenBox()).toEqual({ offsetLeft: 20, offsetTop: 100, width: 215, height: 300 });
  });

  it('is empty, never negative, for a frame scrolled wholly off screen', () => {
    win.cwHostView = [0, 0, 0, 0];
    expect(screenBox()).toMatchObject({ width: 0, height: 0 });
  });
});
