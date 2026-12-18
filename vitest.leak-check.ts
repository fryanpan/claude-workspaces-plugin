import { vi } from 'vitest';
import { PAGE, type TestPage } from './vitest.page.ts';

/**
 * What one test file leaves behind for the next, when they share a worker.
 *
 * A worker that runs one file can be dirty when it ends. One that runs two
 * hundred cannot, so between files the suite puts back:
 *
 *   - the page: a new window, so a new document, storage, address and
 *     listeners (`vitest.page.ts`)
 *   - the source modules: each file evaluates them afresh, so a module's own
 *     `let` starts where the author wrote it. Packages from node_modules stay
 *     loaded, which is most of what a warm worker saves
 *   - fake timers, stubbed globals and environment variables
 *   - every property a file set on `globalThis` or on a built-in or DOM
 *     prototype
 *   - timers still running, and process listeners still attached
 *
 * A change this cannot put back (a property defined as non-configurable)
 * fails the file that made it, by name, rather than whichever file runs next.
 */

type Descriptors = Map<PropertyKey, PropertyDescriptor>;

interface Baseline {
  env: Record<string, string | undefined>;
  globals: Descriptors;
  listeners: Map<string | symbol, readonly unknown[]>;
}

interface Worker {
  /** Built-in and DOM classes and their prototypes, as they were before any test. */
  classes: Map<object, { name: string; was: Descriptors }>;
  timers: Map<unknown, () => void>;
  /** What the file now running started from; null once it has been put back. */
  before: Baseline | null;
}

/**
 * On the global object, because the module that would otherwise hold it is
 * evaluated again for each file.
 */
const WORKER = Symbol.for('cw.vitest.worker');
type Global = typeof globalThis & { [WORKER]?: Worker; [PAGE]?: TestPage };
const world = globalThis as Global;

/** Vitest rewrites these itself as each file starts. */
const VITEST_OWN = /^__vitest|^__VITEST|^__coverage__$/;

function describe(target: object): Descriptors {
  const all: Descriptors = new Map();
  for (const key of Reflect.ownKeys(target)) {
    const found = Reflect.getOwnPropertyDescriptor(target, key);
    if (found) all.set(key, found);
  }
  return all;
}

function same(a: PropertyDescriptor | undefined, b: PropertyDescriptor): boolean {
  return a !== undefined && Object.is(a.value, b.value) && a.get === b.get && a.set === b.set;
}

/** Put `target` back as `was` describes it. Returns the keys that would not go back. */
export function restore(
  target: object,
  was: Descriptors,
  skip: (key: PropertyKey) => boolean = () => false,
): PropertyKey[] {
  const stuck: PropertyKey[] = [];
  for (const key of Reflect.ownKeys(target)) {
    if (!was.has(key) && !skip(key) && !Reflect.deleteProperty(target, key)) stuck.push(key);
  }
  for (const [key, descriptor] of was) {
    if (skip(key) || same(Reflect.getOwnPropertyDescriptor(target, key), descriptor)) continue;
    if (!Reflect.defineProperty(target, key, descriptor)) stuck.push(key);
  }
  return stuck;
}

/** Every class on the global object, its prototype, and the plain toolboxes tests patch. */
function patchable(): Worker['classes'] {
  const found: Worker['classes'] = new Map();
  const add = (name: string, value: object) => found.set(value, { name, was: describe(value) });
  for (const key of Object.getOwnPropertyNames(globalThis)) {
    if (!/^[A-Z]/.test(key)) continue;
    const value: unknown = Reflect.get(globalThis, key);
    if (typeof value !== 'function') continue;
    add(key, value);
    if (value.prototype) add(`${key}.prototype`, value.prototype);
  }
  for (const [name, box] of Object.entries({ JSON, Math, Reflect, console, performance, crypto })) {
    add(name, box);
  }
  return found;
}

/**
 * Remember each global timer until it fires or is cleared, so the ones a file
 * leaves running can be stopped instead of firing into the next file.
 */
