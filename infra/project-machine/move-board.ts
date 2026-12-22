#!/usr/bin/env bun
/**
 * Moves one board from the Mac's server onto a project machine, with the
 * same ids, so `/workspaces/<id>/…` links keep working behind the router.
 *
 *   bun run machine:move-board --board <id> --project <name> [--dry-run | --trial]
 *       [--replace-stale [--unrecorded-copy]]
 *       [--source-data-dir <dir>] [--source-url http://127.0.0.1:8787]
 *       [--sync-config <path> [--no-access]] [--target-url https://<project>-workspaces.<zone>]
 *
 * In order: fingerprint the board on the source, refuse if the target holds
 * it, export it (`board-bundle.ts`), fingerprint the source again and refuse
 * if anything changed while it was read, import it on the target with the
 * target's server stopped, fingerprint the target, and only when every part
 * matches archive the source board (`PUT /workspaces/<id>/retired`, a soft
 * delete). Nothing on the source is ever removed. `--dry-run` stops after
 * the export and says what would move. `--trial` takes every step but the
 * archive: the machine gets a copy, the source board stays live, and
 * `--replace-stale` replaces that copy when the real move runs.
 *
 * Every import records the target's print just after it. `--replace-stale`
 * lets a move go onto a target that already holds the board, but only when
 * the target's print still equals that record: the copy a failed move left,
 * which nobody has used. The copy is moved aside under the machine's
 * `/data/board-imports/<id>/superseded-<stamp>/`, never deleted
 * (`board-replace.ts`). A copy imported before records were kept has none;
 * `--unrecorded-copy` accepts it when its logs hold nothing the source's lack.
 *
 * The Mac paths its docs were bound to come back as `bindings`; with
 * `--sync-config` they are written into a config for `board-sync.ts`. Add
 * `--no-access` for a project with no Access application (board sign-in,
 * `CW_SIGNIN=better-auth`): the config then says `"access": false` in place
 * of the two Access keys, and the sync sends the board agent token alone.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { moveCommands } from '../../packages/server/src/provisioning/move-steps.ts';
import { BOARD_ID, type BoardManifest, MoveRefused, exportBoard } from './board-bundle.ts';
import {
  type BoardLimits,
  type BoardPrint,
  boardLimits,
  boardPrint,
  judgeMove,
  loopbackGet,
} from './board-print.ts';
import { stampNow } from './board-replace.ts';

/** The server a board moves onto. Two of these: a project machine, and a test's loopback server. */
export interface MoveTarget {
  describe: string;
  holds(boardId: string): Promise<boolean>;
  /**
   * Stops the target's server, imports the bundle, starts it again. With
   * `supersede`, first moves the target's copy aside under that stamp, and
   * answers the folder it went to as a string; anything else means none moved.
   */
  importBundle(bundleDir: string, boardId: string, supersede?: { stamp: string }): Promise<unknown>;
  print(boardId: string, limits: BoardLimits): Promise<BoardPrint>;
  /**
   * Records the board's print, as it stands now, as the print at import. A
   * target without it (`machine:push-board`) keeps no record and cannot
   * replace a copy.
   */
  recordImport?(boardId: string): Promise<void>;
  /** The print recorded at the copy's import, or null when none was. */
  recordedPrint?(boardId: string): Promise<BoardPrint | null>;
}

export interface MoveSource {
  dataDir: string;
  /** The source server, on loopback. */
  base: string;
}

export interface MoveResult {
  ok: boolean;
  archived: boolean;
  manifest: BoardManifest;
  lines: string[];
  /** Where the target's earlier copy was moved, when it was replaced. */
  superseded?: string;
}

const summary = (p: BoardPrint): string =>
  `docs ${p.docs.count} (${p.dangling.length} dangling doc id(s)), threads ${p.threads.count}, tasks ${p.tasks.count}, events ${p.events.lines} line(s), notes ${p.notes.lines} line(s)`;

/** Asks the source server, on loopback, to archive the board. Reversible. */
async function archiveSource(source: MoveSource, boardId: string, to: string): Promise<void> {
  const host = `localhost:${new URL(source.base).port || '80'}`;
  const res = await fetch(`${source.base}/workspaces/${encodeURIComponent(boardId)}/retired`, {
    method: 'PUT',
    headers: { host, 'content-type': 'application/json' },
    body: JSON.stringify({ retired: true, reason: `moved to ${to}`, author: 'move-board' }),
  });
  if (!res.ok)
    throw new Error(`archiving the source board answered ${res.status}: ${await res.text()}`);
}

