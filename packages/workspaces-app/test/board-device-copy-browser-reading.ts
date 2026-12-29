/** What `board-device-copy-browser-driver.ts` prints and its test reads. */

/** One opening of the board with its data held back, then let through. */
export interface Visit {
  /** The known task titles seen at any moment before the data was let in. */
  saw: string[];
  /** The titles on screen once the newest one showed. */
  after: string[];
  /** Documents started from the release until then. */
  reloads: number;
}

export interface DeviceCopyRun {
  /** Tasks renamed, archived and added while the board was closed. */
  changed: Visit;
  /** That load's report, as the server kept it. */
  report: Record<string, unknown>;
  /** Client ids the board's doc kept through the rebuild. */
  sharedClients: number[];
  /** Opened after the server rebuilt the board's doc. */
  rebuilt: Visit;
  /** The copy on the device once the page knew it was Bob. */
  keptForBob: { who: string } | null;
  bob: Visit;
  beforeSignOut: { who: string } | null;
  keptAfterSignOut: { who: string } | null;
  signedOut: Visit;
}
