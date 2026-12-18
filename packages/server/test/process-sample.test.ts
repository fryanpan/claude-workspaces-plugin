import { describe, expect, it } from 'bun:test';
import {
  type ProcessSample,
  countersLine,
  createRunnableReader,
  processSample,
} from '../src/process-sample.ts';

const onDarwin = process.platform === 'darwin';

const BEFORE: ProcessSample = {
  cpuMs: 1_000,
  runnableMs: 1_100,
  majorFaults: 5,
  heapMb: 100,
  voluntarySwitches: 10,
  involuntarySwitches: 20,
};

describe('countersLine', () => {
  it('separates time spent running from time spent ready with no CPU', () => {
    const after = { ...BEFORE, cpuMs: 1_040, runnableMs: 2_840, involuntarySwitches: 32 };
    expect(countersLine(BEFORE, after)).toBe(
      'across it: cpu 40ms, 1700ms ready but given no CPU, 0 page-ins, heap 100→100MB, ' +
        '0 voluntary and 12 involuntary context switches',
    );
  });

  it('leaves the ready time out where the kernel does not report it', () => {
    const after = { ...BEFORE, cpuMs: 1_040, runnableMs: null, voluntarySwitches: 13 };
    expect(countersLine(BEFORE, after)).toBe(
      'across it: cpu 40ms, 0 page-ins, heap 100→100MB, ' +
        '3 voluntary and 0 involuntary context switches',
    );
  });
});

describe('createRunnableReader', () => {
  it('converts the kernel ticks at its offset to milliseconds', () => {
    const read = createRunnableReader({
      platform: 'darwin',
      tickNs: () => 125 / 3,
      load: () => (_pid, _flavor, buf) => {
        new DataView(buf.buffer).setBigUint64(288, 24_000_000n, true);
        return 0;
      },
    });
    expect(read()).toBeCloseTo(1_000, 6);
  });

  it('answers null off macOS, and stops trying after a failed load', () => {
    let loads = 0;
    const load = () => {
      loads++;
      throw new Error('no library');
    };
    expect(createRunnableReader({ platform: 'linux', load })()).toBeNull();
    expect(loads).toBe(0);
    const read = createRunnableReader({ platform: 'darwin', tickNs: () => 1, load });
    expect(read()).toBeNull();
    expect(read()).toBeNull();
    expect(loads).toBe(1);
  });

  it('stops calling the kernel once it has refused', () => {
    let calls = 0;
    const refused = () => {
      calls++;
      return -1;
    };
    const read = createRunnableReader({
      platform: 'darwin',
      tickNs: () => 1,
      load: () => refused,
    });
    expect(read()).toBeNull();
    expect(read()).toBeNull();
    expect(calls).toBe(1);
  });

  it.skipIf(!onDarwin)('covers at least the CPU time this process has used', () => {
    // Runnable time includes running, so a wrong offset or unit shows here.
    const { cpuMs } = processSample();
    expect(createRunnableReader()() ?? 0).toBeGreaterThan(cpuMs * 0.9);
  });
});
