/**
 * A served mockup, kept live.
 *
 * The page this runs on is somebody's own HTML, served by the workspace with
 * the comment widget added on the way out (`mockup-widget.ts`). This module is
 * the second thing added: it listens for the server's `mockup.updated` frame,
 * fetches the round it names, and swaps the page's content in place — same
 * link, same scroll position, same open comment panel, same threads
 * re-anchoring onto whatever the new DOM turned out to be.
 *
 * Why in place rather than `location.reload()`. A reload throws away the
 * reviewer's scroll, every bit of state the mock's own scripts were holding,
 * and the comment panel he had open — which is precisely the "leave what you
 * are doing and go find it again" that the whole ticket is about. A reload
 * would also race the widget's socket and make every round look like a new
 * visit.
 *
 * Why not part of the widget bundle. The widget is a GUEST on other people's
 * pages — dev servers, staging sites, a page whose own scripts are not ours —
 * and a guest that replaces its host's DOM is a bug waiting for a report. This
 * behaviour only ever makes sense for a mockup the workspace itself serves, so
 * it ships as its own file, loaded only by that one route, and stays off the
 * widget's hard gzipped budget.
 *
 * It talks to the server through exactly two addresses, both of which the
 * reader could already reach: the doc's SSE stream, and the mockup's own URL
 * with a round on it.
 */

import { DRAFTS_ARRIVED } from './draft-store.ts';
import { mountEditLoader } from './edit/edit-button.ts';
import { keepPageLifted } from './mock-page-lift.ts';
import { fillPictures } from './mock-pictures.ts';
import { insertScript } from './mockup-live-scripts.ts';
import { announceRoundArrived, collectRoundState, insertRound } from './mockup-live-state.ts';
import { mountVoiceLoader } from './voice/voice-loader.ts';
import { pauseAnchorRefresh } from './widget-anchor-refresh.ts';
import { mountAsks } from './widget-ask.ts';
import { mountCommentMarkdown } from './widget-comment-markdown.ts';
import { mountHeld } from './widget-held.ts';
import { mountPageList } from './widget-page-list.ts';
import type { FeedbackWidgetEl } from './widget.ts';

interface Config {
  docId: string;
  workspaceId: string;
  /** The round on screen, or null for a mockup with no rounds recorded. */
  version: number | null;
  versions: number[];
}

/** Marks a head node this module owns, so the next swap can replace it. */
const MOCK_STYLE_ATTR = 'data-cw-mock-style';
/** Marks the version control, so the swap never eats its own chrome. */
const CONTROL_ATTR = 'data-cw-mock-versions';

function readConfig(script: HTMLScriptElement | null): Config | null {
  const d = script?.dataset;
  if (!d?.docId || !d.workspaceId) return null;
  const versions = (d.versions ?? '')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n >= 1);
  const version = d.version ? Number(d.version) : Number.NaN;
  return {
    docId: d.docId,
    workspaceId: d.workspaceId,
    version: Number.isInteger(version) ? version : null,
    versions,
  };
}

const enc = encodeURIComponent;

/**
 * This mockup's own bytes, optionally pinned to a round. The FRAME's address:
 * the plain one answers the page that holds the frame
 * (`server/src/mockup-frame.ts`), and swapping that in would nest the host.
 */
export function mockupUrl(cfg: Pick<Config, 'docId' | 'workspaceId'>, v: number | null): string {
  const base = `/workspaces/${enc(cfg.workspaceId)}/mockups/${enc(cfg.docId)}`;
  return v === null ? `${base}?cw-frame=1` : `${base}?v=${v}&cw-frame=1`;
}

/** The doc's live event stream. */
export function streamUrl(cfg: Pick<Config, 'docId' | 'workspaceId'>): string {
  return `/workspaces/${enc(cfg.workspaceId)}/docs/${enc(cfg.docId)}/events:stream`;
}

