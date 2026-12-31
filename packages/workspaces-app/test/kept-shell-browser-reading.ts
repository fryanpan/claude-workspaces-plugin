/** What `kept-shell-browser-driver.ts` prints for one run. */
export interface KeptShellRun {
  /** A doc opened again while the server holds back the page's HTML. */
  held: {
    /** The editor's text while the HTML was still held. */
    text: string;
    /** Page requests the browser itself made to the server by then. */
    navigations: number;
    /** Page requests a script made: the check on the server's answer. */
    asks: number;
  };
  /** The same doc opened when the server refuses its page. */
  refused: {
    answer: string;
    /** The body of the page the reader ended on. */
    landed: string;
    path: string;
    navigations: number;
    asks: number;
  }[];
  /** The doc's text once the server answers again. */
  readmitted: string;
  /** The first open after a deploy, with nobody touching the page. */
  deployed: { entries: string[]; notice: boolean; text: string };
  /** The first open after a deploy, with a sentence typed before the server's
   *  answer arrives. */
  typed: {
    /** Pages loaded by the time the notice showed. */
    pages: number;
    text: string;
    /** After the notice's own Reload. */
    entries: string[];
    textAfterReload: string;
  };
  /** The first code file opened here, just after a deploy, by a reader who
   *  clicks before the server answers. No build's code view was kept. */
  code: { text: string; navigations: number };
  /** A board never opened here, while the server holds back its HTML. */
  board: { shown: string | null; navigations: number; title: string };
  /** A load report from that board, saying it started from the kept page. */
  reported: boolean;
}
