/**
 * A component's text built by the esbuild the server builds components with
 * (`packages/server/src/component-build.ts`), through the same `tsx` loader,
 * then run. It runs as a program of its own: esbuild's module refuses the
 * typed arrays of a test DOM.
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

const server = createRequire(
  path.resolve(import.meta.dirname, '../../server/src/component-build.ts'),
);
const ESBUILD = path.join(path.dirname(server.resolve('esbuild/package.json')), 'bin/esbuild');

/** Starting a program on a loaded machine can take seconds. */
export const BUILD_TIMEOUT_MS = 60_000;

export interface Built {
  /** What the loader refused, or '' when it built. */
  error: string;
  /** What the tag is handed as children: words, or the name of an element. */
  children: unknown[];
  /** Whether running it called `steal()`. */
  stolen: boolean;
}

/** `<Stop>text</Stop>`, compiled and run. */
export function buildText(text: string): Built {
  const run = spawnSync(ESBUILD, ['--loader=tsx', '--jsx-factory=h', '--log-level=error'], {
    input: `draw(<Stop>${text}</Stop>);`,
    encoding: 'utf8',
  });
  if (run.error) throw run.error;
  if (run.status !== 0) {
    return { error: run.stderr || `exit ${run.status}`, children: [], stolen: false };
  }
  let children: unknown[] = [];
  let stolen = false;
  const h = (tag: unknown, _props: unknown, ...kids: unknown[]) => ({ tag, kids });
  new Function('h', 'draw', 'steal', 'Stop', 'Evil', run.stdout)(
    h,
    (root: { kids: unknown[] }) => {
      children = root.kids.map((k) =>
        typeof k === 'object' && k !== null ? `<${String((k as { tag: unknown }).tag)}>` : k,
      );
    },
    () => {
      stolen = true;
    },
    'Stop',
    'Evil',
  );
  return { error: '', children, stolen };
}
