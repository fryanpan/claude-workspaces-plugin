/** What `file-conflict-browser-driver.ts` prints for one conflict. */
export interface ConflictReading {
  width: number;
  /** Which part of the visible doc the caret was in. */
  caretIn: 'middle' | 'bottom';
  /** The notice's words, without its button. */
  words: string;
  /** Whether the notice was up before the file changed. */
  before: boolean;
  /** The line being typed, the caret and the scroller, before and after. */
  still: { before: TypingSpot; after: TypingSpot };
  /** Whether the notice lies over the line being typed. */
  coversLine: boolean;
  /** The same after the caret goes to a line under the notice, and whether
   *  that line was found. */
  coversNextLine: boolean;
  movedUnder: boolean;
  /** Whether all of the notice is inside the window. */
  inWindow: boolean;
  /** Keys typed with the notice up went in where the caret was. */
  typedOn: boolean;
  /** After its ✕: the notice is gone, and the next keys still go in the doc. */
  dismissed: boolean;
  typedAfterDismiss: boolean;
  /** The file holds the typed words, and not the other version's. */
  fileKeptEdit: boolean;
}

export interface TypingSpot {
  top: number;
  scroll: number;
  /** The caret's place in its text. */
  offset: number;
  inEditor: boolean;
}
