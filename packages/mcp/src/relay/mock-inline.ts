/**
 * A lead's mock, read on the lead's own machine.
 *
 * `attach_mockup` names a file, and the tool runs in the server, which cannot
 * read a lead's files: they are on another machine, or behind the lead's
 * walls. This relay runs beside the lead as the lead's user, so it reads the
 * file and sends its contents as `html` in the path's place. The server keeps
 * the copy (packages/server/src/routes/mockup-upload.ts).
 */
import { constants, closeSync, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { extname, isAbsolute } from 'node:path';
import { type Rpc, isRecord } from './relay-wire.ts';

/** The server's own limit, `MOCK_HTML_MAX_BYTES` in mockup-upload.ts. */
export const MOCK_FILE_MAX_BYTES = 4 * 1024 * 1024;
/** The tool, and the name it had before. */
const MOCK_TOOLS = ['attach_mockup', 'bind_mock'];

export type MockRead = { html: string } | { problem: string };

/** The file's text, or why it cannot be sent. Opened without blocking and
 *  judged by its handle, so a pipe or a device is refused, not waited on. */
export function readMockFile(path: string): MockRead {
  if (!isAbsolute(path)) return { problem: 'the path must be absolute' };
  if (extname(path).toLowerCase() !== '.html') return { problem: 'the file must end in .html' };
  let fd: number;
  try {
    // A link's name is not its file's, so the suffix is asked of both.
    const real = realpathSync(path);
    if (extname(real).toLowerCase() !== '.html')
      return { problem: 'it links to a file that does not end in .html' };
    fd = openSync(real, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (e) {
    return { problem: `it cannot be read (${(e as NodeJS.ErrnoException).code ?? 'error'})` };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { problem: 'it is not a regular file' };
    if (stat.size > MOCK_FILE_MAX_BYTES)
      return { problem: `it is larger than ${MOCK_FILE_MAX_BYTES / (1024 * 1024)} MB` };
    return { html: readFileSync(fd, 'utf8') };
  } catch (e) {
    return { problem: `it cannot be read (${(e as NodeJS.ErrnoException).code ?? 'error'})` };
  } finally {
    closeSync(fd);
  }
}

/**
 * The call to send in place of `msg`, or the answer that refuses it. Null
 * when `msg` is not a mock named by a path, and is sent as it came.
 */
export function inlineMock(
  msg: Rpc,
  read: (path: string) => MockRead,
): { line?: string; refusal?: string } | null {
  const params = isRecord(msg.params) ? msg.params : {};
  const args = isRecord(params.arguments) ? params.arguments : {};
  if (!MOCK_TOOLS.includes(params.name as string)) return null;
  const { sourceHtmlPath, ...rest } = args;
  if (typeof sourceHtmlPath !== 'string' || sourceHtmlPath === '' || args.html !== undefined)
    return null;
  const got = read(sourceHtmlPath);
  if ('html' in got) {
    const sent = { ...msg, params: { ...params, arguments: { ...rest, html: got.html } } };
    return { line: JSON.stringify(sent) };
  }
  const text = `The mock at ${sourceHtmlPath} was not sent: ${got.problem}. Nothing on the board changed.`;
  return {
    refusal: JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id ?? null,
      result: { content: [{ type: 'text', text }], isError: true },
    }),
  };
}
