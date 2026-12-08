/**
 * A page with a lead chat announces its tab's recorder token in the board's
 * presence room (`RECORDER_FIELD`), the same token its lead chat records
 * under, so a meeting the lead starts (`start_meeting`) can name the tab the
 * owner is attending to. A page with no lead chat announces none, and the
 * token survives a page move in the tab while every tab gets its own.
 */
import type { FeedbackClient } from '@claude-workspaces/core';
import { RECORDER_FIELD } from '@claude-workspaces/core/workspace-presence';
import { afterEach, describe, expect, it } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { RECORDER_KEY, recorderToken } from '../src/lead-chat/recorder-token.ts';
import { type PagePresence, joinPagePresence } from '../src/presence/page-presence.ts';

function memory() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

const open: PagePresence[] = [];
afterEach(() => {
  for (const p of open.splice(0)) p.close();
});

function page(recorder?: string): Awareness {
  const awareness = new Awareness(new Y.Doc());
  const client = {
    awareness,
    onReady: () => {},
    close: () => {},
  } as unknown as FeedbackClient;
  const p = joinPagePresence({
    workspaceId: 'w-harbor',
    user: { id: 'known-riverbend', name: 'Riverbend' },
    here: { surface: 'doc', docId: 'd-quay' },
    connect: () => client,
    origin: { protocol: 'http:', host: 'localhost' },
    host: null,
    address: () => '/workspaces/w-harbor/docs/d-quay',
    go: () => {},
    show: () => {},
    storage: memory(),
    tabs: memory(),
    inputTarget: new EventTarget(),
    attention: { win: new EventTarget() as Window, doc: document },
    ...(recorder ? { recorder } : {}),
  });
  open.push(p);
  return awareness;
}

describe("a page's recorder token in the presence room", () => {
  it('is announced by a page with a lead chat, and is the token its chat records under', () => {
    const tab = memory();
    const token = recorderToken(tab);
    const announced = page(token).getLocalState()?.[RECORDER_FIELD];
    expect(announced).toBe(token);
    // The lead chat reads the same slot of the same tab's storage.
    expect(tab.getItem(RECORDER_KEY)).toBe(token);
  });

  it('is absent on a page with no lead chat', () => {
    expect(page().getLocalState()).not.toHaveProperty(RECORDER_FIELD);
  });

  it('stays the same across a page move in the tab, and differs between tabs', () => {
    const tab = memory();
    expect(recorderToken(tab)).toBe(recorderToken(tab));
    expect(recorderToken(memory())).not.toBe(recorderToken(tab));
  });
});
