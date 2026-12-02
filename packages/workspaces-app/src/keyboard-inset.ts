/**
 * How much of the window the on-screen keyboard is covering, published as
 * `--kb-bottom` for anything docked to the bottom to rise by.
 *
 * iOS puts `position: fixed` elements on the LAYOUT viewport, which does not
 * shrink when the keyboard appears — so a control at `bottom: 16px`, or a
 * panel sized in `vh`, ends up behind it. The visual viewport is the one that
 * moves; this watches it and writes the difference where CSS can read it.
 *
 * It lives in its own module because BOTH entry points need it and only one
 * had it. `app.ts` (the doc surface) has published this since the composer
 * first went under the keyboard; the board — board, Home, the task panel — is a
 * separate entry and inherited none of it, which is how the task panel's
 * Comment button ended up under the bar with no scroll left to reach it.
 */

/** iOS floats a form-accessory bar (^ v Done) ABOVE the keyboard whenever a
 *  text field is focused, and `visualViewport.height` excludes the keyboard
 *  but not that bar — so a control lifted by the raw difference is still
 *  under it. With a hardware keyboard attached this bar is the whole of what
 *  covers the screen: no keyboard, still a bar. */
export const IOS_ACCESSORY = 46;

/** The visual-viewport facts this needs — narrower than the DOM type so a
 *  test can hand it two numbers. */
export interface ViewportLike {
  height: number;
  offsetTop: number;
}

/** The navigator facts the platform check reads. */
export interface PlatformLike {
  userAgent: string;
  platform?: string;
  maxTouchPoints?: number;
}

/** iPhone, iPod or iPad, in any browser (they are all WebKit there). iPadOS
 *  Safari reports a Mac, so a Mac with a touch screen counts as an iPad. */
export function isIOS(nav: PlatformLike): boolean {
  if (/iPhone|iPad|iPod/.test(nav.userAgent)) return true;
  return nav.platform === 'MacIntel' && (nav.maxTouchPoints ?? 0) > 1;
}

/** The inset, in CSS pixels. Zero means nothing is covering the bottom.
 *  `accessory` is the bar above the keyboard: iOS draws one, Android does
 *  not, and adding it there shortened every keyboard-docked panel by 46px
 *  of space the reader could see. */
export function keyboardInset(
  innerHeight: number,
  vv: ViewportLike | null,
  accessory: number = IOS_ACCESSORY,
): number {
  if (!vv) return 0;
  const kb = Math.max(0, innerHeight - vv.height - vv.offsetTop);
  return kb > 0 ? kb + accessory : 0;
}

/** Publish `--kb-bottom` now and on every viewport change. Idempotent: a
 *  second call re-registers listeners on the same element, which costs a
 *  duplicate write and nothing else. */
export function wireKeyboardInset(nav: PlatformLike = navigator): void {
  const vv = window.visualViewport;
  const accessory = isIOS(nav) ? IOS_ACCESSORY : 0;
  const apply = () => {
    const px = keyboardInset(window.innerHeight, vv, accessory);
    document.documentElement.style.setProperty('--kb-bottom', `${px}px`);
  };
  apply();
  if (vv) {
    vv.addEventListener('resize', apply);
    vv.addEventListener('scroll', apply);
  }
  window.addEventListener('orientationchange', () => setTimeout(apply, 120));
}
