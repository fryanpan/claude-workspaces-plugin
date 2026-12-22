/** One reload inside the copy's save window, as `doc-save-race-browser-driver.ts` measured it. */
export interface SaveRaceTry {
  /** The words typed offline for this try. */
  words: string;
  /** Whether the words were on screen when the reload was sent. */
  onScreenBeforeReload: boolean;
  /** Milliseconds from sending the typing to sending the reload. */
  typedToReloadMs: number;
  /** The CPU slowdown this try typed and reloaded at. */
  cpuSlowdown: number;
  /** Whether the reload went out inside the full save's debounce. A try
   *  outside it tested nothing and was run again, slowed less. */
  inWindow: boolean;
  /** Whether the offline page after the reload showed the words. */
  shownAfterReload: boolean;
  /** Times the words appear in the doc's file while the server was down. */
  inFileWhileOffline: number;
  /** Times the words appear in the doc's file once the page reloaded online,
   *  counted after the last try's words landed and a write-back past that. */
  inFileAfterOnline: number;
  /** Milliseconds from the online page showing the doc to the words' first
   *  sight in the file, or null when the driver stopped looking first. */
  landedAfterMs: number | null;
  /** Set for a try whose words were not in the file exactly once: as soon as
   *  the driver stopped looking, and again at the end of the run. */
  missing?: {
    atMiss: WhereWordsWere;
    atEnd?: WhereWordsWere;
    /** How long after the end the words reached the file; null for never. */
    landedLateMs?: number | null;
    afterLateWatch?: WhereWordsWere;
  };
}

/** Every place a try's words could be (`doc-save-race-browser-diagnosis.ts`). */
export interface WhereWordsWere {
  onPage: boolean;
  /** In the browser's full copy, and in the edits appended beside it. */
  inBrowserCopy: boolean;
  inBrowserEdits: boolean;
  inServerDoc: boolean;
  /** In the server's saved state on disk. */
  inYdoc: boolean;
  /** Names of the clobber backups that hold them. */
  inBackups: string[];
  inFile: boolean;
  /** Whether the server had the file open for this doc, owed it a write, or
   *  had paused it for being slow to answer (`slow-fs.ts`). */
  fileBound: boolean;
  writePending: boolean;
  filePaused: boolean;
  syncError: string | null;
  /** Socket events and server log lines since the latest cut: this try's own
   *  at the miss, the last try's at the end of the run. */
  log: string[];
}

/** What `doc-save-race-browser-driver.ts` prints for one run. */
export interface SaveRaceRun {
  /** The page's probe of the server while online: the control for the cut. */
  probeOnline: string;
  /** The same probe after every cut: each must read "failed". */
  probesOffline: string[];
  /** The CPU slowdown the first try started at. */
  cpuSlowdown: number;
  tries: SaveRaceTry[];
}

/** The identity check, which only the `identity` part plays
 *  (`doc-save-race-parts.ts`): its fields are on that part's run alone. */
export interface IdentityChange {
  /** Rows of appended edits kept for the doc before the identity changed, or
   *  null when the browser holds no such store. */
  appendedBeforeIdentityChange: number | null;
  /** The same count once a session answered as somebody else. */
  appendedAfterIdentityChange: number | null;
  /** Whether a copy written before the identity change was still there after it. */
  oldCopyAfterIdentityChange: boolean;
}
