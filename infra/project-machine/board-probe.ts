#!/usr/bin/env bun
/**
 * Runs ON the machine, over `fly ssh console`, for `machine:move-board`:
 * `holds` and `import` as root, `fingerprint` as cw, because it calls the
 * server's REST and the loopback uid door admits cw alone (`asCw`, mac-ops.ts).
 *
 *   bun board-probe.ts holds <board>                  {"holds": true|false}
 *   bun board-probe.ts import <bundle dir>            the bundle into the data dir;
 *                                                     only while /data/maintenance holds the server off
 *   bun board-probe.ts fingerprint <board> [<limits>] the board's fingerprint (board-print.ts)
 *   bun board-probe.ts record-print <board>           records it as the print at import (as cw)
 *   bun board-probe.ts recorded <board>               {"recorded": <print> | null}
 *   bun board-probe.ts replace <bundle dir> <board> <stamp>
 *                                                     moves the machine's copy aside, then imports
 *                                                     (board-replace.ts); maintenance only, as root
 *
 * `<limits>` is the base64 JSON of the source's log line counts, so the logs
 * are compared on what the export held. Talks to the server on loopback only.
 */
import { existsSync } from 'node:fs';
import { BOARD_ID, holdsBoard, importBoard } from './board-bundle.ts';
import { type BoardLimits, boardPrint, loopbackGet } from './board-print.ts';
import { readImportRecord, replaceBoard, writeImportRecord } from './board-replace.ts';

const DATA = process.env.CW_DATA_DIR ?? '/data/cw';
const BASE = 'http://127.0.0.1:8787';
const IMPORTS = '/data/board-imports';
const MAINTENANCE = '/data/maintenance';

function board(arg: string | undefined): string {
  if (!arg || !BOARD_ID.test(arg)) throw new Error(`not a board id: ${arg}`);
  return arg;
}

async function run(cmd: string | undefined, a: string | undefined, b: string | undefined) {
  if (cmd === 'holds') return { holds: holdsBoard(DATA, board(a)) };
  if (cmd === 'import' || cmd === 'replace') {
    if (!existsSync(MAINTENANCE)) {
      throw new Error(
        'refusing to import while the server runs: touch /data/maintenance and restart',
      );
    }
  }
  if (cmd === 'replace') {
    const stamp = process.argv[5];
    if (!a || !stamp) throw new Error('replace <bundle dir> <board> <stamp>');
    const r = replaceBoard(a, DATA, IMPORTS, board(b), stamp);
    return {
      imported: r.manifest.boardId,
      files: r.manifest.files.length,
      superseded: r.superseded.dir,
    };
  }
  if (cmd === 'import') {
    if (!a) throw new Error('import <bundle dir> <board>');
    const m = importBoard(a, DATA, board(b));
    return { imported: m.boardId, files: m.files.length };
  }
  if (cmd === 'fingerprint') {
    const limits = b ? (JSON.parse(Buffer.from(b, 'base64').toString('utf8')) as BoardLimits) : {};
    return boardPrint(loopbackGet(BASE), DATA, board(a), limits);
  }
  if (cmd === 'record-print') {
    const print = await boardPrint(loopbackGet(BASE), DATA, board(a));
    writeImportRecord(IMPORTS, board(a), print);
    return { recorded: true };
  }
  if (cmd === 'recorded') return { recorded: readImportRecord(IMPORTS, board(a)) };
  throw new Error('holds, import, replace, fingerprint, record-print or recorded');
}

run(process.argv[2], process.argv[3], process.argv[4]).then(
  (out) => console.log(JSON.stringify(out)),
  (err: unknown) => {
    console.error(`[board-probe] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
