/**
 * Home asks each board's event log for its last hour. It used to parse every
 * board's whole log to find it, synchronously, inside the page load. These
 * count rows read, never time.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readEventRowsSince } from '../src/event-log-tail.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import type { ThreadSummarizer } from '../src/summarize.ts';
import { eventsLogPath } from '../src/task-event-bus.ts';
import { waitFor } from './wait-for.ts';

const dataDir = mkdtempSync(join(tmpdir(), 'event-log-tail-'));
mkdirSync(join(dataDir, 'workspaces'), { recursive: true });
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const row = (ts: number, text = '') =>
  `${JSON.stringify({ event: 'task.status_changed', ts, text })}\n`;
const write = (ws: string, text: string) => writeFileSync(eventsLogPath(dataDir, ws), text);
const stamps = async (ws: string, since: number) =>
  (await readEventRowsSince(dataDir, ws, since)).map((r) => r.ts as number);

describe('readEventRowsSince', () => {
  it('reads the newest rows and leaves the rest of a long log unread', async () => {
    const total = 50_000;
    write('w-long', Array.from({ length: total }, (_, i) => row(i + 1)).join(''));
    const got = await stamps('w-long', total - 10);
    expect(got.slice(-10)).toEqual(Array.from({ length: 10 }, (_, i) => total - 9 + i));
    expect(got.length).toBeLessThan(total / 10);
    // Control: asked for everything, it reads everything, once, in order.
    const all = await stamps('w-long', 0);
    expect(all).toEqual(Array.from({ length: total }, (_, i) => i + 1));
  });

  it('joins a row longer than a chunk, with multi-byte text across the cut', async () => {
    const long = '漁港'.repeat(40_000);
    write('w-wide', `${row(1)}${row(2, long)}${row(3)}`);
    const rows = await readEventRowsSince(dataDir, 'w-wide', 0);
    expect(rows.map((r) => r.ts)).toEqual([1, 2, 3]);
    expect(rows[1]?.text === long).toBe(true);
  });

  it('skips a torn tail line, and answers empty for a board with no log', async () => {
    write('w-torn', `${row(1)}${row(2)}{"event":"task.sta`);
    expect(await stamps('w-torn', 0)).toEqual([1, 2]);
    expect(await stamps('w-none', 0)).toEqual([]);
  });

  it('does not stop at one old row written among new ones', async () => {
    const filler = Array.from({ length: 3_000 }, (_, i) => row(1_000 + i)).join('');
    write('w-mixed', `${row(999)}${filler}${row(5)}${filler}`);
    expect((await stamps('w-mixed', 998)).length).toBe(6_002);
  });
});

describe('Home', () => {
  let handle: ServerHandle | undefined;
  afterAll(() => handle?.stop());

  it('tells the summarizer the last hour only, and a new load shows what changed since', async () => {
    const prompts: string[] = [];
    const home = mkdtempSync(join(dataDir, 'home-'));
    handle = createServer({
      port: 0,
      dataDir: home,
      spawnerAgentId: null,
      homeWarmMs: null,
      summarizer: {
        generateBoardSummary: async ({ user }: { user: string }) => {
          prompts.push(user);
          return 'Moving the Riverbend export onto the new schema.';
        },
      } as unknown as ThreadSummarizer,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    const load = async () => {
      const res = await fetch(`${base}/`);
      expect(res.status).toBe(200);
      return res.text();
    };
    const ws = handle.tasks.createWorkspace('Harborlight').id;
    const old = Date.now() - 48 * 3_600_000;
    const log = eventsLogPath(home, ws);
    mkdirSync(join(home, 'workspaces'), { recursive: true });
    writeFileSync(
      log,
      Array.from({ length: 2_000 }, () => row(old, 'Saltmarsh long ago')).join(''),
    );
    appendFileSync(log, row(Date.now(), 'Riverbend export moved'));

    const first = await load();
    expect(first).toContain('Harborlight');
    expect(first).not.toContain('Review Items for You');
    await waitFor(() => prompts.length === 1, { describe: 'the board summary was asked for' });
    expect(prompts[0]).toContain('Riverbend export moved');
    expect(prompts[0]).not.toContain('Saltmarsh long ago');

    // A change made elsewhere: an agent files an ask on that board.
    const made = handle.tasks.createTask(ws, { title: 'Pick the Riverbend schema' });
    if (!made.ok) throw new Error('task not created');
    const asked = handle.tasks.addReviewItem(
      made.task.id,
      { review_type: 'question', headline: 'Which Riverbend schema?' },
      { actor: { id: 'agent-harborlight', name: 'Harborlight Agent', kind: 'agent' } },
    );
    expect(asked.ok).toBe(true);
    const second = await load();
    expect(second).toContain('Review Items for You');
    expect(second).toContain('Moving the Riverbend export onto the new schema.');
  });
});
