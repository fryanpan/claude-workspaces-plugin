/**
 * `remotePlacedItems` and `mergeRemotePlaced` on their own: which remote rows
 * the lead's ranks place, at which rank, and where they land among the local
 * queue. The route and page proof is `home-remote-ranks.test.ts`.
 */
import { describe, expect, it } from 'bun:test';
import type { RemoteBoardView } from '../src/home-remotes.ts';
import { mergeRemotePlaced, remotePlacedItems } from '../src/landing-remote.ts';

const row = (key: string, kind: RemoteBoardView['rows'][number]['kind'] = 'task-review') => ({
  key,
  kind,
  title: key,
  ask: key,
  askedBy: 'Alice',
  since: 0,
});

const board = (rows: RemoteBoardView['rows']): RemoteBoardView => ({
  boardId: 'w-river',
  boardName: 'Riverbend',
  rows,
  dropped: 0,
  linksRefused: 0,
  reached: true,
});

const reader = (ranks: Record<string, number>, goals: Record<string, string> = {}) => ({
  rankOf: (key: string) => ranks[key],
  goalOf: (key: string) => goals[key],
});

describe('remotePlacedItems', () => {
  it('brings a task’s earlier asks along at the rank of a later one', () => {
    const b = board([
      row('w-river:task-review:t-1:r-1'),
      row('w-river:task-thread:task:t-1:th-1', 'task-thread'),
      row('w-river:task-review:t-1:r-2'),
      row('w-river:task-review:t-2:r-3'),
    ]);
    const placed = remotePlacedItems([b], reader({ 'w-river:task-review:t-1:r-2': 4 }));
    expect(placed.map((i) => [i.key, i.leadRank])).toEqual([
      ['w-river:task-review:t-1:r-1', 4],
      ['w-river:task-thread:task:t-1:th-1', 4],
      ['w-river:task-review:t-1:r-2', 4],
    ]);
  });

  it('places a tag-only row, and never a row keyed to another board', () => {
    const b = board([
      row('w-river:doc-thread:d:th', 'doc-thread'),
      row('w-harbor:task-review:t:r'),
    ]);
    const placed = remotePlacedItems(
      [b],
      reader({ 'w-harbor:task-review:t:r': 1 }, { 'w-river:doc-thread:d:th': 'urgent' }),
    );
    expect(placed.map((i) => [i.key, i.leadRank, i.goalTag])).toEqual([
      ['w-river:doc-thread:d:th', undefined, 'urgent'],
    ]);
  });
});

describe('mergeRemotePlaced', () => {
  it('puts ranked rows in rank order, local first on a tie, tag-only rows last', () => {
    const local = [
      { workspaceId: 'w-h', project: 'H', key: 'a', leadRank: 1 },
      { workspaceId: 'w-h', project: 'H', key: 'b', leadRank: 3 },
      { workspaceId: 'w-h', project: 'H', key: 'c' },
    ];
    const remote = [
      { workspaceId: 'w-r', project: 'R', key: 'x', goalTag: 'urgent', remote: true as const },
      { workspaceId: 'w-r', project: 'R', key: 'y', leadRank: 3, remote: true as const },
      { workspaceId: 'w-r', project: 'R', key: 'z', leadRank: 2, remote: true as const },
    ];
    expect(mergeRemotePlaced(local, remote).map((i) => i.key)).toEqual([
      'a',
      'z',
      'b',
      'y',
      'c',
      'x',
    ]);
  });
});
