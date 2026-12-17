/**
 * The newest rows of a board's `events.jsonl`, read back from its end.
 *
 * The log only grows (`task-event-bus.ts` appends, and the uptime monitor adds
 * a tick every five minutes), so a board months old holds tens of thousands of
 * rows. Home asks each board for its last hour (`board-summary.ts`), and read
 * every board's whole log in one synchronous pass to find it: 25 boards of
 * 23,000 rows put 2.5M strings on the heap. This reads only as far back as the
 * rows asked for, off the event loop, a chunk at a time.
 */
import { open } from 'node:fs/promises';
import type { BriefEventRow } from './home-brief.ts';
import { eventsLogPath } from './task-event-bus.ts';

const CHUNK_BYTES = 64 * 1024;
const NEWLINE = 0x0a;

/** The rows on `bytes`' lines, skipping a torn or damaged one. */
function rowsOf(bytes: Buffer): BriefEventRow[] {
  const rows: BriefEventRow[] = [];
  for (const line of bytes.toString('utf8').split('\n')) {
    if (line.trim().length === 0) continue;
    try {
      rows.push(JSON.parse(line) as BriefEventRow);
    } catch {
      // A crash mid-append tears the last line; the rest still reads.
    }
  }
  return rows;
}

/**
 * Every row written after `since`, oldest first, and some written before it:
 * the read stops at the first chunk from the end whose dated rows are all at
 * or before `since`, so the caller still filters by `ts`. Empty for a board
 * with no log.
 */
export async function readEventRowsSince(
  dataDir: string,
  workspaceId: string,
  since: number,
): Promise<BriefEventRow[]> {
  const file = await open(eventsLogPath(dataDir, workspaceId), 'r').catch(
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    },
  );
  if (!file) return [];
  try {
    const parts: BriefEventRow[][] = [];
    let at = (await file.stat()).size;
    /** The head of the chunk after this one: the end of a line begun here. */
    let carry: Buffer[] = [];
    while (at > 0) {
      const from = Math.max(0, at - CHUNK_BYTES);
      const buf = Buffer.alloc(at - from);
      const { bytesRead } = await file.read(buf, 0, buf.length, from);
      const chunk = buf.subarray(0, bytesRead);
      at = from;
      // The bytes before the first newline may be the end of an earlier line.
      const cut = from === 0 ? 0 : chunk.indexOf(NEWLINE) + 1;
      if (from > 0 && cut === 0) {
        carry.unshift(chunk);
        continue;
      }
      const rows = rowsOf(Buffer.concat([chunk.subarray(cut), ...carry]));
      carry = [chunk.subarray(0, cut)];
      parts.unshift(rows);
      const dated = rows.filter((r) => typeof r.ts === 'number');
      if (dated.length > 0 && dated.every((r) => (r.ts as number) <= since)) break;
    }
    return parts.flat();
  } finally {
    await file.close();
  }
}
