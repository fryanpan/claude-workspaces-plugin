/**
 * Moving a project machine's stale copy of a board aside before a new import
 * (`infra/project-machine/board-replace.ts`): every file and shared-file entry
 * the copy had is saved under `superseded-<stamp>`, other boards' entries stay
 * where they are, and a refused import puts the copy back byte for byte.
 * Data dirs only; no server.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MoveRefused, exportBoard } from '../../../infra/project-machine/board-bundle.ts';
import {
  readImportRecord,
  replaceBoard,
  stampNow,
  supersedeBoard,
  writeImportRecord,
} from '../../../infra/project-machine/board-replace.ts';

const scratch = mkdtempSync(join(tmpdir(), 'cw-board-replace-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const BOARD = 'w-Harbor9';
const OTHER = 'w-River09';
const STAMP = '20261201T090000Z';

const record = (id: string, name: string, docIds: string[]) =>
  `${JSON.stringify({ workspace: { id, name, docIds, goals: [] }, tasks: [] })}\n`;

/** A machine data dir holding a copy of BOARD beside OTHER, which shares its files. */
function machine(name: string, otherDocs: string[] = []): { data: string; root: string } {
  const data = join(scratch, name, 'cw');
  const root = join(scratch, name, 'board-imports');
  mkdirSync(join(data, 'workspaces'), { recursive: true });
  mkdirSync(root, { recursive: true });
  writeFileSync(join(data, 'workspaces', `${BOARD}.tasks.json`), record(BOARD, 'Harborlight', []));
  writeFileSync(join(data, 'workspaces', `${BOARD}.events.jsonl`), '{"event":"task.created"}\n');
  writeFileSync(join(data, 'workspaces', `${BOARD}.attachments.json`), '{}\n');
  writeFileSync(join(data, `ws:${BOARD}.ydoc`), 'harborlight ydoc');
  writeFileSync(
    join(data, 'workspaces', `${OTHER}.tasks.json`),
    record(OTHER, 'Riverbend', otherDocs),
  );
  writeFileSync(
    join(data, 'share-links.json'),
    JSON.stringify({
      links: [
        { linkId: 'l-1', workspaceId: BOARD },
        { linkId: 'l-2', workspaceId: OTHER },
      ],
      members: [],
      audiences: [],
    }),
  );
  writeFileSync(
    join(data, 'review-answers.jsonl'),
    `${JSON.stringify({ workspaceId: BOARD, a: 1 })}\n${JSON.stringify({ workspaceId: OTHER, a: 2 })}\n`,
  );
  writeFileSync(join(data, 'board-summaries.json'), JSON.stringify({ [BOARD]: 'h', [OTHER]: 'r' }));
  return { data, root };
}

const read = (p: string) => readFileSync(p, 'utf8');