function trackTimers(): Map<unknown, () => void> {
  const live = new Map<unknown, () => void>();
  const { setTimeout: once, setInterval: every, setImmediate: soon } = globalThis;
  const {
    clearTimeout: stopTimeout,
    clearInterval: stopEvery,
    clearImmediate: stopSoon,
  } = globalThis;
  const wrap = <A extends unknown[]>(
    start: (run: (...args: A) => void, ...rest: never[]) => unknown,
    stop: (id: never) => void,
    repeats: boolean,
  ) => {
    const tracked = (run: unknown, ...rest: never[]) => {
      if (typeof run !== 'function') return start(run as never, ...rest);
      const id = start(
        (...args: A) => {
          if (!repeats) live.delete(id);
          return run(...args);
        },
        ...rest,
      );
      live.set(id, () => stop(id as never));
      return id;
    };
    // `util.promisify(setTimeout)` reads its own symbol off the function.
    return Object.defineProperties(tracked, Object.getOwnPropertyDescriptors(start));
  };
  const unwrap = (stop: (id: never) => void) => (id: never) => {
    live.delete(id);
    stop(id);
  };
  Object.assign(globalThis, {
    setTimeout: wrap(once as never, stopTimeout as never, false),
    setInterval: wrap(every as never, stopEvery as never, true),
    setImmediate: wrap(soon as never, stopSoon as never, false),
    clearTimeout: unwrap(stopTimeout as never),
    clearInterval: unwrap(stopEvery as never),
    clearImmediate: unwrap(stopSoon as never),
  });
  return live;
}

function baseline(): Baseline {
  return {
    env: { ...process.env },
    globals: describe(globalThis),
    listeners: new Map(process.eventNames().map((name) => [name, process.rawListeners(name)])),
  };
}

function restoreEnv(was: Baseline['env']): void {
  for (const key of Object.keys(process.env)) if (!(key in was)) delete process.env[key];
  for (const [key, value] of Object.entries(was)) {
    if (process.env[key] !== value) process.env[key] = value;
  }
}

function dropListeners(was: Baseline['listeners']): void {
  for (const name of process.eventNames()) {
    const kept = was.get(name) ?? [];
    for (const listener of process.rawListeners(name)) {
      if (!kept.includes(listener)) {
        process.removeListener(name, listener as (...args: unknown[]) => void);
      }
    }
  }
}

/** Put the worker back to where the running file found it. Returns what would not go back. */
export async function endFile(): Promise<string[]> {
  const worker = world[WORKER];
  if (!worker?.before) return [];
  const { env, globals, listeners } = worker.before;
  worker.before = null;
  vi.useRealTimers();
  const stopTimers = () => {
    for (const stop of worker.timers.values()) stop();
    worker.timers.clear();
  };
  stopTimers();
  if (world[PAGE]) {
    const { settleEffects } = await import(
      './packages/workspaces-app/test/support/settle-effects.ts'
    );
    // Twice: an effect can set state, which renders and queues another.
    settleEffects();
    await Promise.resolve();
    settleEffects();
    stopTimers();
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  const stuck = restore(
    globalThis,
    globals,
    (key) => typeof key === 'symbol' || VITEST_OWN.test(String(key)),
  ).map((key) => `globalThis.${String(key)}`);
  for (const [target, { name, was }] of worker.classes) {
    for (const key of restore(target, was)) stuck.push(`${name}.${String(key)}`);
  }
  restoreEnv(env);
  dropListeners(listeners);
  await world[PAGE]?.renew();
  vi.resetModules();
  if (process.env.CI) {
    const { setFlagsFromString } = await import('node:v8');
    const { runInNewContext } = await import('node:vm');
    setFlagsFromString('--expose-gc');
    (runInNewContext('gc') as () => void)();
    const m = process.memoryUsage();
    process.stdout.write(
      `MEM ${process.pid} ${Math.round(m.rss / 1e6)} ${Math.round(m.heapUsed / 1e6)}\n`,
    );
  }
  return stuck;
}

/**
 * Start a file on a worker no earlier file has changed. The one before it
 * ended itself unless it failed to load, so this ends it if it did not.
 */
export async function beginFile(): Promise<void> {
  if (world[WORKER]?.before) await endFile();
  world[WORKER] ??= { classes: patchable(), timers: trackTimers(), before: null };
  world[WORKER].before = baseline();
}
