/**
 * How a test starts the full stdio MCP child.
 *
 * The plugin no longer ships the child's bundle (`packages/plugin/mcp/index.js`
 * — its last release is the git tag `mcp-full-child-rollback`). Its tool code
 * still runs: the server hosts it per session at `/mcp`, and the relay every
 * session now runs forwards to that. So the tests that drive a tool over the
 * MCP wire start the child themselves, under bun.
 *
 * They start it joined into one file. Forty test files start it some seventy
 * times, and from source every start reads and compiles three hundred modules:
 * 0.28s of CPU a start against 0.12s joined, and 0.1s to join (CI run
 * 50341868829). Each test worker joins it from the source it finds, so there
 * is no build step to forget and no committed copy to drift.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** `packages/mcp/src/mcp.ts`, the full child's stdio entry. */
const MCP_SOURCE = resolve(import.meta.dirname, '../../src/mcp.ts');
const JOINED = resolve(import.meta.dirname, '../../../../node_modules/.cache/cw-mcp-child');

/**
 * The bun binary that runs it: this process when the suite runs under bun,
 * otherwise the one on PATH (vitest runs under node; CI installs bun).
 */
export const BUN_BIN: string = process.versions.bun
  ? process.execPath
  : execFileSync('/bin/sh', ['-c', 'command -v bun'], { encoding: 'utf8' }).trim();

/** One name for every worker and run: each writes the source as it stands, and
 *  the rename means a starting child reads a whole file, old or new. */
function joinChild(): string {
  const path = join(JOINED, 'child.js');
  const part = `${path}.${process.pid}`;
  mkdirSync(JOINED, { recursive: true });
  execFileSync(BUN_BIN, ['build', MCP_SOURCE, '--target=bun', `--outfile=${part}`]);
  renameSync(part, path);
  return path;
}

/** Kept on the global object: a shared worker evaluates this module again for
 *  each test file, and the source does not change during a run. */
const KEPT = Symbol.for('cw.mcp.child');
const kept = globalThis as { [KEPT]?: string };

/** The full child as one file. Run it with `BUN_BIN`. */
export function mcpChild(): string {
  kept[KEPT] ??= joinChild();
  return kept[KEPT];
}
