/**
 * Which client test files share a worker, and which get one to themselves.
 *
 * WHY. Vitest's default is a new process per file, and each process loads
 * happy-dom, Tiptap and the rest before its first test: on main run
 * 50299797429 the six `client` shards spent 595 worker-seconds on that and 337
 * on tests. Files that share a worker load those packages once. Between them
 * `vitest.leak-check.ts` puts back the page, the source modules, the globals
 * and the timers, so a file still starts where it would have on its own.
 *
 * ALONE is the exception, for the kinds of file this can tell from the text,
 * and for the listed ones, each with its reason.
 *
 * A file that drives a real Chrome shares a worker too, with others like it
 * and no happy-dom: the page it tests is Chrome's.
 */
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { browserTestsEnabled } from './browser-tests.ts';

/** The call a file must make to launch a browser (`scripts/browser-tests.ts`). */
const BROWSER_GATE = 'chromeForSuite(';

/**
 * Files that launch a real Chrome without going through the gate. Each
 * resolves the binary itself. They go to the browser shards.
 */
export const LAUNCHES_CHROME_UNGATED: readonly string[] = ['scripts/chrome-orphans.test.ts'];

/** Files that need a worker of their own, and why. Every row is a file that costs its own startup. */
export const ALONE: Readonly<Record<string, string>> = {
  'packages/workspaces-app/test/presence-strip-webawesome.test.ts':
    'Web Awesome stays loaded with the worker and registers its elements only in the first page it meets',
  // These run a source module's DOM code in the test as well as in Chrome.
  'packages/widget/test/widget-comment-click.test.ts': 'it needs happy-dom as well as Chrome',
  'packages/workspaces-app/test/board-nav-full-width-browser.test.ts':
    'it needs happy-dom as well as Chrome',
  'packages/workspaces-app/test/doc-title-truncation-css.test.ts':
    'it needs happy-dom as well as Chrome',
  'packages/workspaces-app/test/library-row-names-browser.test.ts':
    'it needs happy-dom as well as Chrome',
  'packages/workspaces-app/test/mdx-edit-placement-browser.test.ts':
    'it needs happy-dom as well as Chrome',
};

/** The project of the files that drive a browser and share a worker. */
export const BROWSER_PROJECT = 'browser';

/** Does this file's text launch a browser? */
export function launchesBrowser(path: string, text: string): boolean {
  return text.includes(BROWSER_GATE) || LAUNCHES_CHROME_UNGATED.includes(path);
}

/** Why the file at `path` needs its own worker, or null when it can share one. */
export function whyAlone(
  path: string,
  text: string,
  listed: Readonly<Record<string, string>> = ALONE,
): string | null {
  if (LAUNCHES_CHROME_UNGATED.includes(path)) return 'it launches a real browser past the gate';
  if (/\bvi\s*\.\s*(?:mock|doMock)\(/.test(text)) {
    return 'vitest keeps a mocked module for the life of the worker';
  }
  // `node` is what the browser project runs in anyway.
  const asks = text.match(/@vitest-environment(?:-options)?\s+\S+/g) ?? [];
  const settled = launchesBrowser(path, text) ? /^@vitest-environment\s+node$/ : null;
  if (asks.some((ask) => !settled?.test(ask))) return 'it asks for a page of its own kind';
  return listed[path] ?? null;
}

/**
 * Which project a file goes to, beside the one its package names. With
 * `browsers` off, a browser file skips its cases and stays with its package.
 */
export function placeOf(
  path: string,
  text: string,
  browsers: boolean,
): 'alone' | 'browser' | 'shared' {
  if (whyAlone(path, text) !== null) return 'alone';
  return browsers && launchesBrowser(path, text) ? 'browser' : 'shared';
}

/** The files under `root` that match `include` and do not just share its project's worker. */
export function filesApart(
  root: string,
  include: readonly string[],
  exclude: readonly string[],
  browsers = browserTestsEnabled(),
): { alone: string[]; browser: string[] } {
  const apart = { alone: [] as string[], browser: [] as string[] };
  const paths = globSync([...include], { cwd: root, exclude: [...exclude] })
    .map((path) => path.split('\\').join('/'))
    .sort();
  for (const path of paths) {
    const place = placeOf(path, readFileSync(join(root, path), 'utf8'), browsers);
    if (place !== 'shared') apart[place].push(path);
  }
  return apart;
}

/** The suffix on a project whose files each get a worker. */
const ALONE_SUFFIX = '-alone';

export const aloneProject = (project: string): string => `${project}${ALONE_SUFFIX}`;

export const isAloneProject = (project: string): boolean => project.endsWith(ALONE_SUFFIX);

/** `dom` for both `dom` and `dom-alone`: which worker a file gets says nothing about its time. */
export const baseProject = (project: string): string =>
  isAloneProject(project) ? project.slice(0, -ALONE_SUFFIX.length) : project;
