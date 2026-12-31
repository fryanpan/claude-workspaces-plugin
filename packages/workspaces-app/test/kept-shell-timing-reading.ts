/** What `kept-shell-timing-driver.ts` prints for one run. */
export interface TimedArm {
  what: string;
  /** Navigation start to the words on screen, one per load, in ms. */
  ms: number[];
}

export interface KeptShellTiming {
  /** How long the server's first reply was held back. */
  waitMs: number;
  arms: TimedArm[];
}