/**
 * Which nodes in the CURRENT body must survive a swap.
 *
 * The widget's host element holds the comment panel and the open thread; the
 * version control is this module's own; and the two script tags are what is
 * running. Everything else on the page is the mock, and the mock is what a
 * round replaces.
 *
 * The widget's chrome is NOT all inside its host element, which is the thing
 * this had wrong. The pin overlay is a sibling `<div>` in the light DOM —
 * deliberately, so a pin can be positioned in page coordinates — and the
 * stylesheet those pins are drawn with is another. Both carry the widget's own
 * `data-feedback-widget` marker (the light-DOM styles carry an id instead),
 * which is the same marker the widget uses to know a node is its own. Keeping
 * the host element alone left `pinLayer` pointing at a detached node, so after
 * a round every surviving thread still listed in the panel and NOT ONE had a
 * pin on the page — caught headless at 1180x820, not by any unit test, because
 * the panel row is right and only the page is wrong.
 */
const WIDGET_OWN_ATTR = 'data-feedback-widget';
const WIDGET_TAG = 'claude-feedback-widget';

function isOurs(node: Node): boolean {
  if (!(node instanceof Element)) return false;
  if (node.tagName === WIDGET_TAG.toUpperCase()) return true;
  if (node.hasAttribute(WIDGET_OWN_ATTR)) return true;
  if (node.id === 'cfw-light-styles') return true;
  if (node.hasAttribute(CONTROL_ATTR)) return true;
  if (node.tagName === 'SCRIPT') {
    const src = (node as HTMLScriptElement).getAttribute('src') ?? '';
    if (/widget\.(iife|esm)\.js|mockup-live\.js/.test(src)) return true;
  }
  return false;
}

/**
 * True for a head node that belongs to the mock rather than to the server.
 *
 * Not the widget's pin stylesheet, nor its comment list's or edit mode's,
 * which are in the head before this script starts. Claimed as round one's, the first swap took it away, and
 * every pin after that was an unstyled box with no drop, so a comment left
 * after a round showed no pin at all.
 */
function isMockHeadNode(node: Element): boolean {
  if (isOurs(node)) return false;
  if (node.tagName === 'STYLE') return true;
  return node.tagName === 'LINK' && (node.getAttribute('rel') ?? '').toLowerCase() === 'stylesheet';
}

/**
 * Replace the page's content with `html`, keeping the reader where they were.
 *
 * Exported so a test can drive the swap without a server, a stream or a real
 * round: what this function does to the DOM is the whole behaviour the ticket
 * is about, and it is the half that is hard to observe from the outside.
 */
export function swapDocument(html: string): void {
  const x = window.scrollX;
  const y = window.scrollY;
  const next = new DOMParser().parseFromString(html, 'text/html');
  // Before anything of the old round goes, so its listener can read its page.
  const kept = collectRoundState();

  // Head: drop the stylesheets the last round installed, install this one's.
  // Scoped to stylesheets because everything else in the head of a served
  // mockup was put there by the server (the Sentry meta tags and its module),
  // and removing those would take the page's monitoring with each round.
  for (const el of Array.from(document.head.querySelectorAll(`[${MOCK_STYLE_ATTR}]`))) {
    el.remove();
  }
  for (const el of Array.from(next.head.children)) {
    if (!isMockHeadNode(el)) continue;
    const copy = document.importNode(el, true) as Element;
    copy.setAttribute(MOCK_STYLE_ATTR, '');
    document.head.appendChild(copy);
  }

  // Body: everything that is not ours goes; the round's nodes take its place,
  // inserted BEFORE our own chrome so the widget's element stays last in the
  // document exactly as the server writes it.
  const keep = Array.from(document.body.childNodes).filter(isOurs);
  for (const node of Array.from(document.body.childNodes)) {
    if (!keep.includes(node)) node.remove();
  }
  const first = document.body.firstChild;
  // Per node, because one node that will not insert must not cost the reader
  // the rest of the round. A mock's script can still throw for reasons that
  // are the mock's own — its round one left something in a bad state, it
  // reads an API this browser lacks — and inserting a script RUNS it, so the
  // throw comes out of `insertBefore`. One report at the end, not one per
  // node: a round with fifty broken nodes is one broken round.
  const failures: unknown[] = [];
  // The round's start-up listeners are called once it has landed, body
  // attributes included: `<body onload>` is a `window.onload`.
  insertRound(() => {
    for (const node of Array.from(next.body.childNodes)) {
      if (isOurs(node)) continue;
      try {
        if (node instanceof HTMLScriptElement) insertScript(node, first);
        else document.body.insertBefore(document.importNode(node, true) as Node, first);
      } catch (err) {
        failures.push(err);
      }
    }
    // Body attributes too — a round that changes a class or a theme on <body>
    // would otherwise render against the previous round's.
    for (const a of Array.from(document.body.attributes)) {
      if (a.name === 'style' || next.body.hasAttribute(a.name)) continue;
      document.body.removeAttribute(a.name);
    }
    for (const a of Array.from(next.body.attributes)) {
      document.body.setAttribute(a.name, a.value);
    }
  });
  if (failures.length > 0) {
    console.error(
      `[claude-workspaces] mockup round: ${failures.length} node(s) failed to land`,
      ...failures,
    );
  }
  announceRoundArrived(kept);

  // Last, after layout has the new content and the mock has put its screen
  // back: a restore before it would be clamped against a page that is
  // momentarily empty, or still on its first screen, and land at the top.
  window.scrollTo(x, y);
}

