/**
 * The inbox reader's read-back (`inbox/readback.ts`), over the real inbox
 * store and the real task store: the order is the one the front page draws,
 * the fields are an allowed list, and a private board is nowhere in it. Who
 * may ask is `inbox-readback-routes.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inboxSectionFor } from '../src/inbox/landing.ts';
import {
  READBACK_MAX_BYTES,
  READBACK_NOTES_BYTES,
  READBACK_PAST_MS,
  inboxReadback,
} from '../src/inbox/readback.ts';
import { InboxStore } from '../src/inbox/store.ts';
import { validateRow } from '../src/inbox/validate.ts';
import { TaskStore } from '../src/tasks.ts';
import { CONFIG, NOW, row } from './inbox-fixtures.ts';

const DAY = 86_400_000;
const PERSON = { id: 'person-bob', name: 'Bob', kind: 'person' };

let dir: string;
let clock: number;
let store: InboxStore;
let taskStore: TaskStore;
let projects: Array<{ workspaceId: string; rank: number; remote?: true }>;
let privateBoards: Set<string>;

const input = (over: Record<string, unknown> = {}) => {
  const v = validateRow(row(over), { config: CONFIG, now: clock, goalIsLive: () => true });
  if (!v.ok) throw new Error(v.reason);
  return v.row;
};
/** Post one row and answer its id. */
const post = (over: Record<string, unknown> = {}): string => {
  const r = input(over);
  store.post([r], 'p1');
  return store.list().find((x) => x.dedupeKey === r.dedupeKey)?.id ?? '';
};
const read = (offset?: number) =>
  inboxReadback({
    store,
    taskStore,
    projects,
    isPrivate: (ws) => privateBoards.has(ws),
    now: clock,
    offset,
  });
