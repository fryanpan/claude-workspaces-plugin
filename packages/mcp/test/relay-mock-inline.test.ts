/**
 * The relay reads a lead's mock where the lead is (src/relay/mock-inline.ts),
 * so `attach_mockup(docId, sourceHtmlPath)` works for a session whose files
 * the server cannot read.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MOCK_FILE_MAX_BYTES, inlineMock, readMockFile } from '../src/relay/mock-inline.ts';
import { createRelay } from '../src/relay/relay-core.ts';

const PAGE = '<!doctype html><body><h1>"Saltmarsh" tide chart</h1></body>';
let dir = '';
let page = '';

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'relay-mock-'));
  page = join(dir, 'mock.html');
  writeFileSync(page, PAGE);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const call = (name: string, args: Record<string, unknown>, id = 7) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: args },
});

describe('what is sent for a mock named by a path', () => {
  it('carries the file’s HTML in the path’s place, under both tool names', () => {
    for (const name of ['attach_mockup', 'bind_mock']) {
      const out = inlineMock(
        call(name, { workspaceId: 'w-1', docId: 'm', title: 'T', sourceHtmlPath: page }),
        readMockFile,
      );
      expect(JSON.parse(out?.line ?? '')).toEqual(
        call(name, { workspaceId: 'w-1', docId: 'm', title: 'T', html: PAGE }),
      );
    }
  });

  it('leaves every other call as it came', () => {
    const read = vi.fn(readMockFile);
    expect(inlineMock(call('attach_markdown', { path: page }), read)).toBeNull();
    expect(inlineMock(call('post_status', { sourceHtmlPath: page }), read)).toBeNull();
    expect(inlineMock(call('attach_mockup', { html: PAGE }), read)).toBeNull();
    expect(inlineMock({ jsonrpc: '2.0', id: 1, method: 'tools/call' }, read)).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses here, with the reason, a file it cannot send', () => {
    const folder = join(dir, 'folder.html');
    mkdirSync(folder);
    const big = join(dir, 'big.html');
    writeFileSync(big, Buffer.alloc(MOCK_FILE_MAX_BYTES + 1, 97));
    const notes = join(dir, 'notes.md');
    writeFileSync(notes, '# Notes\n');
    const link = join(dir, 'link.html');
    symlinkSync(notes, link);
    for (const [path, why] of [
      [join(dir, 'absent.html'), 'ENOENT'],
      ['mock.html', 'absolute'],
      [notes, '.html'],
      [link, 'links to'],
      [folder, 'regular file'],
      [big, '4 MB'],
    ] as const) {
      const out = inlineMock(call('attach_mockup', { sourceHtmlPath: path }), readMockFile);
      expect(out?.line).toBeUndefined();
      const answer = JSON.parse(out?.refusal ?? '') as {
        id: number;
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect([path, answer.id, answer.result.isError]).toEqual([path, 7, true]);
      expect(answer.result.content[0]?.text).toContain(why);
    }
  });
});

describe('the relay', () => {
  /** A relay over a server that records what each tool call carried. */
  async function relayWith(readMock?: typeof readMockFile) {
    const sent: Array<Record<string, unknown>> = [];
    const written: string[] = [];
    const relay = createRelay({
      env: { CW_BASE_URL: 'http://127.0.0.1:9' },
      cwd: dir,
      homedir: () => dir,
      existsSync: () => false,
      readFileSync: () => '',
      write: (line) => written.push(line),
      log: () => {},
      ...(readMock ? { readMock } : {}),
      fetch: async (_url, init) => {
        if (init?.method !== 'POST') return new Response('', { status: 405 });
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        if (body.method === 'tools/call') sent.push(body);
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }), {
          status: 200,
          headers: { 'mcp-session-id': 's-1' },
        });
      },
    });
    const ask = async (msg: { id: number }) => {
      relay.receive(JSON.stringify(msg));
      await vi.waitFor(() =>
        expect(written.some((l) => (JSON.parse(l) as { id?: number }).id === msg.id)).toBe(true),
      );
      return JSON.parse(written.at(-1) ?? '') as { result: { isError?: boolean } };
    };
    await ask({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } as { id: number });
    return { relay, sent, ask };
  }
  const argsOf = (body?: Record<string, unknown>) =>
    (body?.params as { arguments?: unknown } | undefined)?.arguments;

  it('sends a lead’s mock as HTML, and sends nothing when it cannot be read', async () => {
    const { relay, sent, ask } = await relayWith(readMockFile);
    await ask(call('attach_mockup', { docId: 'm', sourceHtmlPath: page }, 2));
    expect(argsOf(sent[0])).toEqual({ docId: 'm', html: PAGE });
    const refused = await ask(call('attach_mockup', { docId: 'm', sourceHtmlPath: '/no.html' }, 3));
    expect(refused.result.isError).toBe(true);
    expect(sent).toHaveLength(1);
    await relay.close();
  });

  it('sends the path itself for a session on the server’s own machine', async () => {
    const { relay, sent, ask } = await relayWith();
    await ask(call('attach_mockup', { docId: 'm', sourceHtmlPath: page }, 2));
    expect(argsOf(sent[0])).toEqual({ docId: 'm', sourceHtmlPath: page });
    await relay.close();
  });
});
