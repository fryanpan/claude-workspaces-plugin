/**
 * Visitor redaction for board events on the workspace SSE feed.
 *
 * The §3.3 visitor contract says a workspace-scope visitor sees transitions
 * with actor DISPLAY NAMES only — no actor ids. The ws:<id> doc enforces
 * that via projectTask; the SSE feed is the second door (the private-meta
 * lesson: redacting one transport and forgetting the long-lived other is how
 * leaks ship), so the same shape is asserted here on the payloads the stream
 * writes. It follows projectTask exactly, which is why the description now
 * rides along: it is in the synced ydoc, and a redaction that withholds
 * nothing is worse than none, because it reads as a guarantee.
 *
 * All fixtures are synthetic — invented names in the jordan@partner.example
 * register. The repo is public.
 */
import { describe, expect, it } from 'bun:test';
import {
  redactBoardEventForVisitor,
  visitorDocFrame,
  visitorFrame,
} from '../src/share/redact-board-events.ts';
import { visitorDocView } from '../src/share/redact-meta.ts';
import type { Task } from '../src/tasks.ts';

const TASK: Task = {
  id: 't-1',
  workspaceId: 'w-1',
  title: 'Wire the store',
  body: '# Private draft body\n',
  assignee: 'agent',
  goal: 'chores',
  order: 1,
  status: 'in-progress',
  after: [],
  links: [],
  transitions: [
    {
      ts: 5,
      from: 'todo',
      to: 'in-progress',
      by: { id: 'agent-search-revamp', name: 'Search Revamp', kind: 'agent' },
    },
  ],
  createdAt: 1,
  updatedAt: 5,
};

