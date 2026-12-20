/**
 * An evicted doc is garbage: once `DocStore.evictDoc` has dropped it, nothing
 * else on the server may keep its `Y.Doc`. Anything that does grows the heap
 * by one whole document per load, for as long as the process runs.
 *
 * Every assertion is over many docs. The collector scans the native stack
 * conservatively, so a stale word there can keep any one doc alive, and a
 * test that named one doc would fail at random.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Y from 'yjs';
import { type ServerHandle, createServer } from '../src/server.ts';
import {
  type DocAddress,
  type Rig,
  createRig,
  heldAfterGc,
  heldAtRest,
} from './doc-release-rig.ts';

const DOCS = 30;
/** Docs a stale stack word may keep. */
const ALLOWED = 3;
const ROUNDS = 6;

const KINDS = [
  'a task body whose comments are read',
  'a goal body whose comments are read',
  'a board a task event reaches after it was evicted',
  'a board a page opened and left',
  'a markdown doc bound to a file',
  'a doc an agent edited and commented on',
  'a doc a page opened, edited and left',
];

describe('a doc evicted from memory', () => {
  let dataDir: string;
  let h: ServerHandle;
  let rig: Rig;

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'evicted-docs-'));
    h = createServer({ port: 0, dataDir, emailCodeSignIn: true, collabCoreDefault: true });
    rig = await createRig(h, dataDir);
  });

  afterAll(async () => {
    await h.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('is told apart from one that something holds', () => {
    const held: Y.Doc[] = [];
    const refs = Array.from({ length: DOCS }, () => {
      const doc = new Y.Doc();
      held.push(doc);
      return new WeakRef(doc);
    });
    expect(heldAfterGc(refs)).toBe(DOCS);
    expect(held.length).toBe(DOCS);
  });

  it('is covered here for every kind the rig makes', () => {
    expect(rig.kinds.map((k) => k.name)).toEqual(KINDS);
  });

  for (const name of KINDS) {
    it(`is freed: ${name}`, async () => {
      const kind = rig.kinds.find((k) => k.name === name);
      if (!kind) throw new Error(`no kind ${name}`);
      const docs: DocAddress[] = [];
      for (let n = 0; n < DOCS; n++) docs.push(await kind.make(n));
      const refs = await rig.cycle(kind, docs, 0);
      expect(refs.length).toBe(DOCS);
      expect(await heldAtRest(refs, ALLOWED)).toBeLessThanOrEqual(ALLOWED);

      // And again, so a holder that keeps one doc per load shows as more
      // docs the more often they are loaded.
      for (let round = 1; round < ROUNDS; round++) {
        refs.push(...(await rig.cycle(kind, docs.slice(0, 10), round)));
      }
      expect(await heldAtRest(refs, ALLOWED)).toBeLessThanOrEqual(ALLOWED);
    }, 60_000);
  }
});