/** Whether two exports of a board hold the same record and shared entries. */
function sameRecord(a: BoardManifest, b: BoardManifest): boolean {
  const record = (m: BoardManifest) =>
    m.files.find((f) => f.path === join('workspaces', `${m.boardId}.tasks.json`))?.sha256;
  return record(a) === record(b) && JSON.stringify(a.merges) === JSON.stringify(b.merges);
}

/**
 * Throws unless the target's copy of the board is stale: its print equals the
 * one recorded at its import, or, for a copy with no record and
 * `unrecordedCopy`, its logs are a prefix of the source's.
 */
async function checkStale(
  target: MoveTarget,
  boardId: string,
  sourcePrint: (limits: BoardLimits) => Promise<BoardPrint>,
  unrecordedCopy: boolean,
  log: (line: string) => void,
): Promise<void> {
  const keep = `${target.describe}'s copy of ${boardId} is kept; nothing was changed`;
  if (!target.recordedPrint) throw new MoveRefused(`this transport cannot replace a copy. ${keep}`);
  const current = await target.print(boardId, {});
  const recorded = await target.recordedPrint(boardId);
  if (recorded) {
    const j = judgeMove(recorded, current);
    for (const l of j.lines) log(`target copy since its import: ${l}`);
    if (!j.ok)
      throw new MoveRefused(`the copy changed since it was imported, so it is in use. ${keep}`);
    log('target copy: unchanged since its import, so it can be replaced');
    return;
  }
  if (!unrecordedCopy) {
    throw new MoveRefused(
      `no print was recorded when this copy was imported (it predates the record). ${keep}. If a failed move left it and nobody has used it, add --unrecorded-copy`,
    );
  }
  // An unrecorded copy: what it was imported from is an earlier state of the
  // source, whose logs only grow. Any task, review item, goal or note made on
  // the copy is a log line the source does not have.
  const src = await sourcePrint(boardLimits(current));
  const same = (['events', 'notes'] as const).filter(
    (k) => src[k].lines === current[k].lines && src[k].sha256 === current[k].sha256,
  );
  log(
    `target copy (unrecorded): its event and note logs ${same.length === 2 ? 'are' : 'are NOT'} a prefix of the source's`,
  );
  if (same.length !== 2) {
    throw new MoveRefused(
      `the copy's logs hold lines the source does not, so it is in use. ${keep}`,
    );
  }
}

