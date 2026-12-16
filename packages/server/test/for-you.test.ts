/**
 * "For you" rows for one reader: tags and replies, and when each leaves.
 * The asks half is the review queue's (`review-items-for-you.test.ts`).
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Addressee,
  type Comment,
  TEAM_ADDRESSEE,
  type Thread,
  type User,
} from '@claude-workspaces/core';
import { forYouRows } from '../src/for-you.ts';
import { ThreadSeenStore } from '../src/thread-seen.ts';

const ALICE: User = { id: 'user-alice', name: 'Alice', kind: 'known', color: '#111' };
const BOB: User = { id: 'user-bob', name: 'Bob', kind: 'known', color: '#222' };
const LEAD: User = { id: 'agent-lead', name: 'Workspaces', kind: 'known', color: '#333' };
const SALTMARSH: User = { id: 'user-saltmarsh', name: 'Saltmarsh', kind: 'known', color: '#666' };
const toAlice: Addressee = { id: ALICE.id, kind: 'person', name: 'Alice' };

const c = (id: string, author: User, ts: number, addressedTo?: Addressee[]): Comment => ({
  id,
  author,
  text: `comment ${id}`,
  ts,
  ...(addressedTo ? { addressedTo } : {}),
});
const thread = (id: string, comments: Comment[], status: 'open' | 'resolved' = 'open'): Thread =>
  ({
    id,
    status,
    anchor: { kind: 'subject' },
    createdBy: comments[0]?.author ?? ALICE,
    commentCount: comments.length,
    lastActivity: comments.at(-1)?.ts ?? 0,
    comments,
  }) as Thread;

const rowsFor = (viewer: string, threads: Thread[], seen: Record<string, number> = {}) =>
  forYouRows({
    viewer,
    docs: [{ docId: 'd1', where: 'Riverbend launch plan' }],
    openThreadsOf: () => threads.filter((t) => t.status === 'open'),
    seenAt: (_d, t) => seen[t] ?? 0,
  });

describe('For you — tags', () => {
  it('a tag reaches the person tagged and nobody else, and leaves when they reply', () => {
    const tagged = thread('t1', [c('c1', BOB, 10, [toAlice])]);
    expect(rowsFor(ALICE.id, [tagged])).toMatchObject([
      { kind: 'tag', threadId: 't1', commentId: 'c1', by: 'Bob', where: 'Riverbend launch plan' },
    ]);
    expect(rowsFor('user-saltmarsh', [tagged])).toEqual([]);
    const replied = thread('t1', [c('c1', BOB, 10, [toAlice]), c('c2', ALICE, 20)]);
    expect(rowsFor(ALICE.id, [replied])).toEqual([]);
  });

  it('a tag leaves when its reader opens the thread, and only for that reader', () => {
    const tagsBoth = thread('t1', [
      c('c1', SALTMARSH, 10, [toAlice, { id: BOB.id, kind: 'person', name: 'Bob' }]),
    ]);
    expect(rowsFor(ALICE.id, [tagsBoth], { t1: 20 })).toEqual([]);
    expect(rowsFor(BOB.id, [tagsBoth], { t1: 0 })).toMatchObject([{ kind: 'tag' }]);
  });

  it('a tag opened and then replied to by somebody else comes back, citing the reply', () => {
    const later = thread('t1', [c('c1', BOB, 10, [toAlice]), c('c2', SALTMARSH, 30)]);
    expect(rowsFor(ALICE.id, [later], { t1: 20 })).toMatchObject([
      {
        kind: 'tag',
        commentId: 'c2',
        by: 'Saltmarsh',
        at: 30,
        text: 'comment c2',
        followUp: true,
      },
    ]);
    expect(rowsFor(ALICE.id, [later])[0]).not.toHaveProperty('followUp');
    // Opening it again clears it again; her own reply ends it for good.
    expect(rowsFor(ALICE.id, [later], { t1: 35 })).toEqual([]);
  });

  it('an open at the same moment as the tag clears it', () => {
    expect(rowsFor(ALICE.id, [thread('t1', [c('c1', BOB, 10, [toAlice])])], { t1: 10 })).toEqual(
      [],
    );
  });

  it('a personal tag and an @all tag on one thread: one row, cleared by one open, back for a later @all', () => {
    const both = thread('t1', [c('c1', SALTMARSH, 10, [toAlice, TEAM_ADDRESSEE])]);
    expect(rowsFor(ALICE.id, [both])).toMatchObject([{ kind: 'tag', commentId: 'c1' }]);
    expect(rowsFor(ALICE.id, [both])[0]).not.toHaveProperty('team');
    expect(rowsFor(ALICE.id, [both], { t1: 15 })).toEqual([]);
    const later = thread('t1', [...both.comments, c('c2', BOB, 30, [TEAM_ADDRESSEE])]);
    expect(rowsFor(ALICE.id, [later], { t1: 15 })).toMatchObject([
      { kind: 'tag', commentId: 'c2', followUp: true },
    ]);
  });

  it('a tag on a resolved thread is gone', () => {
    expect(rowsFor(ALICE.id, [thread('t1', [c('c1', BOB, 10, [toAlice])], 'resolved')])).toEqual(
      [],
    );
  });

  it('a team tag reaches every member, and each copy leaves only for the one who opened it', () => {
    const team = thread('t1', [c('c1', BOB, 10, [TEAM_ADDRESSEE])]);
    expect(rowsFor(ALICE.id, [team])).toMatchObject([{ kind: 'tag', team: true }]);
    expect(rowsFor('user-saltmarsh', [team])).toMatchObject([{ kind: 'tag', team: true }]);
    expect(rowsFor(ALICE.id, [team], { t1: 15 })).toEqual([]);
    expect(rowsFor('user-saltmarsh', [team], { t1: 0 })).toHaveLength(1);
  });
});

describe('For you — replies', () => {
  it('a reply on a thread the reader wrote on shows until they open it or reply', () => {
    const t = thread('t1', [c('c1', ALICE, 10), c('c2', BOB, 20)]);
    expect(rowsFor(ALICE.id, [t])).toMatchObject([{ kind: 'reply', commentId: 'c2', by: 'Bob' }]);
    expect(rowsFor(ALICE.id, [t], { t1: 25 })).toEqual([]);
    expect(rowsFor(ALICE.id, [thread('t1', [...t.comments, c('c3', ALICE, 30)])])).toEqual([]);
  });

  it('a thread the reader never joined sends no reply row', () => {
    expect(rowsFor(ALICE.id, [thread('t1', [c('c1', BOB, 10), c('c2', LEAD, 20)])])).toEqual([]);
  });

  it('lists tags before replies, newest first within each, and skips threads already asked', () => {
    const rows = rowsFor(ALICE.id, [
      thread('r-old', [c('a', ALICE, 1), c('b', BOB, 5)]),
      thread('tag-old', [c('c', BOB, 2, [toAlice])]),
      thread('r-new', [c('d', ALICE, 3), c('e', BOB, 9)]),
      thread('tag-new', [c('f', BOB, 8, [toAlice])]),
    ]);
    expect(rows.map((r) => r.threadId)).toEqual(['tag-new', 'tag-old', 'r-new', 'r-old']);
    const asked = forYouRows({
      viewer: ALICE.id,
      docs: [{ docId: 'd1', where: 'x' }],
      openThreadsOf: () => [thread('tag-new', [c('f', BOB, 8, [toAlice])])],
      seenAt: () => 0,
      asked: new Set(['d1 tag-new']),
    });
    expect(asked).toEqual([]);
  });
});

describe("For you — only a person's comment makes a row", () => {
  // Agents open every reply to the owner with a tag, so an agent's comment
  // making a row filled the list with every agent comment. An agent that
  // needs a person files a review item, which is an ask row already.
  const HELPER: User = {
    id: 'agent-riverbend-helper',
    name: 'Riverbend Helper',
    kind: 'known',
    color: '#555',
  };
  // A person under an id that is neither `user-` nor `agent-`.
  const OWNER: User = { id: 'known-saltmarsh', name: 'Saltmarsh', kind: 'known', color: '#444' };

  it("an agent's tag of the reader adds no row", () => {
    expect(rowsFor(ALICE.id, [thread('t1', [c('c1', LEAD, 10, [toAlice])])])).toEqual([]);
    // Nor does it put the reader in the thread, so a person writing after it
    // is not a reply to her.
    const after = thread('t1', [c('c1', LEAD, 10, [toAlice]), c('c2', BOB, 20)]);
    expect(rowsFor(ALICE.id, [after])).toEqual([]);
  });

  it("an agent's @all tag adds no row", () => {
    const t = thread('t1', [c('c1', HELPER, 10, [TEAM_ADDRESSEE])]);
    expect(rowsFor(ALICE.id, [t])).toEqual([]);
  });

  it("an agent's reply on a thread the reader wrote on adds no row", () => {
    expect(rowsFor(ALICE.id, [thread('t1', [c('c1', ALICE, 10), c('c2', LEAD, 20)])])).toEqual([]);
  });

  it("an agent writing after a person's tag the reader opened does not bring it back", () => {
    const t = thread('t1', [c('c1', BOB, 10, [toAlice]), c('c2', LEAD, 30)]);
    expect(rowsFor(ALICE.id, [t], { t1: 20 })).toEqual([]);
    // Unopened, the person's tag is the row, and it cites the tag, not the agent.
    expect(rowsFor(ALICE.id, [t])).toMatchObject([{ kind: 'tag', commentId: 'c1', by: 'Bob' }]);
  });

  it("a person's tag, @all tag and reply still make rows, whatever their id looks like", () => {
    expect(rowsFor(ALICE.id, [thread('t1', [c('c1', OWNER, 10, [toAlice])])])).toMatchObject([
      { kind: 'tag', by: 'Saltmarsh' },
    ]);
    expect(rowsFor(ALICE.id, [thread('t1', [c('c1', OWNER, 10, [TEAM_ADDRESSEE])])])).toMatchObject(
      [{ kind: 'tag', team: true }],
    );
    expect(
      rowsFor(ALICE.id, [
        thread('t1', [c('c1', ALICE, 10), c('c2', LEAD, 15), c('c3', OWNER, 20)]),
      ]),
    ).toMatchObject([{ kind: 'reply', commentId: 'c3', by: 'Saltmarsh' }]);
  });
});

describe('ThreadSeenStore', () => {
  it('remembers per person across a restart, never moves backwards, and caps each record', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cw-seen-'));
    try {
      const store = new ThreadSeenStore(dir);
      expect(store.markSeen(ALICE.id, 'd1', 't1', 100)).toBe(true);
      expect(store.markSeen(ALICE.id, 'd1', 't1', 50)).toBe(false);
      // A cap of 5 for the restart: one past MAX_PER_PERSON is 2001 whole-file
      // writes, which took a CI runner up to 6s against a 5s test timeout.
      const cap = 5;
      const again = new ThreadSeenStore(dir, cap);
      expect(again.seenAt(ALICE.id, 'd1', 't1')).toBe(100);
      expect(again.seenAt(BOB.id, 'd1', 't1')).toBe(0);
      for (let i = 0; i <= cap; i++) again.markSeen(BOB.id, 'd2', `t${i}`, 1000 + i);
      expect(again.seenAt(BOB.id, 'd2', 't0')).toBe(0);
      expect(again.seenAt(BOB.id, 'd2', 't1')).toBe(1001);
      expect(again.seenAt(BOB.id, 'd2', `t${cap}`)).toBe(1000 + cap);
      // Alice's one mark is her own record, untouched by Bob's cap.
      expect(again.seenAt(ALICE.id, 'd1', 't1')).toBe(100);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
