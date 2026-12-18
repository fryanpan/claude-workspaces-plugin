import v8 from '@vitest/coverage-v8';
import type { AfterSuiteRunMeta } from 'vitest';
import type { CoverageProviderModule } from 'vitest/node';
import { baseProject } from './scripts/vitest-isolation.ts';

/**
 * Vitest's own V8 coverage, minus work that shared workers would repeat.
 *
 * V8 reports every script it still holds each time a file ends. In a worker
 * that has run a hundred files that includes the earlier files' copies of the
 * source, all reading zero, and the main process merged them again for every
 * file. The numbers are the same with them or without: a copy is dropped only
 * when it has been reported once before and nothing in it ran since.
 */
interface ScriptCoverage {
  scriptId: string;
  url: string;
  functions: { ranges: { count: number }[] }[];
}

const REPORTED = Symbol.for('cw.vitest.coverage.reported');
type Global = typeof globalThis & { [REPORTED]?: Set<string> };

/** The scripts in `result` that say something `reported` has not already been told. */
export function newlyCovered<T extends ScriptCoverage>(
  result: readonly T[],
  reported: Set<string>,
): T[] {
  return result.filter((script) => {
    const first = !reported.has(script.scriptId);
    reported.add(script.scriptId);
    return first || script.functions.some((fn) => fn.ranges.some((range) => range.count > 0));
  });
}

const provider: CoverageProviderModule = {
  ...v8,
  async takeCoverage(options) {
    const taken = (await v8.takeCoverage?.(options)) as { result: ScriptCoverage[] };
    const world = globalThis as Global;
    world[REPORTED] ??= new Set();
    return { result: newlyCovered(taken.result, world[REPORTED]) };
  },
  async getProvider() {
    // Here, not at the top: only the main process reports, and the workers
    // need not load the reporter.
    const { V8CoverageProvider } = await import('@vitest/coverage-v8/dist/provider.js');
    // `dom` and `dom-alone` read the same sources through the same transform,
    // so their coverage is converted once, together.
    return new (class extends V8CoverageProvider {
      override onAfterSuiteRun(meta: AfterSuiteRunMeta): void {
        super.onAfterSuiteRun({ ...meta, projectName: baseProject(meta.projectName ?? '') });
      }
    })();
  },
};

export default provider;