/**
 * The version affordance: two chevrons, and nothing else.
 *
 * No caption, no chip, no round number spelled out — a reader who can move
 * backwards and forwards through the rounds does not need to be told that is
 * what the arrows do, and the project's rule is affordances over explanatory
 * text. It appears only once a second round exists, so a mockup with one round
 * carries no chrome at all.
 */
export function renderControl(state: Config, go: (v: number | null) => void): void {
  const existing = document.querySelector(`[${CONTROL_ATTR}]`);
  if (state.versions.length < 2) {
    existing?.remove();
    return;
  }
  const idx =
    state.version === null ? state.versions.length - 1 : state.versions.indexOf(state.version);
  const box = (existing as HTMLElement | null) ?? document.createElement('div');
  if (!existing) {
    box.setAttribute(CONTROL_ATTR, '');
    // The widget's own chrome, so a comment is never anchored to the
    // chevrons. In comment mode the widget's light styles also let taps
    // through them to the page underneath (`injectLightStyles`).
    box.setAttribute(WIDGET_OWN_ATTR, '');
    box.style.cssText = [
      'position:fixed',
      'left:16px',
      'z-index:2147483000',
      'display:flex',
      'gap:2px',
      'padding:2px',
      'border-radius:999px',
      'background:rgba(20,20,22,0.72)',
      'backdrop-filter:blur(6px)',
      'box-shadow:0 2px 8px rgba(0,0,0,0.25)',
      'font:600 17px/1 system-ui,sans-serif',
    ].join(';');
    document.body.appendChild(box);
  }
  box.textContent = '';
  const at = idx < 0 ? state.versions.length - 1 : idx;
  for (const [label, target] of [
    ['‹', state.versions[at - 1]],
    ['›', state.versions[at + 1]],
  ] as const) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.setAttribute('aria-label', label === '‹' ? 'Previous version' : 'Next version');
    const on = target !== undefined;
    b.disabled = !on;
    // 44px, the same touch floor the widget's own chrome holds
    // (`packages/widget/test/tap-targets.test.ts`). Bryan reviews on an iPad,
    // where a 28px chevron is a miss as often as a hit.
    b.style.cssText = [
      'all:unset',
      'width:44px',
      'height:44px',
      'display:flex',
      'align-items:center',
      'justify-content:center',
      'border-radius:999px',
      `color:${on ? '#fff' : 'rgba(255,255,255,0.28)'}`,
      `cursor:${on ? 'pointer' : 'default'}`,
    ].join(';');
    if (on) {
      b.addEventListener('click', () => {
        // The newest round is requested as "no round": that is the address
        // that keeps updating, so a reader who steps forward to the end is
        // live again rather than pinned to a number that will go stale.
        go(target === state.versions[state.versions.length - 1] ? null : target);
      });
    }
    box.appendChild(b);
  }
  liftControl();
}