describe('redactBoardEventForVisitor', () => {
  it('strips actor ids down to display name + kind', () => {
    const out = redactBoardEventForVisitor({
      event: 'task.transitioned',
      workspaceId: 'w-1',
      taskId: 't-1',
      from: 'todo',
      to: 'in-progress',
      actor: { id: 'agent-search-revamp', name: 'Search Revamp', kind: 'agent' },
      ts: 5,
    });
    // Positive control first: the redacted payload still carries the event
    // and the display identity — an empty object would "pass" a bare
    // no-id assertion.
    expect(out.event).toBe('task.transitioned');
    const actor = out.actor as unknown as Record<string, unknown>;
    expect(actor).toEqual({ name: 'Search Revamp', kind: 'agent' });
    expect(actor.id).toBeUndefined();
  });

  // The description became a projected field when the board started
  // rendering it in place, which widened what a workspace-share visitor can
  // read. This stream must follow the projection rather than fight it: the
  // same visitor already syncs the ws:<id> ydoc, and Yjs has no
  // per-connection projection, so stripping the body HERE would withhold
  // nothing while reading as a guarantee. One door, not one of two.
  it('projects a full task to the visitor-contract shape — display actors, and the same body the board syncs', () => {
    const out = redactBoardEventForVisitor({
      event: 'task.created',
      workspaceId: 'w-1',
      taskId: 't-1',
      task: TASK,
      goal: 'chores',
      assignee: 'agent',
      ts: 1,
    });
    const task = out.task as unknown as Record<string, unknown>;
    expect(task.title).toBe('Wire the store'); // positive control
    expect(task.body).toBe(TASK.body?.trim());
    const transitions = task.transitions as Array<{ by: Record<string, unknown> }>;
    expect(transitions[0]?.by).toEqual({ name: 'Search Revamp', kind: 'agent' });
    // Ids are still the thing this drops.
    expect(transitions[0]?.by.id).toBeUndefined();
  });

  it('leaves non-board events untouched — thread events already have their own rules', () => {
    const payload = {
      event: 'thread.replied',
      docId: 'd-1',
      author: { id: 'known-bryan', name: 'Bryan' },
    };
    expect(redactBoardEventForVisitor(payload)).toBe(payload);
  });

  it('drops the voice transcript, ack, context and meeting — §3.3 never enumerated them', () => {
    const out = redactBoardEventForVisitor({
      event: 'voice.request',
      workspaceId: 'w-1',
      transcript: 'hold the release until legal clears the acquisition question',
      route: 'agent',
      ack: 'Heard: "hold the release…". Sent to the workspace agent.',
      context: { surface: 'board' },
      meeting: { notes: '- Move the ticket office', heard: 'Dredge the channel.' },
      actor: { id: 'known-jordan', name: 'Jordan', kind: 'person' },
      ts: 11,
    });
    // Positive control: a visitor still sees that someone spoke and which
    // route took it, with a display-only actor like every other board event.
    expect(out.event).toBe('voice.request');
    expect(out.route).toBe('agent');
    expect(out.actor as unknown as Record<string, unknown>).toEqual({
      name: 'Jordan',
      kind: 'person',
    });
    // The words themselves are not in the contract.
    expect(out.transcript).toBeUndefined();
    expect(out.ack).toBeUndefined();
    expect(out.context).toBeUndefined();
    expect(out.meeting).toBeUndefined();
  });

  it('redacts the actor on every review_item event — the Activity tab reads these', () => {
    // `review_item.added/revised/withdrawn` were outside the BOARD_EVENT
    // prefix set, so they crossed to a visitor with `actor.id` on them —
    // which is a hash of the asker's email, and the one field every
    // neighbouring visitor surface strips. They reach a member by two doors:
    // the board's SSE feed, and `GET …/events`, the Activity tab admitted by
    // the member-rights change.
    for (const event of ['review_item.added', 'review_item.revised', 'review_item.withdrawn']) {
      const out = redactBoardEventForVisitor({
        event,
        workspaceId: 'w-1',
        taskId: 't-1',
        reviewItemId: 'r-1',
        headline: 'Which of the two goal orders do you want?',
        actor: { id: 'known-jordan', name: 'Jordan', kind: 'person' },
        ts: 12,
      });
      // Positive control: the ask itself is board content and stays, or
      // "no id" would be satisfied by an empty payload.
      expect(out.event, event).toBe(event);
      expect((out as unknown as Record<string, unknown>).headline, event).toBe(
        'Which of the two goal orders do you want?',
      );
      const actor = out.actor as unknown as Record<string, unknown>;
      expect(actor, event).toEqual({ name: 'Jordan', kind: 'person' });
      expect(actor.id, event).toBeUndefined();
    }
  });

  it('drops the filer id from a review_item event, which names an agent', () => {
    // `filedById` exists so the MCP child can address a withdrawal and an
    // answer at the agent that raised the ask rather than waking the board.
    // It is an id of the same kind as `actor.id` — these derive from an email
    // address — and it rides one measurement row and one that is not, so it
    // needs a drop of its own.
    for (const event of ['review_item.withdrawn', 'review_item.answered']) {
      const out = redactBoardEventForVisitor({
        event,
        workspaceId: 'w-1',
        taskId: 't-1',
        reviewItemId: 'r-1',
        filedById: 'agent-riverbend',
        isOwner: true,
        ts: 12,
      });
      // Positive control: the row still crosses, and the ids a member may
      // already see stay on it.
      expect(out.event, event).toBe(event);
      const row = out as unknown as Record<string, unknown>;
      expect(row.reviewItemId, event).toBe('r-1');
      expect(row.taskId, event).toBe('t-1');
      expect(row.filedById, event).toBeUndefined();
    }
  });

  it('drops location from every row, board-shaped or not, and keeps the device', () => {
    // A row a person's browser caused carries where it was (event-origin.ts).
    // `server.started` is outside the board prefixes on purpose: the strip
    // has to run before that test, or a non-board row walks past it.
    for (const event of ['task.created', 'server.started']) {
      const out = redactBoardEventForVisitor({
        event,
        workspaceId: 'w-1',
        device: { kind: 'ipad', browser: 'Safari' },
        location: { lat: 10.12, lng: -20.34 },
        ts: 13,
      }) as unknown as Record<string, unknown>;
      // Positive control: the row itself survives, device included.
      expect(out.event, event).toBe(event);
      expect(out.device, event).toEqual({ kind: 'ipad', browser: 'Safari' });
      expect('location' in out, event).toBe(false);
    }
  });

  it('redacts the bucket-review actor on triage.requested', () => {
    const out = redactBoardEventForVisitor({
      event: 'triage.requested',
      kind: 'bucket-review',
      workspaceId: 'w-1',
      newBands: [{ id: 'g-1', title: 'Ship it' }],
      taskIds: ['t-1'],
      actor: { id: 'known-bryan', name: 'Bryan', kind: 'person' },
      ts: 9,
    });
    expect(out.actor as unknown as Record<string, unknown>).toEqual({
      name: 'Bryan',
      kind: 'person',
    });
  });
});