const board = (name: string): string => {
  const { id } = taskStore.createWorkspace(name);
  projects.push({ workspaceId: id, rank: projects.length + 1 });
  return id;
};
const goal = (workspaceId: string, title: string): string => {
  const made = taskStore.addGoal(workspaceId, { title }, { actor: PERSON });
  if (!made.ok) throw new Error(made.error);
  return made.goal.id;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'inbox-readback-'));
  clock = NOW;
  store = new InboxStore(dir, () => clock);
  taskStore = new TaskStore({ dataDir: dir });
  projects = [];
  privateBoards = new Set();
});
afterEach(() => {
  taskStore.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('open rows', () => {
  it('come in exactly the order the front page draws them, placed as it places them', () => {
    const first = board('Harborlight');
    const second = board('Riverbend');
    const g = goal(second, 'Open the Riverbend hall');
    const h = goal(first, 'Publish the Harborlight survey');
    for (const over of [
      { askKind: 'fyi', replyBy: 'today' },
      { replyBy: 'when-free', receivedAt: NOW - 9 * DAY },
      { replyBy: 'when-free' },
      { replyBy: 'this-week' },
      { replyBy: 'this-week', goal: { workspaceId: second, goalId: g } },
      { replyBy: 'this-week', goal: { workspaceId: first, goalId: h } },
      { replyBy: 'this-week', stated: '2026-10-02' },
      { replyBy: 'tomorrow', senderKnown: false },
      { replyBy: 'tomorrow' },
    ])
      post(over);

    for (const days of [0, 4, 6]) {
      clock = NOW + days * DAY;
      const html = inboxSectionFor({
        store,
        taskStore,
        rankOf: new Map(projects.map((p) => [p.workspaceId, p.rank])),
        config: CONFIG,
        now: clock,
      });
      const keyOf = new Map(store.list().map((r) => [r.id, r.dedupeKey]));
      const drawn = [...html.matchAll(/data-row="([^"]+)"/g)].map((m) => keyOf.get(m[1] ?? ''));
      const { open } = read();
      expect(drawn).toHaveLength(9);
      expect(open.map((r) => r.dedupeKey) as Array<string | undefined>).toEqual(drawn);
      const places = open.map((r) => r.place);
      expect(places.slice(0, 5)).toEqual(['top', 'top', 'top', 'top', 'top']);
      const later = Number(/Show (\d+) later/.exec(html)?.[1]);
      expect(places.filter((p) => p === 'later')).toHaveLength(later);
      expect(places.filter((p) => p === 'more')).toHaveLength(9 - 5 - later);
    }
  });

  it('carry the allowed fields and nothing else: no text, sender key or link', () => {
    post({ replyBy: 'tomorrow', stated: '2026-10-09', purpose: 'Asks about the Saltmarsh walk' });
    const out = read();
    expect(Object.keys(out.open[0] ?? {}).sort()).toEqual([
      'askKind',
      'dedupeKey',
      'dueAt',
      'goal',
      'messageCount',
      'place',
      'placedByReader',
      'purpose',
      'receivedAt',
      'replyBy',
      'senderLabel',
      'stated',
    ]);
    expect(out.open[0]).toMatchObject({
      purpose: 'Asks about the Saltmarsh walk',
      dueAt: Date.UTC(2026, 9, 4, 1),
    });
    const text = JSON.stringify(out);
    expect(text).not.toContain('a1b2c3d4e5f60718');
    expect(text).not.toContain('mail.google.com');
    expect(text).not.toContain('Need to know by Friday');
  });
});

describe('recent rows', () => {
  const only = () => {
    const { recent } = read();
    expect(recent).toHaveLength(1);
    return recent[0];
  };

  it('say what happened, when, and whether Bryan or an agent did it', () => {
    const snoozed = post({ purpose: 'Snoozed one' });
    const removed = post({ purpose: 'Removed one' });
    const spam = post({ purpose: 'Spam one' });
    const answered = post({ purpose: 'Answered one' });
    const handled = input({ purpose: 'Handled one' });
    store.post([handled], 'p1');
    const until = NOW + 5 * DAY;
    const acts = [
      () => store.act(snoozed, { kind: 'snooze', until }),
      () => store.act(removed, { kind: 'remove' }),
      () => store.act(spam, { kind: 'dismiss', reason: 'spam' }),
      () => store.act(answered, { kind: 'answer' }),
      () => store.dismissByAgent([handled.dedupeKey], 'agent-reader'),
    ];
    for (const act of acts) {
      clock += 1000;
      act();
    }
    const { open, recent } = read();
    expect(open).toEqual([]);
    const keyOf = (id: string) => store.get(id)?.dedupeKey ?? '';
    const common = { senderLabel: 'Alice (Riverbend)', openAgain: false };
    // Whole records: no purpose, and nothing else of the row, comes back.
    expect(recent).toEqual([
      {
        ...common,
        dedupeKey: handled.dedupeKey,
        what: 'dismissed',
        by: 'agent',
        at: NOW + 5000,
        reason: 'handled-elsewhere',
      },
      { ...common, dedupeKey: keyOf(answered), what: 'answered', by: 'owner', at: NOW + 4000 },
      {
        ...common,
        dedupeKey: keyOf(spam),
        what: 'dismissed',
        by: 'owner',
        at: NOW + 3000,
        reason: 'spam',
      },
      { ...common, dedupeKey: keyOf(removed), what: 'removed', by: 'owner', at: NOW + 2000 },
      { ...common, dedupeKey: keyOf(snoozed), what: 'snoozed', by: 'owner', at: NOW + 1000 },
    ]);
  });

  it('drop out after fourteen days', () => {
    store.act(post(), { kind: 'remove' });
    clock = NOW + READBACK_PAST_MS;
    expect(read().recent).toHaveLength(1);
    clock += 1;
    expect(read().recent).toHaveLength(0);
  });

  it('keep a snooze that has ended, marked open again', () => {
    store.act(post(), { kind: 'snooze', until: NOW + DAY });
    clock = NOW + 2 * DAY;
    expect(only()).toMatchObject({ what: 'snoozed', at: NOW, openAgain: true });
    expect(read().open).toHaveLength(1);
  });

  it('a row back from its snooze leads the open rows, due when it came back', () => {
    const ended = NOW + DAY;
    store.act(post({ askKind: 'fyi', purpose: 'Back again' }), { kind: 'snooze', until: ended });
    post({ replyBy: 'this-week' });
    clock = ended;
    const { open } = read();
    expect(open[0]).toMatchObject({ purpose: 'Back again', place: 'top', dueAt: ended });
    const html = inboxSectionFor({
      store,
      taskStore,
      rankOf: new Map(),
      config: CONFIG,
      now: clock,
    });
    expect(html).not.toContain('data-fold="later"');
    expect(html.indexOf('Back again')).toBeLessThan(html.indexOf('Wants a yes'));
  });

  it('leave out what Bryan took back himself', () => {
    const id = post();
    store.act(id, { kind: 'remove' });
    store.act(id, { kind: 'undo' });
    expect(read().recent).toEqual([]);
  });

  it('name Bryan for a reply he sent in the message’s own app', () => {
    const r = input();
    store.post([r], 'p1');
    store.post([{ ...r, lastFromOwner: true }], 'p2');
    expect(only()).toMatchObject({ what: 'answered', by: 'owner', openAgain: false });
  });
});

describe('boards', () => {
  it('come in Home’s order with their live goals in order', () => {
    const a = board('Harborlight');
    const b = board('Riverbend');
    const only = goal(b, 'Riverbend goal');
    const goals = [goal(a, 'First'), goal(a, 'Second'), goal(a, 'Landed'), goal(a, 'Dropped')];
    for (const to of ['todo', 'done'] as const)
      expect(taskStore.transition(goals[2] ?? '', to, { actor: PERSON }).ok).toBe(true);
    expect(taskStore.archiveGoal(goals[3] ?? '', { actor: PERSON }).ok).toBe(true);
    expect(read().boards).toEqual([
      {
        workspaceId: a,
        goals: [
          { goalId: goals[0] ?? '', title: 'First' },
          { goalId: goals[1] ?? '', title: 'Second' },
        ],
      },
      { workspaceId: b, goals: [{ goalId: only, title: 'Riverbend goal' }] },
    ]);
  });

  it('leave out a private board, and a row matched to it reads as matched to none', () => {
    const open = board('Harborlight');
    goal(open, 'A public goal');
    const shut = board('Saltmarsh records');
    const g = goal(shut, 'A private goal');
    post({ goal: { workspaceId: shut, goalId: g } });
    // CONTROL: before the board is private, all three are there.
    expect(read().open[0]?.goal).toEqual({ workspaceId: shut, goalId: g });
    expect(read().boards.map((x) => x.workspaceId)).toEqual([open, shut]);
    privateBoards.add(shut);
    const out = read();
    expect(out.boards.map((x) => x.workspaceId)).toEqual([open]);
    expect(out.open[0]?.goal).toBeNull();
    const text = JSON.stringify(out);
    for (const word of [shut, g, 'Saltmarsh records', 'A private goal'])
      expect(text).not.toContain(word);
  });
});

describe('the size of the answer', () => {
  /** The bytes of the answer as the tool sends it. */
  const size = (out: unknown) => Buffer.byteLength(JSON.stringify(out));
  const key = (i: number) => `gmail:${String(i).padStart(96, '0')}`;

  it('holds 20 open rows a page, and the pages together are Home’s whole order', () => {
    for (let i = 0; i < 45; i += 1) post({ receivedAt: NOW - i * 60_000 });
    const pages = [read(), read(20), read(40)];
    expect(pages.map((p) => p.open.length)).toEqual([20, 20, 5]);
    expect(pages.map((p) => p.openLeftOut)).toEqual([25, 5, 0]);
    expect(pages.map((p) => p.nextOffset)).toEqual([20, 40, undefined]);
    const keys = pages.flatMap((p) => p.open.map((r) => r.dedupeKey));
    expect(new Set(keys).size).toBe(45);
    const html = inboxSectionFor({ store, taskStore, rankOf: new Map(), config: CONFIG, now: NOW });
    const keyOf = new Map(store.list().map((r) => [r.id, r.dedupeKey]));
    const drawn = [...html.matchAll(/data-row="([^"]+)"/g)].map((m) => keyOf.get(m[1] ?? ''));
    expect(keys as Array<string | undefined>).toEqual(drawn);
    expect(read(45)).toMatchObject({ open: [], openLeftOut: 0 });
    expect(read(900)).toMatchObject({ open: [], openLeftOut: 0 });
  });

  it('holds the newest 40 recent rows and counts the rest', () => {
    for (let i = 0; i < 43; i += 1) {
      clock = NOW + i;
      store.act(post({ senderLabel: 'Bob' }), { kind: 'remove' });
    }
    const out = read();
    expect(out.recent.map((r) => r.at)).toEqual(Array.from({ length: 40 }, (_, i) => NOW + 42 - i));
    expect(out.recentLeftOut).toBe(3);
  });

  it('leaves out a board another server holds, though its old copy here has goals', () => {
    const here = board('Harborlight');
    goal(here, 'Open the ferry');
    const moved = board('Riverbend');
    goal(moved, 'Stale copy');
    const place = projects.find((p) => p.workspaceId === moved);
    if (!place) throw new Error('no place for the moved board');
    // The control: listed until it is marked as held elsewhere.
    expect(read().boards.map((b) => b.workspaceId)).toEqual([here, moved]);
    place.remote = true;
    expect(read().boards.map((b) => b.workspaceId)).toEqual([here]);
  });

  it('holds 8 goals a board and the first 12 boards, and counts the rest', () => {
    const ids = Array.from({ length: 14 }, (_, i) => board(`Riverbend ${i}`));
    for (let i = 0; i < 10; i += 1) goal(ids[0] ?? '', `Goal ${i}`);
    goal(ids[1] ?? '', 'S'.repeat(300));
    for (const id of ids.slice(2)) goal(id, 'One goal');
    const out = read();
    expect(out.boards.map((b) => b.workspaceId)).toEqual(ids.slice(0, 12));
    expect(out.boardsLeftOut).toBe(2);
    expect(out.boards[0]?.goals.map((g) => g.title)).toEqual(
      Array.from({ length: 8 }, (_, i) => `Goal ${i}`),
    );
    expect(out.boards[0]?.goalsLeftOut).toBe(2);
    expect(out.boards[1]?.goals[0]?.title).toBe(`${'S'.repeat(79)}…`);
    expect(out.boards[1]).not.toHaveProperty('goalsLeftOut');
  });

  it('gives no board place to a board with no live goal, and does not count it', () => {
    const ids = Array.from({ length: 16 }, (_, i) => board(`Riverbend ${i}`));
    const without = new Set([ids[0], ids[3], ids[15]]);
    const withGoals = ids.filter((id) => !without.has(id));
    for (const id of withGoals) goal(id, 'One goal');
    const landed = goal(ids[3] ?? '', 'Landed');
    for (const to of ['todo', 'done'] as const)
      expect(taskStore.transition(landed, to, { actor: PERSON }).ok).toBe(true);
    const out = read();
    expect(out.boards.map((b) => b.workspaceId)).toEqual(withGoals.slice(0, 12));
    expect(out.boardsLeftOut).toBe(1);
  });

  // One byte a character, and four: the widest letters a field may hold.
  for (const [name, ch] of [
    ['plain', 'a'],
    ['four-byte', '𠀀'],
  ] as const) {
    it(`stays under the limit at its fullest, in ${name} characters`, () => {
      const boards = Array.from({ length: 30 }, (_, i) => board(`Riverbend ${i}`));
      const goals = boards.flatMap((ws) =>
        Array.from({ length: 10 }, () => ({ workspaceId: ws, goalId: goal(ws, ch.repeat(200)) })),
      );
      const longest = (i: number) =>
        input({
          dedupeKey: key(i),
          senderLabel: ch.repeat(48),
          purpose: ch.repeat(140),
          askKind: 'decision',
          replyBy: 'this-week',
          stated: '2026-10-09',
          goal: goals[i % goals.length],
          messageCount: 500,
        });
      const gone = Array.from({ length: 100 }, (_, i) => longest(i));
      for (let i = 0; i < 100; i += 40) store.post(gone.slice(i, i + 40), 'p1');
      store.dismissByAgent(
        gone.map((r) => r.dedupeKey),
        'agent-reader',
      );
      for (let i = 100; i < 300; i += 40)
        store.post(
          Array.from({ length: 40 }, (_, k) => longest(i + k)),
          'p2',
        );

      let offset: number | undefined = 0;
      const seen: string[] = [];
      while (offset !== undefined) {
        const out = read(offset);
        expect(size(out)).toBeLessThan(READBACK_MAX_BYTES - READBACK_NOTES_BYTES);
        expect(out.open.length).toBeGreaterThan(0);
        expect(out.recent.length).toBeGreaterThan(0);
        expect(out.boards.length).toBeGreaterThan(0);
        seen.push(...out.open.map((r) => r.dedupeKey));
        expect(seen.length + out.openLeftOut).toBe(200);
        expect(out.recent.length + out.recentLeftOut).toBe(100);
        expect(out.boards.length + out.boardsLeftOut).toBe(30);
        offset = out.nextOffset;
      }
      // Nothing is skipped or read twice, however few rows a page could hold.
      expect(new Set(seen).size).toBe(200);
    });
  }
});
