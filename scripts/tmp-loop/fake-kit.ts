/**
 * Temporary. `follow-browser-kit.ts` with every browser swapped for a socket
 * that answers CDP by itself, so a driver's own loop runs in seconds. The real
 * `until`, `phase` and `Cdp` are used. A page's answer names the page that was
 * asked, and a question put to a page already closed is printed.
 */
import type { ServerWebSocket } from 'bun';
import { Cdp, sleep } from '../headless-chrome.ts';
export {
  ADDRESS,
  SIZES,
  phase,
} from '../../packages/workspaces-app/test/follow-browser-kit.ts';

/** `until` as it was before its reads were bounded. */
export async function until<T>(
  what: string,
  read: () => Promise<T | null | undefined> | T | null | undefined,
  ms = 20_000,
): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await read();
    if (v !== null && v !== undefined) return v;
    await sleep(25);
  }
  throw new Error(`never happened: ${what}`);
}

const POLLS = Number(process.env.POLLS ?? 20);
// 25ms between looks is the drivers' pace; the count is what matters here.
const later = globalThis.setTimeout;
globalThis.setTimeout = ((fn: () => void, ms?: number, ...a: unknown[]) =>
  later(fn, ms === 25 ? 0 : ms, ...a)) as typeof setTimeout;

interface Seat {
  looks: Map<string, number>;
  address: string;
}
const seats = new WeakMap<ServerWebSocket<unknown>, Seat>();
const server = Bun.serve({
  port: 0,
  fetch: (req, s) => (s.upgrade(req, { data: null }) ? undefined : new Response('no')),
  websocket: {
    open: (ws) => void seats.set(ws, { looks: new Map(), address: '/' }),
    message(ws, raw) {
      const seat = seats.get(ws) as Seat;
      const m = JSON.parse(String(raw)) as {
        id: number;
        method: string;
        params: { expression?: string; url?: string };
      };
      if (m.method === 'Page.navigate') {
        seat.address = String(m.params.url).replace(/^http:\/\/[^/]+/, '');
        seat.looks.clear();
        ws.send(JSON.stringify({ id: m.id, result: {} }));
        return;
      }
      const x = m.params.expression ?? '';
      let value: unknown = seat.address;
      if (x.includes('querySelector')) {
        const n = (seat.looks.get(x) ?? 0) + 1;
        seat.looks.set(x, n);
        value = n >= POLLS;
      }
      ws.send(JSON.stringify({ id: m.id, result: { result: { value } } }));
    },
  },
});

export async function bootBoard(): Promise<Record<string, unknown>> {
  return { base: 'http://h', ws: 'w', taskId: 't', goalId: 'g', lead: { close() {} } };
}
export async function openPerson(width: number): Promise<Cdp> {
  const cdp = await Cdp.connect(`ws://127.0.0.1:${server.port}/`);
  const send = cdp.send.bind(cdp);
  let closed = false;
  cdp.send = async (method, params) => {
    if (closed) {
      console.log(`WRONG PAGE: the ${width} page was asked after it closed`);
      process.exit(7);
    }
    return send(method, params);
  };
  cdp.close = () => {
    closed = true;
  };
  return cdp;
}
export async function closePerson(cdp: Cdp): Promise<void> {
  cdp.close();
}
export async function navigate(cdp: Cdp, url: string): Promise<void> {
  await cdp.send('Page.navigate', { url });
}
export async function shutdown(): Promise<void> {}
export function deadline(): void {}
