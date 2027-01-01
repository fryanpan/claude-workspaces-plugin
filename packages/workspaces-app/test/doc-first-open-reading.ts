/** What `doc-first-open-browser-driver.ts` prints. A step it did not reach is
 *  missing. */
export interface DocFirstOpenRun {
  /** The doc's socket never got through. */
  socketHeld: { text: string; sockets: number; said: string };
  /** The doc's file, once the socket was let through. */
  typed: string;
  /** The same doc, opened again. */
  again: { bytesAsked: number };
  /** The read of a second doc's bytes never got through. */
  bytesHeld: { text: string; bytesAsked: number; said: string };
}

/** What `doc-first-open-timing-driver.ts` prints. */
export interface DocFirstOpenTiming {
  arms: Array<{
    what: string;
    /** Navigation start to the words on screen, one per load, in ms. */
    ms: number[];
    /** Navigation start to the page's script starting. */
    scriptMs: number[];
  }>;
}
