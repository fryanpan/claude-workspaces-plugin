/** Request and response bodies that go straight to disk, or carry a line first. */
import { closeSync, openSync, readSync, rmSync, writeSync } from 'node:fs';

export type Bytes = ReadableStream<Uint8Array<ArrayBuffer>>;

/**
 * Write `body` to `path` (mode 600) as it arrives, stopping at `max` bytes,
 * so a chunked body with no length is never buffered whole first.
 */
export async function saveBody(
  body: Bytes | null,
  path: string,
  max: number,
): Promise<number | 'too-large'> {
  const fd = openSync(path, 'w', 0o600);
  let size = 0;
  try {
    if (!body) return 0;
    const reader = body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return size;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => undefined);
        return 'too-large';
      }
      writeSync(fd, value);
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * `path` as a stream that holds one piece in memory at a time. The file is
 * gone from its folder at once; its space is freed when the stream ends.
 */
export function streamOnce(path: string): Bytes {
  const fd = openSync(path, 'r');
  rmSync(path, { force: true });
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull: (c) => {
      const piece = new Uint8Array(256 * 1024);
      const n = readSync(fd, piece);
      if (n > 0) return c.enqueue(piece.subarray(0, n));
      closeSync(fd);
      c.close();
    },
    cancel: () => closeSync(fd),
  });
}

/** `body` as JSON, or null when it is not JSON or runs past `max` bytes, unread beyond that. */
export async function readJson(body: Bytes | null, max: number): Promise<unknown> {
  if (!body) return null;
  const reader = body.getReader();
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * The text before the first newline, and the bytes after it as their own
 * stream. Null when no newline comes within `max` bytes.
 */
export async function takeFirstLine(
  body: Bytes | null,
  max: number,
): Promise<{ line: string; rest: Bytes } | null> {
  if (!body) return null;
  const reader = body.getReader();
  const head: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return null;
    const at = value.indexOf(10);
    if (size + (at < 0 ? value.byteLength : at) > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    if (at < 0) {
      head.push(value);
      size += value.byteLength;
      continue;
    }
    head.push(value.subarray(0, at));
    const left = value.subarray(at + 1);
    return {
      line: Buffer.concat(head).toString('utf8'),
      rest: new ReadableStream<Uint8Array<ArrayBuffer>>({
        start: (c) => {
          if (left.byteLength > 0) c.enqueue(left);
        },
        pull: async (c) => {
          const next = await reader.read();
          if (next.done) c.close();
          else c.enqueue(next.value);
        },
        cancel: (why) => reader.cancel(why),
      }),
    };
  }
}