/**
 * Stand the chevrons on whatever the widget's own buttons stand on.
 *
 * They sit in the same bottom corner band as the FAB, so a mock with a fixed
 * tab bar had them over its first tab. The widget already measures that bar,
 * and the keyboard, into `--cw-vv-bottom` on its host element, and the
 * review-item dock's height into `--cw-dock-h`; the chevrons are not inside
 * the host, so they read both from there rather than measuring the page a
 * second time. Without the dock's height a docked ask covered them.
 */
function liftControl(): void {
  const box = document.querySelector<HTMLElement>(`[${CONTROL_ATTR}]`);
  const host = document.querySelector<HTMLElement>(WIDGET_TAG);
  const read = (name: string) => host?.style.getPropertyValue(name) || '0px';
  if (box) box.style.bottom = `calc(16px + ${read('--cw-vv-bottom')} + ${read('--cw-dock-h')})`;
}

/** Re-lift the chevrons each time the widget writes a new offset. */
export function keepControlLifted(): void {
  const host = document.querySelector(WIDGET_TAG);
  if (host) new MutationObserver(liftControl).observe(host, { attributeFilter: ['style'] });
  liftControl();
}

/**
 * What a `mockup.updated` frame does to a reader, decided without touching the
 * DOM or the network.
 *
 * Exported because the rule it holds is the one a reviewer would notice being
 * broken and no swap or fetch could reveal: a reader who has stepped BACK to
 * an earlier round is LEFT WHERE HE PUT HIMSELF. The new round joins the
 * history so the forward chevron lights up, but nothing moves under him —
 * yanking a reader off the round he is part-way through commenting on is the
 * same interruption this whole mechanism exists to remove.
 *
 * `null` for a frame that is not JSON: a malformed frame leaves the page
 * exactly as it is rather than reloading it on a guess.
 */
export function applyUpdateFrame(
  versions: number[],
  pinned: number | null,
  data: string,
): { versions: number[]; reload: boolean } | null {
  let frame: { version?: number; versions?: { v: number }[] };
  try {
    frame = JSON.parse(data);
  } catch {
    return null;
  }
  let next = versions;
  if (Array.isArray(frame.versions)) {
    next = frame.versions.map((r) => r.v).filter((v) => Number.isInteger(v));
  } else if (typeof frame.version === 'number' && !versions.includes(frame.version)) {
    next = [...versions, frame.version];
  }
  return { versions: next, reload: pinned === null };
}

const onOlder = ({ version, versions }: Config): boolean =>
  version !== null && version !== versions[versions.length - 1];

/**
 * Wire a served mockup up to its own stream. Exported so a test can drive the
 * whole loop — frame in, round fetched, page swapped, control redrawn —
 * against a stub stream, which is the only way to see that the three halves
 * are actually connected to each other rather than merely each correct.
 */
export function startMockupLive(cfg: Config): void {
  const state: Config = { ...cfg };
  // Claim the stylesheets this page loaded with. They belong to round N, and
  // the first swap has to be able to take them away — without this the second
  // round renders under two stylesheets at once, which is how a mock ends up
  // looking like neither of its rounds.
  for (const el of Array.from(document.head.children)) {
    if (isMockHeadNode(el)) el.setAttribute(MOCK_STYLE_ATTR, '');
  }
  /** Null means "pinned to nothing" — following the newest round. */
  let pinned: number | null = null;
  // An earlier round says older words than the anchors hold, so a pin found
  // on one is not reported (`widget-anchor-refresh.ts`).
  const holdOnOlder = (): void => pauseAnchorRefresh(onOlder(state));
  holdOnOlder();

  const load = (v: number | null): void => {
    void fetch(mockupUrl(state, v), { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.text() : null))
      .then((html) => {
        if (html === null) return;
        pinned = v;
        state.version = v ?? state.versions[state.versions.length - 1] ?? null;
        holdOnOlder();
        swapDocument(html);
        renderControl(state, load);
      })
      .catch(() => {
        /* a round that will not load leaves the page exactly as it is */
      });
  };

  renderControl(state, load);
  keepControlLifted();
  // The mock's own buttons along the bottom, above a docked ask.
  keepPageLifted(document);

  const es = new EventSource(streamUrl(state));
  es.addEventListener('mockup.updated', (ev) => {
    const next = applyUpdateFrame(state.versions, pinned, (ev as MessageEvent).data as string);
    if (next === null) return;
    state.versions = next.versions;
    holdOnOlder();
    if (!next.reload) {
      renderControl(state, load);
      return;
    }
    load(null);
  });
}

