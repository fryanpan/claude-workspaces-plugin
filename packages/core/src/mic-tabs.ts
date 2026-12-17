/**
 * Which other tabs of this browser have a Workspaces microphone on.
 *
 * A meeting recording on 17 Nov picked up twenty minutes of an unrelated
 * call, because a second tab of the same browser had the mic open too. The
 * owner chose a warning, not a block (2026-12-16): a tab that starts the mic
 * while another tab already has it says so and names that tab's meeting or
 * page, and the tab that had it first shows a smaller note.
 *
 * The protocol, over one same-origin `BroadcastChannel`:
 *   - `on`   — this tab just turned the mic on. It is also the question "who
 *              already has it?", so a tab that opens later needs no record
 *              of what was said before it loaded.
 * Both `on` and `here` carry `since`, when the sender's mic went on, and the
 * earlier one is "first" — so a page move in the first tab (unload, then the
 * next page reopens the mic) keeps it first; see `MIC_TABS_CARRY_MS`.
 *   - `here` — the answer from every tab that holds the mic, to the asker.
 *   - `off`  — this tab's mic is off (sent on stop, and as the page hides).
 * A tab not holding the mic answers nothing and keeps nothing: a stale entry
 * can only come from a tab that crashed while holding the mic, and that
 * entry ends with the asker's own stop.
 *
 * `createAudioPump` (`pcm-audio.ts`) is the one place that opens a mic graph
 * for every caller — the meeting, the lead chat's voice and the widget mic —
 * so it is the one place that calls `acquire`. A tab counts its holds, so a
 * meeting whose capture reopens (new graph up, then old one down) stays on.
 */

export interface MicTabHolder {
  id: string;
  /** The holder's meeting or page, in the words the notice shows. */
  label: string;
}

export interface MicTabsState {
  /** Whether this tab has a mic on. */
  holding: boolean;
  /** Tabs that had the mic on when this tab turned it on. */
  before: MicTabHolder[];
  /** Tabs that turned the mic on while this tab had it. */
  after: MicTabHolder[];
}

/** `since`: when the sender's mic went on, which decides who was first. */
type Msg =
  | { t: 'on'; id: string; label: string; since: number }
  | { t: 'here'; id: string; label: string; since: number; to: string }
  | { t: 'off'; id: string };

/** The part of `BroadcastChannel` this module uses. */
export interface MicTabsChannel {
  postMessage(msg: unknown): void;
  onmessage: ((ev: MessageEvent) => void) | null;
  unref?: () => void;
}

export interface MicTabs {
  /** A mic graph is open. Returns its release; calling it twice is harmless. */
  acquire(): () => void;
  state(): MicTabsState;
  subscribe(fn: (s: MicTabsState) => void): () => void;
  /** What other tabs are told this tab is — a meeting's title, say. `null`
   *  goes back to the page's title. */
  setLabel(label: string | null): void;
}

export const MIC_TABS_CHANNEL = 'cw-mic-tabs';

export interface MicTabsOpts {
  /** Opened on the first `acquire`; `null` where the browser has none. */
  open?: () => MicTabsChannel | null;
  id?: string;
  /** The label when none was set. */
  pageLabel?: () => string;
  /** Where `pagehide` and `pageshow` are heard. */
  window?: Pick<Window, 'addEventListener'>;
  /** Where `visibilitychange` is heard, and whether the page shows. */
  document?: Pick<Document, 'addEventListener' | 'visibilityState'>;
  /** The tab's session storage, which carries `since` across a page move. */
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  now?: () => number;
  /** Runs `fn` after `ms`; returns its cancel. Injected by tests. */
  schedule?: (fn: () => void, ms: number) => () => void;
}

/**
 * How long a released mic still counts as on. The lead's voice pauses its
 * mic while an answer plays and opens it again after; without this every
 * answer would tell the other tabs "off" then "on", and their notices would
 * blink.
 */
export const MIC_TABS_OFF_GRACE_MS = 3_000;

/** How long a tab asked again has to answer before it is taken for gone. */
export const MIC_TABS_ANSWER_MS = 1_000;

function defaultSchedule(fn: () => void, ms: number): () => void {
  const t = setTimeout(fn, ms) as unknown as { unref?: () => void };
  t.unref?.();
  return () => clearTimeout(t as unknown as ReturnType<typeof setTimeout>);
}

/**
 * A page move unloads the page and its mic, and the next page of the same tab
 * opens it again within a few seconds. Inside this window the new page keeps
 * the old one's `since`, so the tab that was first stays first.
 */
export const MIC_TABS_CARRY_MS = 15_000;
const SINCE_KEY = 'cw.mic-tabs.since';

function defaultStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

function defaultOpen(): MicTabsChannel | null {
  if (typeof BroadcastChannel !== 'function') return null;
  return new BroadcastChannel(MIC_TABS_CHANNEL) as BroadcastChannel & { unref?: () => void };
}

function defaultPageLabel(): string {
  if (typeof document === 'undefined') return 'another page';
  return document.title.trim() || 'another Workspaces page';
}

