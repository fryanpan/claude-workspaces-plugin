import { describe, expect, it } from 'bun:test';
import { createCommentHold } from '../src/comment-hold.ts';
import type { AccessRole } from '../src/share/board-access.ts';

const people: Record<string, { id: string; kind: string; email?: string }> = {
  'user-bob': { id: 'user-bob', kind: 'person', email: 'bob@harborlight.example' },
  'user-alice': { id: 'user-alice', kind: 'person', email: 'alice@harborlight.example' },
  'agent-riverbend': { id: 'agent-riverbend', kind: 'agent' },
};
const levels: Record<string, Record<string, AccessRole | null>> = {
  'w-1': { 'bob@harborlight.example': 'comment', 'alice@harborlight.example': 'edit' },
  'w-2': { 'bob@harborlight.example': 'edit', 'alice@harborlight.example': 'view' },
};
const holds = createCommentHold({
  identityOf: (id) => people[id] ?? null,
  boardsForDoc: (docId) => new Set(docId === 'd-both' ? ['w-1', 'w-2'] : ['w-1']),
  personAccessOn: (ws, person) => levels[ws]?.[person.email ?? ''] ?? null,
});

describe('whose comments are held', () => {
  it('holds a commenter, not an editor', () => {
    expect(holds('d-1', { id: 'user-bob', name: 'Bob' })).toBe(true);
    expect(holds('d-1', { id: 'user-alice', name: 'Alice' })).toBe(false);
  });

  it('holds when the author is below edit on any board the doc reaches', () => {
    expect(holds('d-both', { id: 'user-alice', name: 'Alice' })).toBe(true);
    expect(holds('d-both', { id: 'user-bob', name: 'Bob' })).toBe(true);
  });

  it('never holds an agent, nor an author it cannot resolve', () => {
    expect(holds('d-1', { id: 'agent-riverbend', name: 'Riverbend', kind: 'agent' })).toBe(false);
    expect(holds('d-1', { id: 'user-nobody', name: 'Saltmarsh' })).toBe(false);
    expect(holds('d-1', undefined)).toBe(false);
  });
});
