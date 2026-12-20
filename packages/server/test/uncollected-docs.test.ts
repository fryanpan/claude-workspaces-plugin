import { describe, expect, it } from 'bun:test';
import * as Y from 'yjs';
import { UncollectedDocs, kindOfDoc } from '../src/uncollected-docs.ts';
import { waitFor } from './wait-for.ts';

const DOCS = 30;
/** Docs a stale word on the native stack may keep. */
const ALLOWED = 3;

const letGo = (counter: UncollectedDocs, kind: 'board' | 'doc'): Y.Doc[] =>
  Array.from({ length: DOCS }, () => {
    const doc = new Y.Doc();
    counter.add(doc, kind);
    return doc;
  });

describe('the count of docs let go and not yet collected', () => {
  it('names a doc by what its id says it is', () => {
    expect(kindOfDoc('ws:w-1')).toBe('board');
    expect(kindOfDoc('task:t-1')).toBe('body');
    expect(kindOfDoc('harborlight-plan')).toBe('doc');
  });

  it('falls when docs are collected and stays up for the ones something holds', async () => {
    const counter = new UncollectedDocs();
    const held = letGo(counter, 'board');
    letGo(counter, 'doc');
    expect(counter.stats()).toEqual({ board: DOCS, body: 0, doc: DOCS, history: 0 });

    await waitFor(() => {
      Bun.gc(true);
      return counter.stats().doc <= ALLOWED;
    });
    expect(counter.stats().board).toBe(DOCS);
    expect(held.length).toBe(DOCS);
  });
});
