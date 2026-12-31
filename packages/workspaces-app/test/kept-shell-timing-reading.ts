/** What `kept-shell-timing-driver.ts` prints for one run. */
export interface Loads {
  /** Navigation start to the words on screen, one per load, in ms. */
  ms: number[];
  /** Navigation start to the session's answer, or -1 with none by then. */
  sessionMs: number[];
}

export interface TimedArm extends Loads {
  what: string;
}

export interface KeptShellTiming {
  /** How long the server's first reply was held back. */
  waitMs: number;
  arms: TimedArm[];
}
