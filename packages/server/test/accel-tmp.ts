// TEMPORARY measuring file: never merged. Every clock and timer in this
// process runs SPEED times faster than real time.
if (process.env.MAPWATCH) await import('./mapwatch-tmp.ts');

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

// Nothing leaves the runner: Claude answers from here, every other host is down.
const rf = globalThis.fetch;
let calls = 0;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.pathname.includes('stuck-doc')) return new Promise<Response>(() => {});
  if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return rf(input, init);
  await new Promise((r) => st(r, 1500 / SPEED));
  if (url.hostname !== 'api.anthropic.com') return new Response('down', { status: 503 });
  calls += 1;
  const text = `{"verdict":"pass","pass":true,"asked":false,"ask":false,"covered":true,"minutes":30,"summary":"Tide note ${calls}"}`;
  return Response.json({
    id: `msg_${calls}`,
    type: 'message',
    role: 'assistant',
    model: 'stub',
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 900, output_tokens: 40 },
  });
}) as typeof fetch;
