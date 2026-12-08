/**
 * The two scoped deletes an agent makes through the doc routes:
 * `delete_section` (a heading and everything under it) and
 * `delete_block_at_anchor` (the block an agent anchor sits in, or one image
 * by its src). Both are
 * declared in `routes/doc-edits-contract.ts`. Each case drives the route on a
 * real server and reads the doc back, so what is asserted is what a reader
 * of the doc would see afterwards.
 *
 * All fixtures are synthetic.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prose } from '@claude-workspaces/core';
import type * as Y from 'yjs';
import { type ServerHandle, createServer } from '../src/server.ts';
import { waitForFileToBe } from './wait-for.ts';
import { seedBoard } from './workspace-seed.ts';

let handle: ServerHandle;
let dataDir: string;
let base = '';
let ws = '';
let made = 0;

async function post(path: string, body: unknown): Promise<{ status: number; json: unknown }> {
  const r = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json() };
}

/** A new file-backed doc holding `markdown`; answers its path under the board. */
async function docWith(markdown: string): Promise<string> {
  made++;
  const docId = `riverbend-notes-${made}`;
  const file = join(dataDir, `${docId}.md`);
  writeFileSync(file, markdown);
  const r = await post(`/workspaces/${ws}/docs`, { docId, sourceUrl: file });
  expect(r.status).toBe(200);
  return `/workspaces/${ws}/docs/${docId}`;
}

/** The live doc's markdown, as a page open on it holds it. */
const liveMarkdown = (doc: string): string => {
  const live = handle.docStore.peek(doc.split('/').pop() ?? '');
  return live ? prose.serializeFragmentToMarkdown(prose.getProseFragment(live.ydoc)) : '';
};

/** The `.md` behind a doc from `docWith`. An image shows only there, never in plainText. */
const fileOf = (doc: string) => join(dataDir, `${doc.split('/').pop()}.md`);

async function plainText(doc: string): Promise<string> {
  const r = await fetch(`${base}${doc}/content`);
  return ((await r.json()) as { plainText: string }).plainText;
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'doc-scoped-deletes-'));
  handle = createServer({ port: 0, dataDir, requireSignInToWrite: false });
  base = `http://127.0.0.1:${handle.port}`;
  ws = await seedBoard(base, { name: 'Saltmarsh' });
});

