/**
 * The process counters `LoopLagMonitor` compares across a block, and the
 * clause that prints them.
 *
 * CPU near the block's length is this process running: a GC or JavaScript.
 * CPU well short of it is the process waiting, and the rest say on what.
 * Measured under Bun 1.3 on macOS: `voluntaryContextSwitches` counts disk
 * waits (50 fsyncs added 76) but stays at 0 through a one-second child
 * process or lock wait, so a 0 does not mean the process never waited.
 * `involuntaryContextSwitches` climbs whether the process runs or waits.
 * Neither shows a process that was ready and got no CPU; on macOS the
 * kernel's runnable time does (`createRunnableReader`).
 */
import type * as BunFfi from 'bun:ffi';
import { createRequire } from 'node:module';
import { type RusageCall, loadLibprocRusage } from './memory-footprint.ts';

export interface ProcessSample {
  /** User plus system CPU time since boot. */
  cpuMs: number;
  /** Time threads were running or ready to run, since boot; null off macOS. */
  runnableMs: number | null;
  /** Page faults that had to wait on disk, since boot. */
  majorFaults: number;
  heapMb: number;
  voluntarySwitches: number;
  involuntarySwitches: number;
}

/**
 * The live heap size. `bun:jsc`, not `memoryUsage().heapUsed`: that one is not
 * refreshed by a collection, so it cannot show the drop a GC leaves. Resolved
 * lazily and only under Bun, because the client suites import this module on
 * Node, where `bun:jsc` does not exist.
 */
let heapBytes: (() => number) | undefined;
export function readHeap(): number {
  if (!heapBytes) {
    heapBytes =
      typeof (globalThis as { Bun?: unknown }).Bun === 'undefined'
        ? () => process.memoryUsage().heapUsed
        : (createRequire(import.meta.url)('bun:jsc') as { heapSize: () => number }).heapSize;
  }
  return heapBytes();
}

const RUSAGE_INFO_V4 = 4;
const BUFFER_BYTES = 512;
/** `ri_runnable_time`, the last u64 of the 296-byte `rusage_info_v4`. */
const RUNNABLE_OFFSET = 288;

/** Nanoseconds per mach tick, the unit `rusage_info` times are in. */
function loadTickNs(): number {
  const { dlopen, FFIType, ptr } = require('bun:ffi') as typeof BunFfi;
  const lib = dlopen('/usr/lib/libSystem.B.dylib', {
    mach_timebase_info: { args: [FFIType.ptr], returns: FFIType.i32 },
  });
  const ratio = new Uint32Array(2);
  lib.symbols.mach_timebase_info(ptr(ratio));
  return (ratio[0] ?? 0) / (ratio[1] ?? 1);
}

export interface RunnableReaderOptions {
  platform?: string;
  load?: () => RusageCall;
  tickNs?: () => number;
}

/** A reader of `ri_runnable_time` in ms. Null off macOS and after any failure. */
export function createRunnableReader(opts: RunnableReaderOptions = {}): () => number | null {
  const buf = new Uint8Array(BUFFER_BYTES);
  const view = new DataView(buf.buffer);
  let call: RusageCall | undefined;
  let tickNs = 0;
  let broken = (opts.platform ?? process.platform) !== 'darwin';
  return () => {
    if (broken) return null;
    try {
      if (!call) {
        tickNs = (opts.tickNs ?? loadTickNs)();
        call = (opts.load ?? loadLibprocRusage)();
      }
      if (call(process.pid, RUSAGE_INFO_V4, buf) !== 0) throw new Error('proc_pid_rusage');
      return (Number(view.getBigUint64(RUNNABLE_OFFSET, true)) * tickNs) / 1e6;
    } catch {
      broken = true;
      return null;
    }
  };
}

const readRunnable = createRunnableReader();

export function processSample(): ProcessSample {
  const r = process.resourceUsage();
  return {
    cpuMs: (r.userCPUTime + r.systemCPUTime) / 1000,
    runnableMs: readRunnable(),
    majorFaults: r.majorPageFault,
    heapMb: readHeap() / 1024 / 1024,
    voluntarySwitches: r.voluntaryContextSwitches,
    involuntarySwitches: r.involuntaryContextSwitches,
  };
}

/**
 * What the counters did across a block, for the end of its report. Runnable
 * time includes running, so what CPU does not cover is time spent ready with
 * no CPU given. Both sum over every thread, so the figure can exceed the block.
 */
export function countersLine(before: ProcessSample, after: ProcessSample): string {
  const cpu = after.cpuMs - before.cpuMs;
  const queued =
    before.runnableMs === null || after.runnableMs === null
      ? ''
      : `, ${Math.max(0, Math.round(after.runnableMs - before.runnableMs - cpu))}ms ready but given no CPU`;
  const switches =
    `${after.voluntarySwitches - before.voluntarySwitches} voluntary and ` +
    `${after.involuntarySwitches - before.involuntarySwitches} involuntary context switches`;
  return (
    `across it: cpu ${Math.round(cpu)}ms${queued}, ${after.majorFaults - before.majorFaults} page-ins, ` +
    `heap ${Math.round(before.heapMb)}→${Math.round(after.heapMb)}MB, ${switches}`
  );
}
