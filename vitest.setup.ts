import { afterAll, expect, inject, vi } from 'vitest';
import { beginFile, endFile } from './vitest.leak-check.ts';

/**
 * Most files share a worker with the files before them (vitest.config.ts), so
 * each starts by making sure the worker is clean. First, before anything below
 * touches the page: this may replace it.
 */
const sharesWorker = inject('sharesWorker');
const prof = process.env.CW_PROF ? await import('./scripts/tmp-measure/prof.mjs') : null;
if (sharesWorker) await beginFile();
prof?.begin();

/**
 * `vi.waitFor` looks again every 5ms rather than every 50. Most of what the
 * suite waits for is a few turns away, so the first second look found it and
 * the rest of the 50ms was the worker standing still: hundreds of waits a run.
 * On a faked clock each look also moves the clock by the interval, so there
 * the default stays, and an interval a test names always wins.
 */
const LOOK_AGAIN = Symbol.for('cw.vitest.lookAgain');
type Waits = typeof vi & { [LOOK_AGAIN]?: true };
if (!(vi as Waits)[LOOK_AGAIN]) {
  const asked = vi.waitFor;
  vi.waitFor = (check, options) => {
    const named = typeof options === 'number' ? { timeout: options } : options;
    return asked(check, vi.isFakeTimers() ? named : { interval: 5, ...named });
  };
  (vi as Waits)[LOOK_AGAIN] = true;
}

/**
 * Composers reach their markdown editor through a dynamic `import()` — the
 * chunk is the whole Tiptap stack, and the board's bundle must not carry it.
 * A promise is the wrong shape for a test, though: a form built in one line
 * and asserted on the next would be asserted on before its editor existed,
 * and every test that touches a composer would have to know that.
 *
 * So the suite hands the composer the REAL module, synchronously. Not a
 * stand-in: a stand-in is a second implementation to keep honest, and these
 * tests are about what a person types into the box.
 *
 * …and only where there IS a document. This file runs before EVERY test file,
 * so a STATIC import of the chunk evaluated the whole Tiptap stack 429 times
 * a run — 36.5s of CPU on the measurement that produced this change, most of
 * it for files (the MCP client, the repo scripts, core) that have no DOM and
 * could never build a composer. The environment is what says which those are:
 * `environment: 'node'` has no `document`, and a ProseMirror view cannot
 * mount there at all. Loading it behind that test costs the DOM files
 * nothing and takes the whole cost off everybody else.
 */
const hasDom = typeof document !== 'undefined';

/**
 * No test page's own origin has a server behind it, so a fetch there is
 * refused without dialling out.
 *
 * happy-dom puts every test page at `http://localhost:3000`, so a relative
 * `fetch('/workspaces/…')` from code under test — a task panel's link titles,
 * a meeting strip's poll — used to open a real socket to localhost:3000 and get
 * ECONNREFUSED. 339 of them in one run of this suite, from twelve files, each
 * printed to stderr by happy-dom. The code under test already catches them:
 * this rejects the same way (a `TypeError`, as a refused fetch does) but
 * without the connect, which on a loaded machine is not free — a lost
 * `localhost` race leaks kernel TCP blocks on the Mac this suite runs on.
 *
 * Only the page's own origin: an absolute URL to a server a test started
 * itself goes through untouched, and a test that stubs `fetch` replaces this.
 */
if (hasDom) {
  const dialOut = globalThis.fetch;
  const refuseOwnOrigin: typeof fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (new URL(url, location.href).origin === location.origin) {
      return Promise.reject(new TypeError(`fetch ${url}: no server behind the test page's origin`));
    }
    return dialOut(input, init);
  };
  globalThis.fetch = refuseOwnOrigin;
  if (window !== (globalThis as unknown)) window.fetch = refuseOwnOrigin;
}

if (hasDom) {
  const composerChunk = await import('./packages/workspaces-app/src/md-composer-chunk.ts');
  const { setComposerEditorLoader } = await import('./packages/workspaces-app/src/md-composer.ts');
  setComposerEditorLoader(() => composerChunk);
}

/**
 * End every composer a file left running, before vitest takes the environment
 * away.
 *
 * A composer is a ProseMirror view, and a live view keeps a `DOMObserver` that
 * arms a 20ms flush on any mutation and cancels it on none. When that flush
 * lands after teardown it reads `document` and fails the whole run with an
 * unhandled `ReferenceError`, blamed on whichever file the worker happened to
 * be running — which is why the symptom kept naming files that mount nothing.
 * Destroying the view is what makes the pending timer harmless: `flush` returns
 * at once once `docView` is null.
 *
 * Files that own a composer should still end it themselves, per test. This is
 * the floor under the ones that don't: 441 of the 451 views the suite leaked
 * when this was written were composers, spread over thirty-odd files.
 */
afterAll(async () => {
  if (hasDom) {
    const { destroyLiveComposers } = await import('./packages/workspaces-app/src/md-composer.ts');
    destroyLiveComposers();
  }
  const here = expect.getState().testPath ?? '?';
  if (!sharesWorker) return prof?.end(here);
  const stuck = await endFile();
  prof?.end(here);
  if (stuck.length > 0) {
    throw new Error(
      `This file changed what the next file in its worker would see, and it cannot be put back: ${stuck.join(', ')}. Undo it in the test, or list the file in ALONE in scripts/vitest-isolation.ts.`,
    );
  }
});

declare module 'vitest' {
  export interface ProvidedContext {
    sharesWorker: boolean;
  }
}
