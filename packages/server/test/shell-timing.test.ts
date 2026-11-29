/**
 * An HTML page is told how long this server spent on it, in a
 * `Server-Timing: shell;dur=<ms>` metric the page's load report reads off its
 * navigation entry. Driven twice: the decorator on its own, and a real server
 * answering a board shell and the landing page.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ServerHandle, createServer } from '../src/server.ts';
import { SHELL_TIMING_METRIC, withShellTiming } from '../src/shell-timing.ts';

/** The `shell` metric's duration, or null when the header carries none. */
function shellDur(header: string | null): number | null {
  for (const part of (header ?? '').split(',')) {
    const [name, ...params] = part.trim().split(';');
    if (name !== SHELL_TIMING_METRIC) continue;
    const dur = params.find((p) => p.trim().startsWith('dur='));
    return dur ? Number(dur.trim().slice(4)) : null;
  }
  return null;
}

describe('withShellTiming', () => {
  it('marks an HTML response with its elapsed ms', () => {
    const res = withShellTiming(
      new Response('<p>hi</p>', { headers: { 'content-type': 'text/html; charset=utf-8' } }),
      12.34,
    );
    expect(shellDur(res.headers.get('server-timing'))).toBe(12.3);
  });

  it('leaves JSON alone', () => {
    const res = withShellTiming(
      new Response('{}', { headers: { 'content-type': 'application/json' } }),
      5,
    );
    expect(res.headers.get('server-timing')).toBeNull();
  });

  it("keeps a proxied page's own metrics beside its own", () => {
    const res = withShellTiming(
      new Response('<p/>', {
        headers: { 'content-type': 'text/html', 'server-timing': 'db;dur=40' },
      }),
      7,
    );
    const header = res.headers.get('server-timing') ?? '';
    expect(header).toContain('db;dur=40');
    expect(shellDur(header)).toBe(7);
  });

  it('rebuilds a response whose headers cannot be changed, body intact', async () => {
    // Bun does not freeze a fetched response's headers the way a browser
    // runtime does, so the freeze is staged: `append` throws, as it would.
    const immutableHtml = new Response('<p>body</p>', {
      status: 203,
      headers: { 'content-type': 'text/html' },
    });
    const locked = new Proxy(immutableHtml, {
      get(target, prop) {
        if (prop === 'headers') {
          const h = new Headers(target.headers);
          return new Proxy(h, {
            get(t, p) {
              if (p === 'append') {
                return () => {
                  throw new TypeError('immutable');
                };
              }
              const v = Reflect.get(t, p);
              return typeof v === 'function' ? v.bind(t) : v;
            },
          });
        }
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const out = withShellTiming(locked, 3);
    expect(out.status).toBe(203);
    expect(shellDur(out.headers.get('server-timing'))).toBe(3);
    expect(await out.text()).toBe('<p>body</p>');
  });
});

describe('a real server times its HTML shells', () => {
  let handle: ServerHandle;
  let dataDir: string;
  let dist: string;
  let base: string;

  const local = (path: string, init: RequestInit = {}) =>
    fetch(`${base}${path}`, {
      ...init,
      redirect: 'manual',
      headers: {
        host: `localhost:${handle.port}`,
        ...((init.headers as Record<string, string>) ?? {}),
      },
    });

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'shell-timing-data-'));
    dist = mkdtempSync(join(tmpdir(), 'shell-timing-dist-'));
    writeFileSync(join(dist, 'index.html'), '<!doctype html><html><body></body></html>');
    handle = createServer({ port: 0, dataDir, markdownAppDistDir: dist });
    base = `http://127.0.0.1:${handle.port}`;
  });

  afterEach(() => {
    handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(dist, { recursive: true, force: true });
  });

  it('the board shell and the landing page carry it; a JSON answer does not', async () => {
    const created = await local('/workspaces', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Harborlight', goal: 'Load fast.' }),
    });
    expect(created.headers.get('content-type') ?? '').toContain('application/json');
    expect(created.headers.get('server-timing')).toBeNull();
    const wsId = ((await created.json()) as { workspace: { id: string } }).workspace.id;
    for (const path of [`/workspaces/${wsId}`, '/']) {
      const res = await local(path);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type') ?? '').toStartWith('text/html');
      const dur = shellDur(res.headers.get('server-timing'));
      expect(dur).not.toBeNull();
      expect(dur ?? -1).toBeGreaterThanOrEqual(0);
    }
  });
});
