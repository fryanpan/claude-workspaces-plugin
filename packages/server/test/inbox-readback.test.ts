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
import { READBACK_PAST_MS, inboxReadback } from '../src/inbox/readback.ts';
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
let projects: Array<{ workspaceId: string; name: string; rank: number }>;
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
const read = () =>
  inboxReadback({
    store,
    taskStore,
    projects,
    isPrivate: (ws) => privateBoards.has(ws),
    now: clock,
  });
const board = (name: string): string => {
  const { id } = taskStore.createWorkspace(name);
  projects.push({ workspaceId: id, name, rank: projects.length + 1 });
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
    expect(recent.map((r) => [r.purpose, r.what, r.by, r.at - NOW])).toEqual([
      ['Handled one', 'dismissed', 'agent', 5000],
      ['Answered one', 'answered', 'owner', 4000],
      ['Spam one', 'dismissed', 'owner', 3000],
      ['Removed one', 'removed', 'owner', 2000],
      ['Snoozed one', 'snoozed', 'owner', 1000],
    ]);
    expect(recent[0]?.reason).toBe('handled-elsewhere');
    expect(recent[4]?.snoozedUntil).toBe(until);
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
    const goals = [goal(a, 'First'), goal(a, 'Second'), goal(a, 'Landed'), goal(a, 'Dropped')];
    for (const to of ['todo', 'done'] as const)
      expect(taskStore.transition(goals[2] ?? '', to, { actor: PERSON }).ok).toBe(true);
    expect(taskStore.archiveGoal(goals[3] ?? '', { actor: PERSON }).ok).toBe(true);
    expect(read().boards).toEqual([
      {
        workspaceId: a,
        name: 'Harborlight',
        goals: [
          { goalId: goals[0] ?? '', title: 'First' },
          { goalId: goals[1] ?? '', title: 'Second' },
        ],
      },
      { workspaceId: b, name: 'Riverbend', goals: [] },
    ]);
  });

  it('leave out a private board, and a row matched to it reads as matched to none', () => {
    const open = board('Harborlight');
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
