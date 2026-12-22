/** The loopback stand-in for a project machine that the board move's tests move onto. */
import { importBoard } from '../../../infra/project-machine/board-bundle.ts';
import { boardPrint, loopbackGet } from '../../../infra/project-machine/board-print.ts';
import {
  readImportRecord,
  replaceBoard,
  writeImportRecord,
} from '../../../infra/project-machine/board-replace.ts';
import type { MoveTarget } from '../../../infra/project-machine/move-board.ts';
import { type BootedBin, stopBin as stop } from './boot-bin.ts';

export function api(base: string) {
  const host = `localhost:${new URL(base).port}`;
  return async (method: string, path: string, body?: unknown): Promise<Record<string, unknown>> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { host, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text}`);
    return JSON.parse(text) as Record<string, unknown>;
  };
}

/**
 * A target on this machine: the move stops it, imports, and boots it again.
 * `boot` starts a server on a data dir. Its import records live in `<dataDir>-imports`, as `/data/board-imports` on a machine.
 */
export function loopbackTarget(
  dataDir: string,
  start: BootedBin,
  boot: (dataDir: string) => Promise<BootedBin>,
): MoveTarget & { server: () => BootedBin } {
  let server = start;
  const imports = `${dataDir}-imports`;
  return {
    describe: 'the loopback target',
    server: () => server,
    async holds(boardId) {
      const res = await fetch(`${server.base}/workspaces/${boardId}?format=json`, {
        headers: { host: `localhost:${new URL(server.base).port}` },
      });
      return res.status === 200;
    },
    async importBundle(bundleDir, boardId, supersede) {
      await stop(server.child);
      try {
        if (!supersede) return importBoard(bundleDir, dataDir);
        return replaceBoard(bundleDir, dataDir, imports, boardId, supersede.stamp).superseded.dir;
      } finally {
        server = await boot(dataDir);
      }
    },
    print(boardId, limits) {
      return boardPrint(loopbackGet(server.base), dataDir, boardId, limits);
    },
    async recordImport(boardId) {
      const print = await boardPrint(loopbackGet(server.base), dataDir, boardId);
      writeImportRecord(imports, boardId, print);
    },
    async recordedPrint(boardId) {
      return readImportRecord(imports, boardId);
    },
  };
}
