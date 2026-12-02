import { describe, expect, it } from 'vitest';
import { IOS_ACCESSORY, isIOS, keyboardInset, wireKeyboardInset } from '../src/keyboard-inset.ts';

/**
 * The bottom inset the on-screen keyboard takes, as a number anything docked
 * to the bottom of the window can be lifted by.
 *
 * It lived inside `app.ts` as a private function, which is why the BOARD never
 * had it: the board, Home and the task panel are a different entry point, and
 * a fix written into the doc app's setup reaches none of them. Extracted so
 * both entries can call the same wiring, and so the arithmetic — the part
 * that is wrong in a way no rendering test would catch — can be asserted
 * directly.
 */
describe('the keyboard inset', () => {
  it('is zero when the browser reports no visual viewport', () => {
    expect(keyboardInset(820, null)).toBe(0);
  });

  it('is zero while the visual viewport still fills the window', () => {
    expect(keyboardInset(820, { height: 820, offsetTop: 0 })).toBe(0);
  });

  it('adds the iOS form-accessory bar on top of the keyboard itself', () => {
    // visualViewport.height excludes the keyboard but NOT the ^ v Done bar
    // iOS floats above it, so a control lifted by the raw difference still
    // sits under that bar.
    expect(keyboardInset(820, { height: 500, offsetTop: 0 })).toBe(320 + IOS_ACCESSORY);
  });

  it('counts a viewport that was scrolled up out of the window', () => {
    expect(keyboardInset(820, { height: 500, offsetTop: 20 })).toBe(300 + IOS_ACCESSORY);
  });

  it('never goes negative when the viewport reports taller than the window', () => {
    expect(keyboardInset(820, { height: 900, offsetTop: 0 })).toBe(0);
  });

  it('adds no accessory bar when asked for none', () => {
    expect(keyboardInset(820, { height: 500, offsetTop: 0 }, 0)).toBe(320);
  });
});

/** Navigators as the browsers report them. iPadOS Safari reports a Mac. */
const IPHONE = {
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  platform: 'iPhone',
  maxTouchPoints: 5,
};
const IPAD_SAFARI = {
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
  platform: 'MacIntel',
  maxTouchPoints: 5,
};
const MAC = { ...IPAD_SAFARI, maxTouchPoints: 0 };
const ANDROID = {
  userAgent:
    'Mozilla/5.0 (Linux; Android 15; SM-A065F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36',
  platform: 'Linux armv81',
  maxTouchPoints: 5,
};

describe('which platform draws the accessory bar', () => {
  it('is iOS on an iPhone and on an iPad that reports itself as a Mac', () => {
    expect(isIOS(IPHONE)).toBe(true);
    expect(isIOS(IPAD_SAFARI)).toBe(true);
  });

  it('is not iOS on Android or on a Mac with no touch screen', () => {
    expect(isIOS(ANDROID)).toBe(false);
    expect(isIOS(MAC)).toBe(false);
  });
});

describe('the published --kb-bottom', () => {
  function publish(nav: typeof IPHONE): string {
    (window as unknown as { visualViewport: unknown }).visualViewport = {
      height: 500,
      offsetTop: 0,
      addEventListener: () => {},
    };
    Object.defineProperty(window, 'innerHeight', { value: 820, configurable: true });
    wireKeyboardInset(nav);
    return document.documentElement.style.getPropertyValue('--kb-bottom');
  }

  it('carries the accessory bar on iOS, so CSS can read it', () => {
    expect(publish(IPHONE)).toBe(`${320 + IOS_ACCESSORY}px`);
    expect(publish(IPAD_SAFARI)).toBe(`${320 + IOS_ACCESSORY}px`);
  });

  // Android draws no bar above its keyboard. Adding iOS's 46px there cut a
  // task panel at 133% zoom to 210px, and its comment box landed under the
  // sticky head.
  it('is the keyboard alone on Android', () => {
    expect(publish(ANDROID)).toBe('320px');
  });
});
