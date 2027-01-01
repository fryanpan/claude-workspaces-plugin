/**
 * A large mock's own pictures come last in the page a frame opens, after the
 * comment controls, and nowhere else: a round fetched to be swapped in, and a
 * page with no live script to put them back, are the mock as it is written.
 * What a browser does with them is `widget/test/mock-start.test.ts`; which
 * pictures are moved is `mockup-pictures.test.ts`.
 *
 * Fixtures are fictional — a harbour's ferry board.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ServerHandle, createServer } from '../src/server.ts';

/** A GIF header of 400 by 300 and 90 KB that no browser will be shown. */
const PICTURE = `data:image/gif;base64,${Buffer.concat([
  Buffer.from('GIF89a', 'latin1'),
  Buffer.from([0x90, 0x01, 0x2c, 0x01]),
  Buffer.alloc(90 * 1024, 7),
]).toString('base64')}`;
const PAGE = `<!doctype html><html><head><title>Ferries</title></head><body><h1>Saltmarsh ferries</h1><img alt="The pier" src="${PICTURE}"><p>Noon.</p></body></html>`;

describe("where a mock's pictures are in the page", () => {
  let dir: string;
  let handles: ServerHandle[] = [];
  let file: string;

  const serve = async (live: boolean, name = live ? 'built' : 'unbuilt') => {
    const at = join(dir, name);
    const widget = join(at, 'widget');
    mkdirSync(widget, { recursive: true });
    writeFileSync(join(widget, 'widget.iife.js'), 'window.controls=1;');
    if (live) writeFileSync(join(widget, 'mockup-live.js'), 'window.live=1;');
    const handle = createServer({ port: 0, dataDir: join(at, 'data'), widgetDistDir: widget });
    handles.push(handle);
    const base = `http://127.0.0.1:${handle.port}`;
    const post = async (path: string, body: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.ok, `${path} ${res.status}`).toBe(true);
      return (await res.json()) as Record<string, unknown>;
    };
    const author = { id: 'agent-cartographer', name: 'Cartographer', kind: 'agent' };
    const made = (await post('/workspaces', { name: 'Riverbend', author })) as {
      workspace: { id: string };
    };
    const ws = made.workspace.id;
    const id = String(
      (await post(`/workspaces/${ws}/docs`, { docId: 'ferries', type: 'mockup', sourceUrl: file }))
        .docId,
    );
    await post(`/workspaces/${ws}/docs:attach`, { docId: id });
    return async (dest: string) => {
      const res = await fetch(`${base}/workspaces/${ws}/mockups/${id}?cw-frame=1`, {
        headers: { 'sec-fetch-dest': dest },
      });
      return { etag: res.headers.get('etag'), html: await res.text() };
    };
  };
  let built: Awaited<ReturnType<typeof serve>>;
  let unbuilt: Awaited<ReturnType<typeof serve>>;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mock-pictures-'));
    file = join(dir, 'ferries.html');
    writeFileSync(file, PAGE);
    built = await serve(true);
    unbuilt = await serve(false);
  });
  afterAll(async () => {
    for (const h of handles) await h.stop();
    handles = [];
    rmSync(dir, { recursive: true, force: true });
  });

  it('is after the markup and our scripts, once, when a frame opens the mock', async () => {
    const { html } = await built('iframe');
    const at = html.indexOf(PICTURE);
    expect(at).toBeGreaterThan(html.indexOf('<p>Noon.</p>'));
    expect(at).toBeGreaterThan(html.indexOf('window.live=1;'));
    expect(html.lastIndexOf(PICTURE)).toBe(at);
    expect(html).toContain('<img alt="The pier" src="');
  });

  it('is where the mock has it in a round fetched to be swapped in', async () => {
    const whole = `<img alt="The pier" src="${PICTURE}"><p>Noon.</p>`;
    const swapped = await built('empty');
    expect(swapped.html).toContain(whole);
    // Two pages at one address, so a cache must not answer one with the other.
    expect(swapped.etag).not.toBe((await built('iframe')).etag);
    expect((await unbuilt('iframe')).html).toContain(whole);
  });

  it.each([
    ['names the live script in its text', '<p>It is in mockup-live.js</p></body></html>'],
    ['ends its body in a comment', '</body></html><!-- </body> -->'],
    [
      'holds a page in an attribute, with no body of its own',
      '<iframe srcdoc="<html><body>Pier</body></html>"></iframe>',
    ],
    [
      'has a script with our mark on it',
      '<script data-feedback-widget>show(document.images[0].src)</script></body></html>',
    ],
    ['leaves a box open', '<div id="rows"><p>Noon.</p></body></html>'],
  ])('is where the mock has it in one that %s', async (what, rest) => {
    const was = file;
    file = join(dir, `${what.replaceAll(' ', '-')}.html`);
    writeFileSync(file, `<!doctype html><html><body><img alt="The pier" src="${PICTURE}">${rest}`);
    const open = await serve(true, what.replaceAll(' ', '-'));
    file = was;
    const { html } = await open('iframe');
    expect(html).toContain(`<img alt="The pier" src="${PICTURE}">`);
    expect(html.split(PICTURE)).toHaveLength(2);
  });

  it("leaves the mock's file as it was", async () => {
    await built('iframe');
    expect(readFileSync(file, 'utf8')).toBe(PAGE);
  });
});
