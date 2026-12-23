// TEMPORARY measuring file: never merged. The highest footprint reached
// inside each marked step, from the kernel's own interval high-water mark.
type Lib = { peak: () => number; now: () => number; reset: () => void };
type G = { __lib?: Lib | null; __open?: number[] };
const g = globalThis as unknown as G;
function lib(): Lib | null {
  if (g.__lib !== undefined) return g.__lib;
  g.__lib = null;
  if (process.env.MARK !== '1' || process.platform !== 'darwin') return null;
  const { dlopen, FFIType, ptr } = require('bun:ffi');
  const l = dlopen('/usr/lib/libproc.dylib', {
    proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
    proc_reset_footprint_interval: { args: [FFIType.i32], returns: FFIType.i32 },
  });
  const buf = new Uint8Array(512);
  const view = new DataView(buf.buffer);
  const at = (o: number) => {
    l.symbols.proc_pid_rusage(process.pid, 4, ptr(buf));
    return Number(view.getBigUint64(o, true)) / 1048576;
  };
  g.__lib = {
    peak: () => at(280),
    now: () => at(72),
    reset: () => void l.symbols.proc_reset_footprint_interval(process.pid),
  };
  return g.__lib;
}
export function mark<T>(name: string | (() => string), fn: () => T): T {
  const l = lib();
  if (!l) return fn();
  const open = (g.__open ??= []);
  // What the outer step reached before this one began.
  if (open.length > 0) open[open.length - 1] = Math.max(open[open.length - 1]!, l.peak());
  const before = l.now();
  l.reset();
  open.push(before);
  const t0 = performance.now();
  try {
    return fn();
  } finally {
    const ms = performance.now() - t0;
    const peak = Math.max(open.pop()!, l.peak());
    const after = l.now();
    if (open.length > 0) open[open.length - 1] = Math.max(open[open.length - 1]!, peak);
    l.reset();
    if (ms > 3 || peak - before > 3)
      console.log(
        `[mark] ${'  '.repeat(open.length)}${typeof name === 'string' ? name : name()} ${ms.toFixed(0)}ms before=${before.toFixed(0)} peak=${peak.toFixed(0)} (+${(peak - before).toFixed(0)}) after=${after.toFixed(0)}`,
      );
  }
}
