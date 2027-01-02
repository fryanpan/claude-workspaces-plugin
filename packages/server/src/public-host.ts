import { existsSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { hostname, networkInterfaces } from 'node:os';
import { syncWaits } from './sync-waits.ts';

/**
 * Pick the best hostname to advertise to humans.
 *
 * Priority: Tailscale MagicDNS name > LAN hostname > localhost. The first
 * two only matter when Bryan is reviewing from a different device than
 * the one running the server (laptop / tablet / couch). On a single-box
 * setup or in CI the helpers return empty and callers fall back to
 * localhost.
 */

const TAILSCALE_BINARIES = [
  '/usr/local/bin/tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
];

/** What each installed `tailscale status --json` prints, one per binary. */
function* tailscaleStatus(binaries: readonly string[]): Generator<string> {
  for (const bin of binaries) {
    if (!existsSync(bin)) continue;
    let out: string;
    try {
      out = syncWaits
        .time('tailscale status', () =>
          Bun.spawnSync({ cmd: [bin, 'status', '--json'], stdout: 'pipe' }),
        )
        .stdout.toString('utf8');
    } catch {
      continue; // would not start: try the next binary
    }
    yield out;
  }
}

/** `CW_TEST_BIND_HOST` (`server.ts`): every server of a `bun test` run is on
 *  loopback, which no tailnet name reaches, so none of them asks for one. */
export const tailscaleStatuses = (
  binaries: readonly string[] = TAILSCALE_BINARIES,
): Iterable<string> => (process.env.CW_TEST_BIND_HOST ? [] : tailscaleStatus(binaries));

/** The MagicDNS name in one status, or null when it has none. */
function dnsNameIn(status: string): string | null {
  try {
    const j = JSON.parse(status) as { Self?: { DNSName?: string } };
    return j.Self?.DNSName?.replace(/\.$/, '') || null;
  } catch {
    return null; // not a status
  }
}

/** This machine's MagicDNS name, from the first status that has one. */
export function tailscaleHost(statuses: Iterable<string> = tailscaleStatuses()): string | null {
  for (const status of statuses) {
    const dns = dnsNameIn(status);
    if (dns) return dns;
  }
  return null;
}

/** How long a background `tailscale status` may run before it is stopped. */
const STATUS_TIMEOUT_MS = 30_000;

/**
 * {@link tailscaleHost} without holding the event loop: every other request
 * is answered while the command runs. Rejects when a command was stopped for
 * taking too long, because that says nothing about the name.
 */
export async function tailscaleHostLater(
  binaries: readonly string[] = TAILSCALE_BINARIES,
  timeoutMs = STATUS_TIMEOUT_MS,
): Promise<string | null> {
  if (process.env.CW_TEST_BIND_HOST) return null;
  for (const bin of binaries) {
    let status: string;
    try {
      await access(bin);
      const proc = Bun.spawn({
        cmd: [bin, 'status', '--json'],
        stdout: 'pipe',
        stderr: 'ignore',
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
      });
      status = await new Response(proc.stdout).text();
      await proc.exited;
      if (proc.signalCode) throw new StatusTimeout();
    } catch (e) {
      if (e instanceof StatusTimeout) throw e;
      continue; // not installed, or would not start: try the next binary
    }
    const dns = dnsNameIn(status);
    if (dns) return dns;
  }
  return null;
}

class StatusTimeout extends Error {
  constructor() {
    super('tailscale status did not finish');
  }
}

export function lanHostnames(): string[] {
  return syncWaits.time('network names', readLanHostnames);
}

function readLanHostnames(): string[] {
  const out: string[] = [];
  const h = hostname().replace(/\.local$/, '');
  if (h) out.push(`${h}.local`);
  const nets = networkInterfaces();
  for (const infos of Object.values(nets)) {
    for (const info of infos ?? []) {
      if (info.family === 'IPv4' && !info.internal) out.push(info.address);
    }
  }
  return out;
}

/** This machine's names, as of one reading. */
interface Names {
  /** The MagicDNS name, or null. */
  tailnet: string | null;
  lan: string[];
}

/** A reading older than this is taken again. */
const HOST_TTL_MS = 60_000;

/**
 * This machine's names, kept between requests. The host gate and the
 * browser-origin policy need them on every request and every websocket
 * handshake, and `reviewUrl` is on every doc response, while finding the
 * tailnet name means running a program that has taken 2.7s.
 *
 * So only the first reading, at startup, waits for that program. A later one
 * runs beside the requests, which are answered from the last reading until it
 * lands. A server that started before the tailscale daemon still picks up the
 * name without a restart.
 */
export class HostNames {
  private names: Names | undefined;
  private readAt = 0;
  private reading = false;

  constructor(
    private readonly from: {
      tailnetNow: () => string | null;
      tailnetLater: () => Promise<string | null>;
      lan: () => string[];
      now: () => number;
    },
  ) {}

  current(): Names {
    if (!this.names) {
      this.names = { tailnet: this.from.tailnetNow(), lan: this.from.lan() };
      this.readAt = this.from.now();
    } else if (!this.reading && this.from.now() - this.readAt >= HOST_TTL_MS) {
      void this.readAgain();
    }
    return this.names;
  }

  private async readAgain(): Promise<void> {
    this.reading = true;
    try {
      const tailnet = await this.from.tailnetLater();
      this.names = { tailnet, lan: this.from.lan() };
    } catch {
      // No answer is not "no name": keep the last reading.
    } finally {
      this.readAt = this.from.now();
      this.reading = false;
    }
  }
}

const hostNames = new HostNames({
  tailnetNow: () => tailscaleHost(),
  tailnetLater: () => tailscaleHostLater(),
  lan: lanHostnames,
  now: Date.now,
});

export function publicBaseUrl(port: number): string {
  const { tailnet, lan } = hostNames.current();
  return `http://${tailnet ?? lan[0] ?? 'localhost'}:${port}`;
}

/**
 * The operator-declared external base URL, normalized — or null when unset.
 *
 * The server does not terminate TLS. When something in front of it does
 * (`tailscale serve` maps `https://<tailnet-name>` onto this process on
 * loopback), the process has no way to learn its own external origin: the
 * socket is plain http, and the only hostname it can discover is the one it
 * would have guessed anyway. So the operator states it, and every URL the
 * server hands a human is built from it.
 *
 * This matters more than cosmetics. `publicBaseUrl` is the single source of
 * `reviewUrl`, `entryUrl` and the task-import banner's `boardUrl` — the links
 * agents paste to Bryan. Left at `http://<host>:<port>` behind a TLS
 * frontend, every one of those links lands on the INSECURE origin, which is
 * exactly the origin where the microphone does not exist. The whole point of
 * putting TLS in front is undone by the links still pointing past it.
 *
 * Strict, and it THROWS rather than falling back. A silent fallback here is
 * the "fallback nobody knows they are on" failure: the server would keep
 * serving, every link would keep working, and they would all quietly point
 * at the origin the deploy was meant to leave behind. A typo must be a boot
 * failure someone reads, not a degradation nobody sees.
 *
 * Rejected on purpose:
 *   - a scheme other than http/https — nothing else is a browser origin
 *   - a path, query or fragment — routes mount at the root, and a base with
 *     a path would build `https://h/x/review/<id>`, which this server does
 *     not serve
 *   - embedded credentials — these strings are pasted to humans
 */
export function normalizePublicBaseUrl(raw: string | null | undefined): string | null {
  const s = (raw ?? '').trim();
  if (s === '') return null;
  const bad = (why: string): never => {
    throw new Error(`CW_PUBLIC_BASE_URL is invalid (${why}): ${JSON.stringify(s)}`);
  };
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return bad('not a URL — expected e.g. https://host.example.ts.net');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return bad('scheme must be http or https');
  if (u.hostname === '') return bad('no hostname');
  if (u.username !== '' || u.password !== '') return bad('must not embed credentials');
  if (u.search !== '') return bad('must not carry a query string');
  if (u.hash !== '') return bad('must not carry a fragment');
  // `new URL('https://h')` normalizes the path to '/', which is the only path
  // this accepts — anything longer is a subpath mount the routes cannot serve.
  if (u.pathname !== '/' && u.pathname !== '') return bad('must not include a path');
  // `URL.origin` drops a default port (443 for https, 80 for http) and keeps
  // an explicit non-default one — exactly the shape the callers concatenate.
  return u.origin;
}

/** Every hostname that resolves to THIS machine, loopback aside. */
export function localHostnames(): string[] {
  const { tailnet, lan } = hostNames.current();
  return [...(tailnet ? [tailnet] : []), ...lan];
}

/**
 * This machine's MagicDNS name alone, or null.
 *
 * Separate because one caller needs the tailnet name and not the LAN names:
 * the tailnet widget door (middleware/widget-door.ts) is a door on the private
 * network Bryan's devices share, and a LAN IP is not that network.
 */
export function tailnetHostname(): string | null {
  return hostNames.current().tailnet;
}
