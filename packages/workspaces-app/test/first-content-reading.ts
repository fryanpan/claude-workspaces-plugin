/**
 * What `first-content-browser-driver.ts` reads off one page load, and the
 * arithmetic on it. Every time is milliseconds from navigation start.
 */

/** One request, or one half of a socket's opening. */
export interface Trip {
  name: string;
  /** When the page asked for it, queued or not. */
  asked: number;
  /** When it went out on a connection. */
  start: number;
  end: number;
}

export interface PageLoad {
  /** When the reader's content was on screen; null when it never was. */
  contentMs: number | null;
  /** How long the page's own request waited for its first byte. */
  pageWaitMs: number;
  /** When the page's HTML had arrived in full. */
  pageEndMs: number;
  /** Every request that had finished, and a socket's opening and first sync. */
  trips: Trip[];
  /** A mock only: when its frame was given an address to load. */
  frameAskedMs: number | null;
  /** A mock only: the window width its own first script read. */
  mockWidth: number | null;
  /** The page's own window width, which a mock's frame fills. */
  windowWidth: number;
}

export type Page = 'board' | 'mock';
export type Cache = 'cold' | 'warm';

/** What the driver's `loads` part prints. */
export interface FirstContentRun {
  roundTripMs: number;
  runs: number;
  /** The addresses of the board bundle and the chunks it imports statically. */
  boardEntry: string;
  boardChunks: string[];
  /** The board's address, for telling its own reads apart. */
  boardPath: string;
  loads: Record<`${Page} ${Cache}`, PageLoad[]>;
}

/** What its `held` part prints. */
export interface HeldContentRun {
  /** A board opened in a browser whose sockets never open. */
  boardWithoutSocket: PageLoad;
  /** Loads of a mock whose host page is never answered for its stylesheets. */
  mockBeforeStyles: PageLoad[];
}

/**
 * The longest run of requests before `until` that each began after the one
 * before it had ended, the page itself included: how many round trips the
 * content waited for one after another. An answer that took under
 * `0.8 * roundTripMs` came from the browser's cache and made no trip.
 */
export function tripsInSeries(load: PageLoad, roundTripMs: number): string[] {
  const until = load.contentMs;
  if (until === null) return [];
  const real = load.trips
    .filter((t) => t.end <= until && t.end - t.start >= roundTripMs * 0.8)
    .sort((a, b) => a.end - b.end);
  const best: string[][] = [];
  real.forEach((t, i) => {
    let before: string[] = ['page'];
    for (let j = 0; j < i; j++) {
      const chain = best[j];
      const prev = real[j];
      if (chain && prev && prev.end <= t.start && chain.length > before.length) before = chain;
    }
    best.push([...before, t.name]);
  });
  return best.reduce((a, b) => (b.length > a.length ? b : a), ['page']);
}

export function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] ?? Number.NaN) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
}

/** The width each load's mock read first, and its window's. */
const widths = (loads: PageLoad[]): string =>
  loads.map((l) => `${l.mockWidth}/${l.windowWidth}`).join(' ');

/** The lines a CI log carries for the `held` part. */
export function heldContentLines(run: HeldContentRun): string {
  const without = run.boardWithoutSocket.contentMs;
  return [
    `Board with no socket: ${without === null ? 'never shown' : `${Math.round(without)} ms`}`,
    `Width the mock's first script read / its window, styles held: ${widths(run.mockBeforeStyles)}`,
  ].join('\n');
}

/** The table a CI log carries, one row per page and cache state. */
export function firstContentTable(run: FirstContentRun): string {
  const rows = Object.entries(run.loads).map(([name, loads]) => {
    const times = loads.map((l) => l.contentMs).filter((t): t is number => t !== null);
    const chains = loads.map((l) => tripsInSeries(l, run.roundTripMs));
    const longest = chains.reduce((a, b) => (b.length > a.length ? b : a), []);
    return (
      `| ${name} | ${times.length}/${loads.length} | ${Math.round(median(times))} | ` +
      `${Math.round(Math.min(...times))}-${Math.round(Math.max(...times))} | ` +
      `${median(chains.map((c) => c.length))} | ${longest.join(' > ')} |`
    );
  });
  const frame = (loads: PageLoad[]) => {
    const trips = loads.flatMap((l) => l.trips.filter((t) => t.name === 'frame'));
    return `${Math.round(median(trips.map((t) => t.asked)))} / ${Math.round(median(trips.map((t) => t.end)))}`;
  };
  return [
    '| load | shown | median ms | range ms | trips in series | longest series |',
    '|---|---|---|---|---|---|',
    ...rows,
    `The mock's frame, median ms asked for / started: cold ${frame(run.loads['mock cold'])}; ` +
      `warm ${frame(run.loads['mock warm'])}`,
    `Width the mock's first script read / its window: cold ${widths(run.loads['mock cold'])}; ` +
      `warm ${widths(run.loads['mock warm'])}`,
  ].join('\n');
}
