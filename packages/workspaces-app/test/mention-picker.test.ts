import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachMarkdownComposer, setComposerEditorLoader } from '../src/md-composer.ts';
import {
  type MentionTarget,
  closeMentionList,
  loadMentionTargets,
  matchTargets,
  mentionsField,
  mentionsIn,
  resetMentionTargets,
} from '../src/mention-picker.ts';

/**
 * The @ list in a comment box (the tags design, part 1): type @, pick a
 * member, an agent or the team, and the post carries the picked ids.
 */

const WS = 'ws-1';
const TARGETS: MentionTarget[] = [
  { id: 'user-saltmarsh', kind: 'person', name: 'Saltmarsh' },
  { id: 'user-alice', kind: 'person', name: 'Alice' },
  { id: 'user-bob', kind: 'person', name: 'Bob' },
  { id: 'agent-riverbend', kind: 'agent', name: 'Riverbend' },
  { id: 'agent-lead', kind: 'agent', name: 'Harborlight Lead', lead: true },
  { id: 'all', kind: 'team', name: 'all' },
];

const fetchMock = vi.fn(async () => new Response(JSON.stringify({ targets: TARGETS })));

beforeEach(() => {
  history.replaceState(null, '', `/workspaces/${WS}/tasks`);
  resetMentionTargets();
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  // A plain textarea: the editor chunk never lands, so the box under test is
  // the one a reader types into before it does.
  setComposerEditorLoader(() => Promise.reject(new Error('no chunk in this test')));
});

afterEach(() => {
  closeMentionList();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  setComposerEditorLoader(null);
});

function box(): HTMLTextAreaElement {
  const ta = document.createElement('textarea');
  document.body.append(ta);
  attachMarkdownComposer(ta);
  return ta;
}

function type(ta: HTMLTextAreaElement, text: string): void {
  ta.value += text;
  ta.selectionStart = ta.selectionEnd = ta.value.length;
  ta.dispatchEvent(new Event('input', { bubbles: true }));
}

const list = () => document.querySelector<HTMLElement>('.mention-list');
const rows = () => [...document.querySelectorAll<HTMLElement>('.mention-list-item')];

async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(ok()).toBe(true);
}

describe('the @ list', () => {
  it('opens on @, narrows as the reader types, and Enter writes the tag', async () => {
    const ta = box();
    type(ta, 'can you check this @');
    await until(() => rows().length === TARGETS.length);
    type(ta, 'Bo');
    await until(() => rows().length === 1);
    expect(rows()[0]?.textContent).toContain('Bob');
    ta.parentElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(ta.value).toBe('can you check this @Bob ');
    expect(list()?.hidden).toBe(true);
    expect(mentionsField(ta.value)).toEqual({ mentions: ['user-bob'] });
  });

  it('lists people and the team before agents, the lead first among agents', () => {
    const names = matchTargets(TARGETS, '').map((t) => t.id);
    expect(names).toEqual([
      'user-saltmarsh',
      'user-alice',
      'user-bob',
      'all',
      'agent-lead',
      'agent-riverbend',
    ]);
  });

  it('moves with the arrow keys and closes on Escape without writing anything', async () => {
    const ta = box();
    type(ta, '@');
    await until(() => rows().length > 1);
    const host = ta.parentElement as HTMLElement;
    host.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(rows()[1]?.getAttribute('aria-selected')).toBe('true');
    host.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(list()?.hidden).toBe(true);
    expect(ta.value).toBe('@');
  });

  it('does not open in an email address', async () => {
    const ta = box();
    await loadMentionTargets(WS);
    type(ta, 'write to alice@');
    await new Promise((r) => setTimeout(r, 20));
    expect(list()?.hidden ?? true).toBe(true);
  });
});

describe('the ids a post carries', () => {
  beforeEach(async () => {
    await loadMentionTargets(WS);
  });

  it('matches the longest name whole, so an agent named like a person is the agent', () => {
    expect(mentionsIn('@Harborlight Lead and @Alice, please')).toEqual([
      'agent-lead',
      'user-alice',
    ]);
  });

  it('ignores a name inside a longer word and an email address', () => {
    expect(mentionsIn('@Bobby wrote to bob@riverbend.example')).toBeUndefined();
  });

  it('reads @all as the team', () => {
    expect(mentionsField('@all which default?')).toEqual({ mentions: ['all'] });
  });

  it('sends nothing before the list has loaded, and nothing when no tag is left', () => {
    resetMentionTargets();
    expect(mentionsField('@Alice')).toEqual({});
  });
});
