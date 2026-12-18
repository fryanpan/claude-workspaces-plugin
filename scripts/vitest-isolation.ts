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
 * ALONE is the exception, for three kinds of file this can tell from the text,
 * and for the listed ones, each with its reason.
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
};

/** Does this file's text launch a browser? */
export function launchesBrowser(path: string, text: string): boolean {
  return text.includes(BROWSER_GATE) || LAUNCHES_CHROME_UNGATED.includes(path);
}

/**
 * Why the file at `path` needs its own worker, or null when it can share one.
 * With `browsers` off (`scripts/browser-tests.ts`), a browser file skips its
 * cases and shares a worker like any other.
 */
export function whyAlone(
  path: string,
  text: string,
  browsers: boolean,
  listed: Readonly<Record<string, string>> = ALONE,
): string | null {
  const ungated = LAUNCHES_CHROME_UNGATED.includes(path);
  if (ungated || (browsers && launchesBrowser(path, text))) return 'it drives a real browser';
  if (/\bvi\s*\.\s*(?:mock|doMock)\(/.test(text)) {
    return 'vitest keeps a mocked module for the life of the worker';
  }
  if (/@vitest-environment(?:-options)?\s/.test(text)) return 'it asks for a page of its own kind';
  return listed[path] ?? null;
}

/** The files under `root` that match `include` and need a worker of their own. */
export function filesAlone(
  root: string,
  include: readonly string[],
  exclude: readonly string[],
  browsers = browserTestsEnabled(),
): string[] {
  return globSync([...include], { cwd: root, exclude: [...exclude] })
    .map((path) => path.split('\\').join('/'))
    .filter((path) => whyAlone(path, readFileSync(join(root, path), 'utf8'), browsers) !== null)
    .sort();
}

/** The suffix on a project whose files each get a worker. */
const ALONE_SUFFIX = '-alone';

export const aloneProject = (project: string): string => `${project}${ALONE_SUFFIX}`;

export const isAloneProject = (project: string): boolean => project.endsWith(ALONE_SUFFIX);

/** `dom` for both `dom` and `dom-alone`: which worker a file gets says nothing about its time. */
export const baseProject = (project: string): string =>
  isAloneProject(project) ? project.slice(0, -ALONE_SUFFIX.length) : project;
