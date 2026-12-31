/** What `kept-shell-timing-driver.ts` prints for one run. */
export interface Loads {
  /** Navigation start to the words on screen, one per load, in ms. */
  ms: number[];
  /** Navigation start to the session's answer, or -1 with none by then. */
  sessionMs: number[];
  /** The last load's first requests, as `ms path` when each reached the
   *  server's end of the link. */
  first: string[];
}

export interface TimedArm extends Loads {
  what: string;
}

export interface KeptShellTiming {
  /** How long the server's first reply was held back. */
  waitMs: number;
  arms: TimedArm[];
}
