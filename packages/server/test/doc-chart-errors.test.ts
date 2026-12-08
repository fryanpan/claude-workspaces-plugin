/**
 * A `<PlotChart>` whose spec the page refuses reads, to an agent, as one more
 * code block. `plotChartError` gives the page's reason, and `get_doc` puts it
 * on the chart's block as `chartError`, so an agent reading the doc back sees
 * the chart is broken. The end-to-end case drives the real MCP child against a
 * real server, the path a session's `get_doc` takes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { plotChartError } from '../src/doc-chart-errors.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { FULL_ARM, type StdioChild, startChild } from './relay-harness.ts';
import { seedBoard } from './workspace-seed.ts';

const ROWS = '{ "w": [{ "x1": 2010, "x2": 2014 }] }';
const GOOD = `<PlotChart title="Riverbend works" data={${ROWS}} marks={[{ "mark": "rectX", "data": "w", "options": { "x1": "x1", "x2": "x2", "fill": "#e9edf2" } }]} />`;
const BAD = `<PlotChart title="Harborlight works" data={${ROWS}} marks={[{ "mark": "hexagon", "data": "w" }]} />`;

describe('plotChartError', () => {
  it('passes a chart that draws, and any block that is not a PlotChart', () => {
    expect(plotChartError(GOOD)).toBeNull();
    expect(plotChartError('<StreetMap markers={[]} />')).toBeNull();
    expect(plotChartError("import Map from './map.ts'")).toBeNull();
    expect(plotChartError('{/* a comment */}')).toBeNull();
  });

  it('gives the message the page shows for a refused spec', () => {
    expect(plotChartError(BAD)).toBe('Mark 1: unknown mark "hexagon"');
    expect(plotChartError(`<PlotChart data={${ROWS}} />`)).toBe(
      '`marks` must be a list of at least one mark',
    );
    expect(
      plotChartError(`<PlotChart data={${ROWS}} preset={{ "type": "pie", "data": "w" }} />`),
    ).toBe('unknown preset "pie"');
    expect(plotChartError(`<PlotChart marks={[{ "mark": "dot", "data": "missing" }]} />`)).toBe(
      'Mark 1: no data named "missing"',
    );
  });

  it('refuses a preset missing a field, and a mark option the page refuses', () => {
    expect(
      plotChartError(`<PlotChart data={${ROWS}} preset={{ "type": "lines", "data": "w" }} />`),
    ).toMatch(/^The lines preset/);
    expect(
      plotChartError(
        `<PlotChart data={${ROWS}} marks={[{ "mark": "dot", "data": "w", "options": { "href": "x" } }]} />`,
      ),
    ).toBe('Mark 1: the href option is not allowed');
  });

  it('leaves a tag the doc imports as a component to the component', () => {
    expect(plotChartError(BAD, new Set([BAD]))).toBeNull();
  });

  it('names a prop that is not a literal, and a tag that does not close', () => {
    expect(plotChartError('<PlotChart data={rows} marks={marks} />')).toBe(
      'Not a literal, so not drawn: data, marks',
    );
    expect(plotChartError('<PlotChart marks={[{ "mark": "dot" }]')).toBe(
      '<PlotChart> is not closed: a quote, a brace or the > is missing',
    );
  });
});

describe('get_doc, through the MCP child, carries a refused chart’s error', () => {
  let handle: ServerHandle;
  let root: string;
  let ws: string;
  let child: StdioChild;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'doc-chart-errors-'));
    const repo = join(root, 'repo');
    mkdirSync(repo);
    writeFileSync(join(repo, 'works.mdx'), `# Works\n\n${GOOD}\n\n${BAD}\n`);
    handle = createServer({ port: 0, dataDir: join(root, 'data') });
    const base = `http://127.0.0.1:${handle.port}`;
    ws = await seedBoard(base, { name: 'Saltmarsh' });
    const r = await fetch(`${base}/workspaces/${ws}/docs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        docId: 'works',
        type: 'markdown',
        sourceUrl: join(repo, 'works.mdx'),
      }),
    });
    expect(r.ok, await r.text()).toBe(true);
    child = startChild(FULL_ARM, { FEEDBACK_BASE_URL: base }, root);
    await child.handshake();
  }, 60_000);

  afterAll(async () => {
    await child?.stop();
    await handle?.stop();
    rmSync(root, { recursive: true, force: true });
  });

  it('puts the error on the broken chart’s block and on no other', async () => {
    const res = await child.callTool('get_doc', { workspaceId: ws, docId: 'works' });
    expect(res.isError, res.text).toBe(false);
    const { blocks } = JSON.parse(res.text) as {
      blocks: Array<{ text: string; chartError?: string }>;
    };
    const good = blocks.find((b) => b.text.includes('Riverbend works'));
    const bad = blocks.find((b) => b.text.includes('Harborlight works'));
    // Both charts reached the read, so the absence on the good one means
    // something rather than a missing block.
    expect(good).toBeDefined();
    expect(good?.chartError).toBeUndefined();
    expect(bad?.chartError).toBe('Mark 1: unknown mark "hexagon"');
  }, 30_000);
});