export async function moveBoard(opts: {
  boardId: string;
  source: MoveSource;
  target: MoveTarget;
  dryRun?: boolean;
  /** Copy and compare, then leave the source board live instead of archiving it. */
  trial?: boolean;
  /** Replace a copy the target holds, only when it is stale (`checkStale`). */
  replaceStale?: boolean;
  /** With `replaceStale`: accept a copy imported before prints were recorded. */
  unrecordedCopy?: boolean;
  /** The superseded folder's name; now, by default. */
  stamp?: string;
  log?: (line: string) => void;
}): Promise<MoveResult> {
  const { boardId, source, target } = opts;
  const log = opts.log ?? ((l: string) => console.log(`[move-board] ${l}`));
  // Checked before any use: the id reaches a shell on the machine.
  if (!BOARD_ID.test(boardId)) throw new MoveRefused(`not a board id: ${boardId}`);
  const get = loopbackGet(source.base);
  const before = await boardPrint(get, source.dataDir, boardId);
  log(`source: ${summary(before)}`);
  const replacing = await target.holds(boardId);
  if (replacing && !opts.replaceStale) {
    throw new MoveRefused(
      `${target.describe} already holds board ${boardId}; nothing was changed. If a failed move left that copy, --replace-stale replaces it when nobody has used it`,
    );
  }
  const work = mkdtempSync(join(tmpdir(), `cw-move-${boardId}-`));
  try {
    const bundleDir = join(work, 'bundle');
    const manifest = exportBoard(source.dataDir, boardId, bundleDir);
    const bytes = manifest.files.reduce((n, f) => n + f.bytes, 0);
    log(
      `export: ${manifest.files.length} file(s), ${bytes} bytes, ${manifest.docIds.length} doc id(s), shared entries in ${Object.keys(manifest.merges).join(', ') || 'none'}, ${manifest.bindings.length} bound file(s)`,
    );
    const again = await boardPrint(get, source.dataDir, boardId);
    const still = judgeMove(before, again);
    if (!still.ok) {
      for (const l of still.lines) log(`source changed during export: ${l}`);
      throw new MoveRefused(
        'the board changed while it was exported; quiet its agents and run again',
      );
    }
    if (replacing) {
      const sourcePrint = (l: BoardLimits) => boardPrint(get, source.dataDir, boardId, l);
      await checkStale(target, boardId, sourcePrint, opts.unrecordedCopy === true, log);
    }
    if (opts.dryRun) {
      log('dry run: nothing imported, nothing archived');
      return { ok: true, archived: false, manifest, lines: [] };
    }
    const stamp = opts.stamp ?? stampNow();
    const moved = await target.importBundle(bundleDir, boardId, replacing ? { stamp } : undefined);
    const superseded = typeof moved === 'string' ? moved : undefined;
    if (superseded)
      log(`replaced: the earlier copy is saved in ${superseded} on ${target.describe}`);
    // What a later --replace-stale compares against: the copy as it was imported.
    await target.recordImport?.(boardId);
    const after = await target.print(boardId, boardLimits(before));
    log(`target: ${summary(after)}`);
    const { ok, lines } = judgeMove(before, after);
    for (const l of lines) log(l);
    if (!ok) {
      log('FAIL: the source board is left as it was, not archived');
      return { ok, archived: false, manifest, lines, ...(superseded ? { superseded } : {}) };
    }
    // The import took minutes; an edit on the source in that time is not on the target.
    // The print covers what a reader sees; exporting again covers the rest of the
    // board record (task bodies, review items, goal rows) and its shared entries.
    const last = judgeMove(before, await boardPrint(get, source.dataDir, boardId));
    const latest = exportBoard(source.dataDir, boardId, join(work, 'latest'));
    const changed = last.lines.filter((l) => l.startsWith('FAIL'));
    if (!sameRecord(manifest, latest))
      changed.push('the board record or its shared entries differ from the export');
    if (changed.length) {
      for (const l of changed) log(`source changed during import: ${l}`);
      log('FAIL: the source board is left as it was, not archived');
      return {
        ok: false,
        archived: false,
        manifest,
        lines: changed,
        ...(superseded ? { superseded } : {}),
      };
    }
    if (opts.trial) {
      log(`PASS (trial): ${target.describe} holds a matching copy; the source board is still live`);
      return { ok, archived: false, manifest, lines, ...(superseded ? { superseded } : {}) };
    }
    await archiveSource(source, boardId, target.describe);
    log(`PASS: ${boardId} is on ${target.describe}; the source board is archived`);
    return { ok, archived: true, manifest, lines, ...(superseded ? { superseded } : {}) };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** What `board-sync.ts` reads: the board, where it now lives, and each bound file. */
export function syncConfig(
  manifest: BoardManifest,
  baseUrl: string,
  project: string,
  noAccess = false,
) {
  const boardTokenService = `cw-${project}-board-sync-token`;
  return {
    baseUrl,
    workspaceId: manifest.boardId,
    // Off until a person turns it on, per board.
    enabled: false,
    auth: noAccess
      ? { boardTokenService, access: false as const }
      : {
          boardTokenService,
          accessClientId: '<client id>.access',
          accessSecretService: `cw-${project}-access-secret`,
        },
    docs: manifest.bindings,
  };
}

/** The fly calls a move makes, which a test replaces. */
export interface MoveOps {
  flyOk(args: string[]): string;
  onMachine(app: string, command: string): string;
  privateStage(prefix: string): { dir: string; share(path: string): void; done(): void };
  machines(app: string): { id: string; state: string }[];
  /** Packs `bundleDir` into the file `tgz`. */
  pack(bundleDir: string, tgz: string): void;
  sleep(ms: number): Promise<void>;
}

async function realOps(): Promise<MoveOps> {
  const { machines } = await import('./deploy.ts');
  const { flyOk, privateStage, onMachine } = await import('./mac-ops.ts');
  return {
    flyOk: (args) => flyOk(args),
    onMachine,
    privateStage,
    machines,
    pack(bundleDir, tgz) {
      const tar = spawnSync(
        'tar',
        ['--no-mac-metadata', '--no-xattrs', '-czf', tgz, '-C', bundleDir, '.'],
        { stdio: 'inherit', env: { ...process.env, COPYFILE_DISABLE: '1' } },
      );
      if (tar.status !== 0) throw new Error('tar failed');
    },
    sleep: (ms) => Bun.sleep(ms),
  };
}

/** The project machine, over `fly ssh`. Every command is one of `moveCommands`. */
export function flyTarget(app: string, ops: MoveOps): MoveTarget {
  const { flyOk, onMachine, privateStage, machines } = ops;
  const lastJson = <T>(out: string): T => {
    const line = out
      .trim()
      .split('\n')
      .reverse()
      .find((l) => l.trim().startsWith('{'));
    if (!line) throw new Error(`no JSON in: ${out.slice(-300)}`);
    return JSON.parse(line) as T;
  };
  const machine = () => {
    const m = machines(app).find((x) => x.state !== 'destroyed');
    if (!m) throw new Error(`${app} has no machine; run machine:deploy first`);
    return m;
  };
  const started = async (id: string) => {
    for (let i = 0; i < 60; i++) {
      if (machines(app).find((x) => x.id === id)?.state === 'started') return;
      await ops.sleep(2000);
    }
    throw new Error(`machine ${id} did not start`);
  };
  const serving = async (command: string) => {
    for (let i = 0; i < 60; i++) {
      const code = onMachine(app, command).trim();
      if (/\d{3}$/.test(code) && !code.endsWith('000')) return;
      await ops.sleep(2000);
    }
    throw new Error('the board server never answered on loopback');
  };
  return {
    describe: app,
    async holds(boardId) {
      return lastJson<{ holds: boolean }>(onMachine(app, moveCommands(boardId).holds)).holds;
    },
    async importBundle(bundleDir, boardId, supersede) {
      const c = moveCommands(boardId);
      const run = supersede ? c.replaceBundle(supersede.stamp) : c.importBundle;
      let superseded: string | undefined;
      const m = machine();
      const stage = privateStage(`${app}-move-`);
      try {
        const tgz = join(stage.dir, 'bundle.tgz');
        ops.pack(bundleDir, tgz);
        stage.share(tgz);
        // Root-only, so the cw user never reads the board's share rows off the upload.
        onMachine(app, c.prepare);
        flyOk(['ssh', 'sftp', 'put', tgz, c.upload, '--app', app]);
        try {
          console.log(`[move-board] ${app}: holding services off`);
          onMachine(app, c.holdOff);
          flyOk(['machine', 'restart', m.id, '--app', app]);
          await started(m.id);
          const out = onMachine(app, run);
          console.log(out.trim().split('\n').at(-1));
          if (supersede) superseded = lastJson<{ superseded: string }>(out).superseded;
        } finally {
          // Imported, refused or cut short, the machine serves again, the server
          // can read every file the import wrote as root, and the upload is gone.
          onMachine(app, c.release);
          flyOk(['machine', 'restart', m.id, '--app', app]);
          await started(m.id);
          await serving(c.serving);
        }
      } finally {
        stage.done();
      }
      return superseded;
    },
    async recordImport(boardId) {
      lastJson<{ recorded: boolean }>(onMachine(app, moveCommands(boardId).recordPrint));
    },
    async recordedPrint(boardId) {
      return lastJson<{ recorded: BoardPrint | null }>(
        onMachine(app, moveCommands(boardId).recorded),
      ).recorded;
    },
    async print(boardId, limits) {
      const l = Buffer.from(JSON.stringify(limits)).toString('base64');
      return lastJson<BoardPrint>(onMachine(app, moveCommands(boardId).fingerprint(l)));
    },
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const at = (n: string) => {
    const i = args.indexOf(`--${n}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const boardId = at('board');
  const project = at('project');
  if (!boardId || !project || !/^[a-z][a-z0-9-]{1,30}$/.test(project)) {
    console.error('[move-board] --board <id> --project <name> are required');
    process.exit(2);
  }
  if (args.includes('--dry-run') && args.includes('--trial')) {
    console.error('[move-board] --dry-run and --trial are two different runs; pick one');
    process.exit(2);
  }
  const source: MoveSource = {
    dataDir:
      at('source-data-dir') ??
      join(homedir(), 'Library', 'Application Support', 'claude-workspaces', 'data'),
    base: at('source-url') ?? 'http://127.0.0.1:8787',
  };
  const { projectConfig } = await import('./deploy-plan.ts');
  const { app } = projectConfig({ project, imageLabel: '0'.repeat(40) });
  const target = flyTarget(app, await realOps());
  const r = await moveBoard({
    boardId,
    source,
    target,
    dryRun: args.includes('--dry-run'),
    trial: args.includes('--trial'),
    replaceStale: args.includes('--replace-stale'),
    unrecordedCopy: args.includes('--unrecorded-copy'),
  });
  const out = at('sync-config');
  if (out) {
    const cfg = syncConfig(
      r.manifest,
      at('target-url') ?? `https://${project}-workspaces.<zone>`,
      project,
      args.includes('--no-access'),
    );
    writeFileSync(out, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    console.log(`[move-board] sync config for ${r.manifest.bindings.length} bound file(s): ${out}`);
  }
  if (!r.ok) process.exit(1);
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    console.error(`[move-board] FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