describe('visitorFrame', () => {
  it('drops a lead-chat frame and redacts every other one', () => {
    expect(
      visitorFrame('w-1')({ event: 'lead-chat.changed', message: { text: 'hi' } }),
    ).toBeUndefined();
    const out: unknown = visitorFrame('w-1')({
      event: 'task.created',
      actor: { id: 'known-alice', name: 'Alice', kind: 'known' },
    });
    expect(out).toEqual({ event: 'task.created', actor: { name: 'Alice', kind: 'known' } });
  });

  it('carries a comment without the boards its trust stamp was decided for', () => {
    const frame = { event: 'thread.created', docId: 'd-1', commentTrust: 'member' };
    const out: unknown = visitorFrame('w-1')({ ...frame, trustBoards: ['w-1', 'w-2'] });
    expect(out).toEqual(frame);
  });
});

describe('the lead chat meeting on a visitor’s feed', () => {
  it('sends a share visitor none of the meeting or its lines', () => {
    for (const event of ['lead-chat.meeting', 'lead-chat.meeting-line']) {
      expect(
        visitorFrame('w-1')({ event, workspaceId: 'w-1', line: { text: 'Lead, …' } }),
      ).toBeUndefined();
    }
  });
});

describe('a doc on a visitor’s feed', () => {
  const DOC = {
    docId: 'd-1',
    type: 'markdown' as const,
    title: 'Saltmarsh plan',
    createdAt: 1,
    sourceUrl: '/srv/harborlight/plan.md',
    workspaceRoot: '/srv/harborlight',
    owner: 'agent-riverbend',
    reviewUrl: 'http://harborlight.example:8787/workspaces/w-2/docs/d-1',
  };

  it('is the REST view on every event, named here or not', () => {
    for (const event of ['thread.created', 'suggestion.created', 'saltmarsh.added-later']) {
      const out = visitorFrame('w-1')({ event, docId: 'd-1', doc: DOC }) as { doc?: unknown };
      expect(out.doc).toEqual(visitorDocView(DOC, 'w-1'));
      expect(out.doc).toEqual({
        docId: 'd-1',
        type: 'markdown',
        title: 'Saltmarsh plan',
        createdAt: 1,
        relPath: 'plan.md',
        reviewUrl: '/workspaces/w-1/docs/d-1',
      });
    }
  });

  it('carries no doc.* event, known or new', () => {
    for (const event of ['doc.sync_error', 'doc.added-later']) {
      expect(visitorFrame('w-1')({ event, docId: 'd-1' })).toBeUndefined();
      expect(visitorDocFrame('w-1')({ event, docId: 'd-1' })).toBeUndefined();
    }
  });

  it('drops a doc that is not an object', () => {
    const out: unknown = visitorFrame('w-1')({ event: 'thread.created', doc: '/srv/plan.md' });
    expect(out).toEqual({ event: 'thread.created' });
  });

  it('leaves the frame it was given as it was', () => {
    const frame = { event: 'thread.created', doc: DOC };
    visitorFrame('w-1')(frame);
    expect(frame.doc.sourceUrl).toBe('/srv/harborlight/plan.md');
  });
});
