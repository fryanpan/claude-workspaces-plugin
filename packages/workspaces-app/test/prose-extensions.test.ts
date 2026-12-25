import { getSchema } from '@tiptap/core';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { proseExtensions } from '../src/prose-extensions.ts';

/**
 * One extension list serves the doc page and a component's rich text. Order
 * decides which input rule or key handler answers first, so the doc page's is
 * pinned whole; the other list is that one less what needs a synced doc.
 */

const names = (list: ReturnType<typeof proseExtensions>) => list.map((e) => e.name);
const synced = () => ({ ydoc: new Y.Doc(), fragmentName: 'prose' });

const DOC_PAGE = [
  'starterKit',
  'blockIdentity',
  'codeBlock',
  'image',
  'math',
  'markdown',
  'table',
  'tableRow',
  'tableHeader',
  'tableCell',
  'suggestInsert',
  'suggestDelete',
  'suggestInput',
  'suggestionChips',
  'collaboration',
  'yjsObserverGuard',
  'remoteEditsKeepScroll',
  'threadDecorations',
  'commentDeleteGuard',
  'massDeleteUndo',
  'taskLinkChips',
  'footnoteDecorations',
  'notesLinkAffordance',
  'listBehavior',
  'planPlaceholder',
  'boardEmbedFrames',
];

const NEEDS_THE_DOC = new Set([
  'blockIdentity',
  'suggestInsert',
  'suggestDelete',
  'suggestInput',
  'suggestionChips',
  'collaboration',
  'yjsObserverGuard',
  'remoteEditsKeepScroll',
  'threadDecorations',
  'commentDeleteGuard',
  'massDeleteUndo',
  'notesLinkAffordance',
  'planPlaceholder',
  'boardEmbedFrames',
]);

describe('the prose extension list', () => {
  it('is the doc page’s, in its order', () => {
    expect(names(proseExtensions({ synced: synced() }))).toEqual(DOC_PAGE);
  });

  it('keeps every block, mark and typing rule without a synced doc', () => {
    const plain = proseExtensions({});
    expect(names(plain)).toEqual(DOC_PAGE.filter((n) => !NEEDS_THE_DOC.has(n)));
    const doc = getSchema(proseExtensions({ synced: synced() }));
    const own = getSchema(plain);
    expect(Object.keys(own.nodes)).toEqual(Object.keys(doc.nodes));
    expect(Object.keys(doc.marks).filter((m) => !m.startsWith('suggest'))).toEqual(
      Object.keys(own.marks),
    );
  });
});