export function createMicTabs(opts: MicTabsOpts = {}): MicTabs {
  const id = opts.id ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const pageLabel = opts.pageLabel ?? defaultPageLabel;
  let label: string | null = null;
  let channel: MicTabsChannel | null | undefined;
  let holds = 0;
  /** The cancel of an `off` waiting out `MIC_TABS_OFF_GRACE_MS`. */
  let pendingOff: (() => void) | null = null;
  const schedule = opts.schedule ?? defaultSchedule;
  /** Holding, or released inside the grace window. */
  const live = (): boolean => holds > 0 || pendingOff !== null;
  let since = 0;
  const now = opts.now ?? Date.now;
  const storage = opts.storage === undefined ? defaultStorage() : opts.storage;
  const keep = (released: number | null): void => {
    try {
      storage?.setItem(SINCE_KEY, JSON.stringify({ since, released }));
    } catch {
      // Unkept, a page move counts as a fresh start.
    }
  };
  const carried = (): number | null => {
    try {
      const kept = JSON.parse(storage?.getItem(SINCE_KEY) ?? 'null') as {
        since?: unknown;
        released?: unknown;
      } | null;
      if (typeof kept?.since !== 'number' || typeof kept.released !== 'number') return null;
      return now() - kept.released <= MIC_TABS_CARRY_MS ? kept.since : null;
    } catch {
      return null;
    }
  };
  const others = new Map<string, MicTabHolder & { before: boolean }>();
  const fns = new Set<(s: MicTabsState) => void>();

  const state = (): MicTabsState => {
    const all = [...others.values()];
    const pick = (before: boolean) =>
      all.filter((o) => o.before === before).map(({ id: i, label: l }) => ({ id: i, label: l }));
    return { holding: live(), before: pick(true), after: pick(false) };
  };
  const changed = (): void => {
    const s = state();
    for (const fn of fns) fn(s);
  };
  const send = (msg: Msg): void => {
    try {
      channel?.postMessage(msg);
    } catch {
      // A closed channel: nobody else can be told, and nothing here depends on it.
    }
  };
  const myLabel = (): string => label || pageLabel() || 'another page';

  /** Whether the other tab's mic went on before this one's. */
  const first = (other: { id: string; since: number }): boolean =>
    other.since < since || (other.since === since && other.id < id);
  const receive = (msg: Msg): void => {
    if (!msg || typeof msg !== 'object' || msg.id === id || !live()) return;
    if (msg.t === 'on' || msg.t === 'here') {
      if (msg.t === 'here' && msg.to !== id) return;
      if (msg.t === 'on') send({ t: 'here', id, label: myLabel(), since, to: msg.id });
      if (typeof msg.since !== 'number') return;
      unanswered.delete(msg.id);
      others.set(msg.id, { id: msg.id, label: String(msg.label), before: first(msg) });
    } else if (msg.t === 'off') {
      if (!others.delete(msg.id)) return;
    } else {
      return;
    }
    changed();
  };

  /** Tabs asked again that have not answered yet. */
  let unanswered = new Set<string>();
  /**
   * Ask again who has the mic. Every tab known now must answer within
   * `MIC_TABS_ANSWER_MS` or is dropped; the list is not cleared meanwhile, so
   * the notice does not blink.
   */
  const ask = (): void => {
    if (!live()) return;
    unanswered = new Set(others.keys());
    send({ t: 'on', id, label: myLabel(), since });
    schedule(() => {
      let dropped = false;
      for (const gone of unanswered) dropped = others.delete(gone) || dropped;
      unanswered = new Set();
      if (dropped) changed();
    }, MIC_TABS_ANSWER_MS);
  };

  const ensureChannel = (): void => {
    if (channel !== undefined) return;
    try {
      channel = (opts.open ?? defaultOpen)();
    } catch {
      channel = null;
    }
    if (!channel) return;
    // A Node or Bun test process must not be kept alive by a channel it
    // opened as a side effect of a fake audio graph.
    channel.unref?.();
    channel.onmessage = (ev) => receive(ev.data as Msg);
    const win = opts.window ?? (typeof window === 'undefined' ? undefined : window);
    if (typeof win?.addEventListener !== 'function') return;
    win.addEventListener('pagehide', () => {
      if (live()) send({ t: 'off', id });
    });
    // Back from the back-forward cache still holding the mic: say so again.
    win.addEventListener('pageshow', (ev) => {
      if ((ev as PageTransitionEvent).persisted) ask();
    });
    // A tab that crashed never said `off`. Coming back to this tab asks
    // again, and only the tabs that answer are kept.
    const doc = opts.document ?? (typeof document === 'undefined' ? undefined : document);
    if (typeof doc?.addEventListener !== 'function') return;
    doc.addEventListener('visibilitychange', () => {
      if (doc.visibilityState === 'visible') ask();
    });
  };

  return {
    acquire() {
      ensureChannel();
      holds += 1;
      if (holds === 1 && pendingOff) {
        // Back inside the grace window: the other tabs never heard it go.
        pendingOff();
        pendingOff = null;
        keep(null);
      } else if (holds === 1) {
        others.clear();
        since = carried() ?? now();
        keep(null);
        send({ t: 'on', id, label: myLabel(), since });
        changed();
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holds -= 1;
        if (holds > 0) return;
        keep(now());
        pendingOff = schedule(() => {
          pendingOff = null;
          if (holds > 0) return;
          send({ t: 'off', id });
          others.clear();
          changed();
        }, MIC_TABS_OFF_GRACE_MS);
      };
    },
    state,
    subscribe(fn) {
      fns.add(fn);
      return () => fns.delete(fn);
    },
    setLabel(next) {
      if (label === next) return;
      label = next;
      // Holders answer an `on` with their own, so a repeat only renames.
      if (live()) send({ t: 'on', id, label: myLabel(), since });
    },
  };
}

/**
 * This window's, made on first use: the one `createAudioPump` reports to and
 * the notice reads. One per WINDOW rather than per bundle: a mock page loads
 * the lead chat and the widget's mock host as separate builds, and two
 * instances there would name their own page as "another tab".
 */
export function micTabs(): MicTabs {
  const g = globalThis as { __cwMicTabs?: MicTabs };
  g.__cwMicTabs ??= createMicTabs();
  return g.__cwMicTabs;
}