describe('supersedeBoard', () => {
  it("moves every file and entry of the copy aside, and leaves another board's alone", () => {
    const { data, root } = machine('supersede');
    writeImportRecord(root, BOARD, { name: 'Harborlight' } as never);
    const shareBefore = read(join(data, 'share-links.json'));
    const s = supersedeBoard(data, root, BOARD, STAMP);
    expect(s.dir).toBe(join(root, BOARD, `superseded-${STAMP}`));
    for (const p of [
      `workspaces/${BOARD}.tasks.json`,
      `workspaces/${BOARD}.events.jsonl`,
      `workspaces/${BOARD}.attachments.json`,
      `ws:${BOARD}.ydoc`,
    ]) {
      expect(existsSync(join(data, p))).toBe(false);
      expect(existsSync(join(s.dir, 'files', p))).toBe(true);
    }
    expect(read(join(s.dir, 'files', `ws:${BOARD}.ydoc`))).toBe('harborlight ydoc');
    // Shared files keep only the other board; what came out is saved twice.
    const links = JSON.parse(read(join(data, 'share-links.json'))) as {
      links: { linkId: string }[];
    };
    expect(links.links.map((l) => l.linkId)).toEqual(['l-2']);
    expect(read(join(data, 'review-answers.jsonl'))).not.toContain(BOARD);
    expect(read(join(data, 'review-answers.jsonl'))).toContain(OTHER);
    expect(JSON.parse(read(join(data, 'board-summaries.json')))).toEqual({ [OTHER]: 'r' });
    expect(read(join(s.dir, 'shared', 'share-links.json'))).toBe(shareBefore);
    const merges = JSON.parse(read(join(s.dir, 'merges.json'))) as Record<string, unknown>;
    expect(Object.keys(merges).sort()).toEqual([
      'board-summaries.json',
      'review-answers.jsonl',
      'share-links.json',
    ]);
    // The record goes with the copy it describes; the other board is untouched.
    expect(readImportRecord(root, BOARD)).toBeNull();
    expect(existsSync(join(s.dir, 'imported-print.json'))).toBe(true);
    expect(existsSync(join(data, 'workspaces', `${OTHER}.tasks.json`))).toBe(true);
  });

  it('refuses a stamp already used, having moved nothing', () => {
    const { data, root } = machine('twice');
    mkdirSync(join(root, BOARD, `superseded-${STAMP}`), { recursive: true });
    expect(() => supersedeBoard(data, root, BOARD, STAMP)).toThrow(/already exists/);
    expect(existsSync(join(data, 'workspaces', `${BOARD}.tasks.json`))).toBe(true);
  });

  it('refuses a stamp that is not a UTC second', () => {
    const { data, root } = machine('stamp');
    expect(() => supersedeBoard(data, root, BOARD, '../x')).toThrow(MoveRefused);
    expect(stampNow(new Date('2026-12-01T09:15:00.123Z'))).toBe('20261201T091500Z');
  });
});

describe('replaceBoard', () => {
  /** A bundle of BOARD naming one doc, from a fresh source. */
  function bundle(name: string): string {
    const src = join(scratch, name, 'source');
    mkdirSync(join(src, 'workspaces'), { recursive: true });
    writeFileSync(
      join(src, 'workspaces', `${BOARD}.tasks.json`),
      record(BOARD, 'Harborlight', ['harborlight-plan']),
    );
    const out = join(scratch, name, 'bundle');
    exportBoard(src, BOARD, out);
    return out;
  }

  it('imports the new copy in place of the old one', () => {
    const { data, root } = machine('replace');
    const r = replaceBoard(bundle('replace'), data, root, BOARD, STAMP);
    expect(r.manifest.docIds).toContain('harborlight-plan');
    expect(read(join(data, 'workspaces', `${BOARD}.tasks.json`))).toContain('harborlight-plan');
    expect(existsSync(join(r.superseded.dir, 'files', `ws:${BOARD}.ydoc`))).toBe(true);
  });

  it('puts the old copy back, byte for byte, when the import refuses', () => {
    // Another board on the machine lists the bundle's doc, so the import refuses.
    const { data, root } = machine('refused', ['harborlight-plan']);
    const paths = [
      `workspaces/${BOARD}.tasks.json`,
      `ws:${BOARD}.ydoc`,
      'share-links.json',
      'review-answers.jsonl',
      'board-summaries.json',
    ];
    const before = paths.map((p) => read(join(data, p)));
    expect(() => replaceBoard(bundle('refused'), data, root, BOARD, STAMP)).toThrow(
      /another board on the target lists harborlight-plan; the earlier copy of w-Harbor9 is back in place/,
    );
    expect(paths.map((p) => read(join(data, p)))).toEqual(before);
  });

  it('refuses when there is no copy to replace', () => {
    const { data, root } = machine('none');
    rmSync(join(data, 'workspaces', `${BOARD}.tasks.json`));
    rmSync(join(data, `ws:${BOARD}.ydoc`));
    expect(() => replaceBoard(bundle('none'), data, root, BOARD, STAMP)).toThrow(/no copy/);
  });
});
