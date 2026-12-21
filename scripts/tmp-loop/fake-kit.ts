/**
 * Temporary. The meeting driver's browser, server and widget build, each
 * replaced by a socket or a handler that answers at once, so the driver's own
 * loop over sizes runs in seconds. `Cdp`, `boundCdp`, `read`, `go`, `tap` and
 * `until` stay the real ones. LOOKS is how many looks each wait takes.
 */
import { writeFileSync } from 'node:fs';
import type { ServerWebSocket } from 'bun';
import type { Browser } from '../headless-chrome.ts';

const LOOKS = Number(process.env.LOOKS ?? 100);
const later = globalThis.setTimeout;
globalThis.setTimeout = ((fn: () => void, ms?: number, ...a: unknown[]) =>
  later(fn, ms === 25 ? 0 : ms, ...a)) as typeof setTimeout;

const rect = { left: 1, top: 1, width: 10, height: 10 };
let looks = 0;
let closed = false;
let ended = false;
let hear = (): void => {};
let sent = 0;
/** The tap after the bar's tap is End meeting. */
const tapsToEnd = { next: false, armed: false };
const settle = new WeakMap<ServerWebSocket<unknown>, number>();

function page(ws: ServerWebSocket<unknown>): Record<string, unknown> {
  looks++;
  // Twenty frames are what a move waits for; they take LOOKS looks to arrive.
  while (sent < looks / (LOOKS / 21)) {
    sent++;
    hear();
  }
  const left = settle.get(ws) ?? 0;
  settle.set(ws, left - 1);
  const on = left <= 0 ? rect : null;
  const said = 'said at 1180. said at 430.';
  const notes = [1180, 430]
    .map((w) => `The slipway opens at nine, said at ${w}. The ferry leaves at ten, said at ${w}.`)
    .join(said);
  return {
    button: on,
    pane: closed ? null : on,
    start: on,
    next: on,
    go: on,
    head: ended ? null : on,
    end: closed ? null : on,
    tap: null,
    notes: on ? notes : '',
    barText: on ? notes : '',
    bar: on,
    navLinks: [],
    headText: '',
  };
}

const chrome = Bun.serve({
  port: 0,
  fetch(req, s) {
    const at = `127.0.0.1:${s.port}`;
    if (s.upgrade(req, { data: null })) return undefined;
    const target = { type: 'page', url: 'about:blank', webSocketDebuggerUrl: `ws://${at}/p` };
    return Response.json(new URL(req.url).pathname === '/json/new' ? target : [target]);
  },
  websocket: {
    message(ws, raw) {
      const m = JSON.parse(String(raw)) as {
        id: number;
        method: string;
        params: { expression?: string; type?: string };
      };
      let value: unknown;
      const x = m.params.expression ?? '';
      if (x === 'location.pathname') value = '/workspaces/w/docs/notes';
      else if (x.includes('.lc-close')) closed = true;
      else if (x) value = page(ws);
      if (m.method === 'Page.navigate') {
        settle.set(ws, LOOKS);
        closed = false;
        ended = false;
      }
      if (m.params.type === 'mouseReleased') {
        settle.set(ws, LOOKS);
        if (closed) closed = false;
        else if (looks > 0 && tapsToEnd.armed) ended = true;
        tapsToEnd.armed = !closed && tapsToEnd.next;
      }
      if (x.includes('.lc-close')) tapsToEnd.next = true;
      ws.send(JSON.stringify({ id: m.id, result: { result: { value } } }));
      if (m.method === 'Page.navigate') {
        tapsToEnd.next = false;
        tapsToEnd.armed = false;
        ws.send(JSON.stringify({ method: 'Page.loadEventFired', params: {} }));
      }
    },
  },
});

export async function launchChrome(): Promise<Browser> {
  const proc = { exitCode: null, signalCode: null, pid: 0 };
  return { proc, port: chrome.port, profile: '' } as unknown as Browser;
}
export async function stopBrowser(): Promise<void> {}
export async function buildWidget(): Promise<void> {}
export function spawnSync(): { status: number; stderr: string } {
  return { status: 0, stderr: '' };
}

interface Session {
  send(frame: unknown): void;
}
export function createServer(o: {
  transcription: { open(x: unknown): Promise<Session> };
}): Record<string, unknown> {
  void o.transcription.open({ onTurn: () => {} }).then((s) => {
    hear = () => s.send(null);
  });
  const s = Bun.serve({
    port: 0,
    fetch: (req) =>
      req.method === 'POST'
        ? Response.json({ workspace: { id: 'w' }, docId: 'd' })
        : Response.json({ meeting: ended ? null : { docId: 'notes', meetingId: 'm' } }),
  });
  return { port: s.port, stop: async () => writeFileSync('/dev/null', String(looks)) };
}
/** Printed at exit: how many looks the run took. */
process.on('exit', () => process.stderr.write(`looks ${looks}\n`));
