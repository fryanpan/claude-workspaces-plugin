// TEMPORARY measuring file: never merged. Every clock and timer in this
// process runs SPEED times faster than real time.
const SPEED = Number(process.env.SPEED ?? 20);
const RealDate = Date;
const t0 = RealDate.now();
const now = () => Math.floor(t0 + (RealDate.now() - t0) * SPEED);
class FastDate extends RealDate {
  constructor(...a: unknown[]) {
    if (a.length === 0) super(now());
    else super(...(a as [number]));
  }
  static override now() {
    return now();
  }
}
globalThis.Date = FastDate as DateConstructor;
const st = globalThis.setTimeout;
const si = globalThis.setInterval;
const fast = (ms?: number) => Math.max(1, (ms ?? 0) / SPEED);
globalThis.setTimeout = ((f: () => void, ms?: number, ...a: unknown[]) =>
  st(f, ms ? fast(ms) : 0, ...(a as []))) as typeof setTimeout;
globalThis.setInterval = ((f: () => void, ms?: number, ...a: unknown[]) =>
  si(f, fast(ms), ...(a as []))) as typeof setInterval;
