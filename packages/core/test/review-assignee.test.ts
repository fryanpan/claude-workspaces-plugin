import { describe, expect, it } from 'vitest';
import {
  TEAM_ASSIGNEE,
  readReviewPayload,
  readTaskReviewItem,
  reviewAssignee,
  reviewIsFor,
} from '../src/review-item.ts';

/**
 * Every review item has one assignee: a person, or the whole team as @all.
 * An item stored before assignees existed carries none, and reads as the
 * team's — that read is the migration (Bryan, 29 Oct).
 */
const ALICE = { id: 'user-alice', kind: 'person' as const, name: 'Alice' };

describe('review item assignee', () => {
  it('reads an item stored with no assignee as the team, on a comment and on a task', () => {
    const legacy = readReviewPayload({ shape: 'review', headline: 'Look at the intake form' });
    expect(legacy?.assignee).toBeUndefined();
    expect(legacy && reviewAssignee(legacy)).toEqual(TEAM_ASSIGNEE);
    const task = readTaskReviewItem({
      id: 'r1',
      createdAt: 1,
      createdBy: 'Riverbend',
      review: { shape: 'review', headline: 'Pick a country' },
    });
    expect(task && reviewAssignee(task.review)).toEqual(TEAM_ASSIGNEE);
  });

  it('keeps a stored person, and reads a malformed one as the team', () => {
    const forAlice = readReviewPayload({ shape: 'review', headline: 'h', assignee: ALICE });
    expect(forAlice?.assignee).toEqual(ALICE);
    const junk = readReviewPayload({
      shape: 'review',
      headline: 'h',
      assignee: { id: 'agent-x', kind: 'agent', name: 'x' },
    });
    expect(junk?.assignee).toBeUndefined();
  });

  it('is for its person or, when the team holds it, for everybody', () => {
    expect(reviewIsFor({ assignee: ALICE }, 'user-alice')).toBe(true);
    expect(reviewIsFor({ assignee: ALICE }, 'user-bob')).toBe(false);
    expect(reviewIsFor({}, 'user-bob')).toBe(true);
    expect(reviewIsFor({ assignee: TEAM_ASSIGNEE }, 'user-bob')).toBe(true);
  });
});