/** Whether a script of the mock's own is still to run before the page is
 *  parsed, or waits for that: it may be what draws the page, so the reader may
 *  have nothing yet. */
function drawsLater(doc: Document): boolean {
  return [...doc.querySelectorAll(`script:not([${WIDGET_OWN_ATTR}])`)].some((s) =>
    s.matches('[defer][src],[type=module]')
      ? !s.hasAttribute('async')
      : /DOMContentLoaded|onload|['"`]load['"`]/.test(s.textContent ?? ''),
  );
}

// Auto-start from the tag the server wrote. `document.currentScript` is still
// the loading tag at top-level evaluation, which is the only moment it is.
const script = document.currentScript as HTMLScriptElement | null;
const parsed = readConfig(script);
if (parsed) {
  // The mic, in the history button's slot; voice feedback itself is fetched
  // from beside this script on its first tap (`voice-loader.ts`).
  // Inlined into a mock's frame, this script has no `src`; voice.js is then
  // at the widget's own static root.
  const voiceSrc = new URL(
    script?.src ? 'voice.js' : '/widget/voice.js',
    script?.src || location.href,
  ).href;
  const editSrc = new URL(script?.src ? 'edit.js' : '/widget/edit.js', script?.src || location.href)
    .href;
  const pictures = fillPictures(window);
  /** The comment controls. */
  const mount = (widget: FeedbackWidgetEl | null): void => {
    // Before the list below, which reports pins (`startMockupLive`).
    pauseAnchorRefresh(onOlder(parsed));
    mountVoiceLoader(document, voiceSrc);
    // The pencil above the mic; edit mode is fetched beside voice.js.
    mountEditLoader(document, editSrc);
    // A thread's review item, answerable in its popover.
    if (widget?.shadow) {
      mountAsks(widget);
      // Each comment's markdown, drawn rendered.
      mountCommentMarkdown(widget);
      // The panel's thread list, by page.
      mountPageList(widget);
      // A commenter's held comments, and their release.
      mountHeld(widget);
    }
  };
  const usable = (): void => window.parent.postMessage({ cw: 'usable' }, '*');
  const find = () => document.querySelector('claude-feedback-widget') as FeedbackWidgetEl | null;
  const atParsed = (run: () => void): void =>
    document.addEventListener('DOMContentLoaded', run, { once: true });
  if (document.readyState !== 'loading') {
    startMockupLive(parsed);
    mount(find());
    usable();
  } else {
    // The mock's markup is all here, and its pictures may not be, so the
    // controls do not wait for the rest of the page. Rounds do: a swap
    // cannot start while the parser is still adding to the body.
    const widget = find();
    const early = !!widget?.shadow;
    if (early) mount(widget);
    atParsed(() => {
      startMockupLive(parsed);
      if (!early) mount(find());
    });
    if (early && !drawsLater(document)) {
      // Words typed before a reload come back now, before the reader can
      // start others: load is after the last of the pictures.
      if (pictures.late) window.dispatchEvent(new Event(DRAFTS_ARRIVED));
      pictures.onFirstScreen(usable);
    } else atParsed(usable);
  }
}