afterAll(() => {
  handle.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('POST …/delete_section', () => {
  it('removes the heading and its body, and keeps the sections around it', async () => {
    const doc = await docWith(
      '# Plan\n\n## Keep\n\nStays.\n\n## Drop\n\nGoes.\n\n## After\n\nAlso stays.\n',
    );
    const r = await post(`${doc}/delete_section`, { heading: 'Drop', level: 2 });
    expect(r.status).toBe(200);
    const text = await plainText(doc);
    expect(text).not.toContain('Goes.');
    expect(text).toContain('Stays.');
    expect(text).toContain('Also stays.');
  });

  it('refuses a heading the doc does not have, and changes nothing', async () => {
    const doc = await docWith('# Plan\n\n## Keep\n\nStays.\n');
    const r = await post(`${doc}/delete_section`, { heading: 'Missing' });
    expect(r.status).toBe(409);
    expect(await plainText(doc)).toContain('Stays.');
  });
});

describe('POST …/delete_block_at_anchor', () => {
  it('removes the block an agent anchor sits in', async () => {
    const doc = await docWith('# Plan\n\nFirst paragraph.\n\nSecond paragraph.\n');
    const anchor = await post(`${doc}/agent_anchors`, { find: 'Second paragraph' });
    expect(anchor.status).toBe(200);
    const anchorId = (anchor.json as { anchorId: string }).anchorId;
    const r = await post(`${doc}/delete_block_at_anchor`, { anchorId });
    expect(r.status).toBe(200);
    const text = await plainText(doc);
    expect(text).not.toContain('Second paragraph.');
    expect(text).toContain('First paragraph.');
  });

  it('refuses an anchor that does not exist, and changes nothing', async () => {
    const doc = await docWith('# Plan\n\nOnly paragraph.\n');
    const r = await post(`${doc}/delete_block_at_anchor`, { anchorId: 'no-such-anchor' });
    expect(r.status).toBe(409);
    expect(await plainText(doc)).toContain('Only paragraph.');
  });

  it('removes one image, named by its src as the doc writes it', async () => {
    const doc = await docWith(
      '# Harborlight\n\n![](../images/chart.png)\n\nBetween.\n\n![](../images/map.png)\n',
    );
    const r = await post(`${doc}/delete_block_at_anchor`, { imageSrc: '../images/chart.png' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const after = '# Harborlight\n\nBetween.\n\n![](../images/map.png)\n';
    expect(liveMarkdown(doc)).toBe(after);
    await waitForFileToBe(fileOf(doc), after);
  });

  it('removes an image nested in a list item, and keeps the item', async () => {
    const doc = await docWith('- Saltmarsh\n- Riverbend\n');
    // The markdown parser does not nest an image line in a list item, but the
    // editor can, so the image goes into the first item's live content.
    const live = handle.docStore.peek(doc.split('/').pop() ?? '');
    const list = prose.getProseFragment(live!.ydoc).get(0) as Y.XmlElement;
    const item = list.get(0) as Y.XmlElement;
    live!.ydoc.transact(() => item.push([prose.imageFromLine('![](img/in-list.png)')]));
    const before = item.toArray().length;
    const r = await post(`${doc}/delete_block_at_anchor`, { imageSrc: 'img/in-list.png' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(item.toArray().length).toBe(before - 1);
    const md = liveMarkdown(doc);
    expect(md).toBe('- Saltmarsh\n- Riverbend\n');
    await waitForFileToBe(fileOf(doc), md);
  });

  it('refuses an image src that repeats without an occurrence, and takes the one it names', async () => {
    const doc = await docWith('![a](img/x.png)\n\nRiverbend.\n\n![b](img/x.png)\n');
    const ambiguous = await post(`${doc}/delete_block_at_anchor`, { imageSrc: 'img/x.png' });
    expect(ambiguous.status).toBe(409);
    expect(ambiguous.json).toMatchObject({ error: 'ambiguous', count: 2 });
    const second = await post(`${doc}/delete_block_at_anchor`, {
      imageSrc: 'img/x.png',
      occurrence: 2,
    });
    expect(second.status).toBe(200);
    // The refused call took neither: only the second image is gone.
    expect(liveMarkdown(doc)).toBe('![a](img/x.png)\n\nRiverbend.\n');
    await waitForFileToBe(fileOf(doc), '![a](img/x.png)\n\nRiverbend.\n');
  });

  it('refuses an image the doc does not have, and changes nothing', async () => {
    const doc = await docWith('![](img/here.png)\n\nSaltmarsh.\n');
    const r = await post(`${doc}/delete_block_at_anchor`, { imageSrc: 'img/gone.png' });
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ error: 'no-match' });
    expect(liveMarkdown(doc)).toContain('![](img/here.png)');
    const both = await post(`${doc}/delete_block_at_anchor`, {
      imageSrc: 'img/here.png',
      anchorId: 'a-1',
    });
    expect(both.status).toBe(400);
    const stray = await post(`${doc}/delete_block_at_anchor`, { anchorId: 'a-1', occurrence: 1 });
    expect(stray.status).toBe(400);
    // An edit elsewhere writes the whole doc back; the image is still in it.
    const edit = await post(`${doc}/find_and_replace`, {
      find: 'Saltmarsh',
      replace: 'Harborlight',
    });
    expect(edit.status).toBe(200);
    await waitForFileToBe(fileOf(doc), '![](img/here.png)\n\nHarborlight.\n');
  });
});
