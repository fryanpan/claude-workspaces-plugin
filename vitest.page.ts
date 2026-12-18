import { GlobalWindow } from 'happy-dom';
import type { Environment } from 'vitest/runtime';
import { populateGlobal } from 'vitest/runtime';

/**
 * The test page for files that share a worker, and the way to get a new one.
 *
 * Vitest's own `happy-dom` environment builds one window per worker and keeps
 * it until the worker ends. That is right when a worker runs one file. When it
 * runs two hundred, the second file would find the first one's document,
 * listeners, storage and address. Importing happy-dom is what costs (about
 * 275ms); a window costs under 1ms once it is loaded. So this environment
 * hands `vitest.setup.ts` a `renew()` that throws the window away and builds
 * another, and every file starts on a page nothing has touched.
 *
 * The rest is what vitest's built-in environment does, including the extra
 * keys it takes from the window over Node's own.
 */
const FROM_WINDOW = [
  'Request',
  'Response',
  'MessagePort',
  'fetch',
  'Headers',
  'AbortController',
  'AbortSignal',
  'URL',
  'URLSearchParams',
  'FormData',
];

export interface TestPage {
  /** End the current window and put a new one in its place. */
  renew(): Promise<void>;
}

/** Where a test file's setup finds the page: the environment is built outside its module graph. */
export const PAGE = Symbol.for('cw.vitest.page');

type Settings = ConstructorParameters<typeof GlobalWindow>[0];
type Global = typeof globalThis & { [PAGE]?: TestPage };

function open(global: Global, options: Settings): () => Promise<void> {
  const win = new GlobalWindow({
    ...options,
    console: globalThis.console,
    url: options?.url ?? 'http://localhost:3000',
    settings: { ...options?.settings, disableErrorCapturing: true },
  });
  const { keys, originals } = populateGlobal(global, win, {
    bindFunctions: true,
    additionalKeys: FROM_WINDOW,
  });
  return async () => {
    // `close`, not `abort`: happy-dom keeps every window it made until its
    // frame is closed, 30MB of a large page at a time.
    await win.happyDOM.close();
    for (const key of keys) Reflect.deleteProperty(global, key);
    for (const [key, value] of originals) Reflect.set(global, key, value);
  };
}

const environment: Environment = {
  name: 'shared-page',
  viteEnvironment: 'client',
  async setup(global: Global, { happyDOM }: { happyDOM?: Settings }) {
    let close = open(global, happyDOM);
    global[PAGE] = {
      async renew() {
        await close();
        close = open(global, happyDOM);
      },
    };
    return {
      async teardown() {
        delete global[PAGE];
        await close();
      },
    };
  },
};

export default environment;
