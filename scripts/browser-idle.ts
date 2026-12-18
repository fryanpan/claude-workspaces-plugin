/**
 * Waiting for a page to finish what an input started, in place of a fixed
 * sleep after every tap.
 *
 * `idle(cdp, atMost)` returns once the page has nothing left to do that a
 * sleep of `atMost` ms would have seen done: no timer due in that window, no
 * request or socket still opening, no transition that ends inside it, no
 * scroll still moving and no tap still owed its click, for `CALM_FRAMES`
 * frames in a row. A page that never goes quiet gets the whole `atMost`,
 * which is the sleep this replaces.
 *
 * It cannot see a page that moves by drawing frame after frame. A case that
 * says something stays put for a time must sleep that time.
 *
 * Nor can it see news from outside the page: a frame on an open socket, or a
 * module still arriving for an `import()`. So use it for a
 * page that holds all it needs, as a widget driver's file does. A page
 * served by the board draws in stages from both, and looked idle before its
 * comments were drawn (1 run of 13). Wait there for what the news draws.
 */
import type { Cdp } from './headless-chrome.ts';

/** Frames in a row with nothing pending. The first draws the change, and the
 *  next two let a chain of frame callbacks and observers run after it. */
export const CALM_FRAMES = 3;

/** Runs in the page before its own scripts, so every timer is counted. */
const WATCH = `(() => {
  if (window.__cwIdle) return;
  const real = { set: window.setTimeout.bind(window), raf: window.requestAnimationFrame.bind(window) };
  const now = () => performance.now();
  const timers = new Map();
  const every = new Map(); // when each interval is next due
  const call = (fn, args) => {
    if (typeof fn === 'function') fn(...args); else (0, eval)(String(fn));
  };
  const wrapClear = (name, map) => {
    const f = window[name].bind(window);
    window[name] = (id) => { map.delete(id); f(id); };
  };
  window.setTimeout = (fn, ms, ...args) => {
    const id = real.set(() => {
      timers.delete(id);
      call(fn, args);
    }, ms);
    timers.set(id, now() + (Number(ms) || 0));
    return id;
  };
  wrapClear('clearTimeout', timers);
  const setEvery = window.setInterval.bind(window);
  window.setInterval = (fn, ms, ...args) => {
    const gap = Number(ms) || 0;
    const id = setEvery(() => {
      every.set(id, now() + gap);
      call(fn, args);
    }, ms);
    every.set(id, now() + gap);
    return id;
  };
  wrapClear('clearInterval', every);
  let requests = 0;
  const realFetch = window.fetch.bind(window);
  window.fetch = (...args) => {
    requests++;
    const p = realFetch(...args);
    p.then(() => requests--, () => requests--);
    return p;
  };
  const opening = new Set();
  window.WebSocket = class extends WebSocket {
    constructor(...args) {
      super(...args);
      opening.add(this);
      for (const t of ['open', 'close']) this.addEventListener(t, () => opening.delete(this));
    }
  };
  const roots = [document];
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) {
    const root = attach.call(this, init);
    roots.push(root);
    return root;
  };
  // A finger lifted: the browser still owes the page its mouse events, unless
  // the page refused them.
  let lifted = null;
  addEventListener('touchstart', () => { lifted = null; }, { capture: true, passive: true });
  addEventListener('touchend', (e) => { lifted = e; }, { capture: true, passive: true });
  addEventListener('click', () => { lifted = null; }, true);
  let scrolled = false;
  addEventListener('scroll', () => { scrolled = true; }, { capture: true, passive: true });
  const busy = (until) => {
    const t = now();
    if (scrolled) { scrolled = false; return true; }
    if (document.readyState !== 'complete') return true;
    if (requests > 0 || opening.size > 0) return true;
    if (lifted && !lifted.defaultPrevented) return true;
    for (const at of timers.values()) if (at <= until) return true;
    for (const at of every.values()) if (at <= until) return true;
    for (const root of roots) {
      for (const a of root.getAnimations()) {
        const end = a.effect ? Number(a.effect.getComputedTiming().endTime) : 0;
        if (a.playState === 'running' && t + end - Number(a.currentTime ?? 0) <= until) return true;
      }
    }
    for (let i = 0; i < frames.length; i++) {
      try { if (frames[i].__cwBusy && frames[i].__cwBusy(until - t)) return true; } catch {}
    }
    return false;
  };
  window.__cwBusy = (within) => busy(now() + within);
  window.__cwIdle = (atMost) => new Promise((done) => {
    const until = now() + atMost;
    let calm = 0;
    real.set(() => done('at most'), atMost);
    const look = () => {
      calm = busy(until) ? 0 : calm + 1;
      if (calm >= ${CALM_FRAMES}) done('idle');
      else if (now() < until) real.raf(look);
    };
    real.raf(look);
  });
})()`;

/** Call once per page target, before the page under test is opened. */
export async function watchIdle(cdp: Cdp): Promise<void> {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: WATCH });
}

/** Wait for the page to go idle, or `atMost` ms. Says which it was. */
export async function idle(cdp: Cdp, atMost: number): Promise<'idle' | 'at most'> {
  const said = await cdp.evaluate(`window.__cwIdle(${atMost})`);
  if (said !== 'idle' && said !== 'at most') throw new Error('watchIdle(cdp) was not called');
  return said;
}
