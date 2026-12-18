/**
 * Naming a voice without typing: the names on the calendar invite at the top
 * of the speaker menu, the row that confirms a guessed name, and a name given
 * on another page showing up in a menu already open. Driven through the notes
 * page's own mount over a fake server. Fixtures are synthetic.
 */
import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { getProseFragment, parseMarkdownBlocks } from '../../core/src/prose.ts';
import { mountDocSpeakerMenu } from '../src/doc/doc-speaker-menu.ts';
import type { EditorHandle } from '../src/editor.ts';
import { MountScope } from '../src/mount-scope.ts';

let teardown: Array<() => void> = [];
afterEach(() => {
  for (const fn of teardown.reverse()) fn();
  teardown = [];
  document.body.innerHTML = '';
});

type Groups = Array<{ title: string; names: string[] }>;

/** A server with one meeting, whose names and invite a test can change. */
function fakeServer(first: Groups | Promise<Groups> | 'refused') {
  const state = {
    speakers: {} as Record<string, string>,
    posts: [] as unknown[],
    inviteReads: 0,
    invite: first,
    calendar: true,
  };
  const ok = (body: unknown) =>
    ({ ok: true, status: 200, json: () => Promise.resolve(body) }) as unknown as Response;
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (init?.method === 'POST') {
      state.posts.push(JSON.parse(String(init.body)));
      return ok({ speakers: state.speakers });
    }
    if (url.endsWith('/attendees')) {
      state.inviteReads += 1;
      if (state.invite === 'refused') return { ok: false, status: 403 } as Response;
      return ok({ groups: await state.invite });
    }
    if (url.endsWith('/meetings')) {
      return ok({
        meetings: [{ meetingId: 'm-1', startedAt: 1 }],
        ...(state.calendar ? { calendar: true } : {}),
      });
    }
    return ok({
      meetingId: 'm-1',
      transcript: [
        { turn: 0, text: 'Move the gate to Harborlight.', speaker: 'A' },
        { turn: 1, text: 'Not before Friday.', speaker: 'B' },
      ],
      speakers: { ...state.speakers },
    });
  };
  return { state, impl };
}

class FakeStream extends EventTarget {
  closed = false;
  constructor(readonly url: string) {
    super();
  }
  close(): void {
    this.closed = true;
  }
}

function mount(server: ReturnType<typeof fakeServer>) {
  history.replaceState(null, '', '/workspaces/w-1/docs/standup');
  vi.stubGlobal('fetch', server.impl);
  teardown.push(() => vi.unstubAllGlobals());
  const ydoc = new Y.Doc();
  getProseFragment(ydoc).push(parseMarkdownBlocks('- [@Speaker A](speaker:A) said it.\n'));
  const host = document.createElement('div');
  document.body.append(host);
  const editor = new Editor({
    element: host,
    extensions: [
      StarterKit.configure({
        undoRedo: false,
        link: { openOnClick: false, autolink: true, protocols: ['speaker'] },
      }),
      Collaboration.configure({ document: ydoc, field: 'prose' }),
    ],
  });
  const streams: FakeStream[] = [];
  const scope = new MountScope();
  mountDocSpeakerMenu({
    docId: 'standup',
    editor: { editor } as unknown as EditorHandle,
    scope,
    canWrite: () => true,
    openStream: (url) => {
      const s = new FakeStream(url);
      streams.push(s);
      return s as unknown as EventSource;
    },
  });
  teardown.push(() => {
    scope.dispose();
    editor.destroy();
  });
  return {
    streams,
    async open(): Promise<void> {
      editor.view.dom
        .querySelector('a[href^="speaker:"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      await vi.waitFor(() => expect(rows().length).toBeGreaterThan(0));
    },
  };
}

const texts = (selector: string): string[] =>
  [...document.querySelectorAll<HTMLElement>(selector)].map((el) => el.textContent ?? '');
const rows = (): string[] => texts('.speaker-menu-who');
const names = (): string[] => texts('.speaker-menu-name');
const section = (): HTMLElement | null => document.querySelector('.speaker-menu-invited');
const button = (text: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll<HTMLButtonElement>('.speaker-menu button')].find(
    (b) => b.textContent === text,
  );

describe('the names on the calendar invite', () => {
  it('sit above the voices, and a tap names the voice for the whole meeting', async () => {
    const server = fakeServer([{ title: 'Saltmarsh review', names: ['Alice', 'Bob'] }]);
    await mount(server).open();
    expect(names()).toEqual(['Alice', 'Bob']);
    expect(section()?.textContent).toContain('Name Speaker A');
    // One event needs no title to tell it from another.
    expect(texts('.speaker-menu-invited-title')).toEqual([]);
    const voices = document.querySelector('.speaker-menu-list') as HTMLElement;
    expect(
      (section() as HTMLElement).compareDocumentPosition(voices) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    button('Alice')?.click();
    await vi.waitFor(() => expect(document.querySelector('.speaker-menu')).toBeNull());
    expect(server.state.posts).toEqual([{ speaker: 'A', name: 'Alice' }]);
  });

  it('are grouped by event when several ran at once', async () => {
    const server = fakeServer([
      { title: 'Saltmarsh review', names: ['Alice'] },
      { title: 'Riverbend plan', names: ['Bob'] },
    ]);
    await mount(server).open();
    expect(texts('.speaker-menu-invited-group')).toEqual([
      'Saltmarsh reviewAlice',
      'Riverbend planBob',
    ]);
  });

  it('have no section with no calendar connected, however slow an empty answer would be', async () => {
    const server = fakeServer(new Promise<Groups>(() => {}));
    server.state.calendar = false;
    await mount(server).open();
    expect(rows()).toEqual(['Speaker A', 'Speaker B']);
    expect(section()?.hidden).toBe(true);
    expect(server.state.inviteReads).toBe(0);
  });

  it('have no section when the event names nobody, or the reader may not see it', async () => {
    for (const answer of [[], 'refused'] as const) {
      const server = fakeServer(answer === 'refused' ? answer : []);
      await mount(server).open();
      expect(server.state.inviteReads).toBe(1);
      expect(section()?.hidden).toBe(true);
      expect(rows()).toEqual(['Speaker A', 'Speaker B']);
      for (const fn of teardown.reverse()) fn();
      teardown = [];
      document.body.innerHTML = '';
    }
  });

  it('hold their room while a slow calendar answers, and keep it when none come', async () => {
    let answer: (g: Groups) => void = () => {};
    const slow = new Promise<Groups>((resolve) => {
      answer = resolve;
    });
    await mount(fakeServer(slow)).open();
    // The voices did not wait for the calendar, and the room is taken.
    expect(section()?.hidden).toBe(false);
    expect(section()?.classList.contains('is-reserved')).toBe(true);
    const row = document.querySelector('.speaker-menu-voice');
    answer([]);
    await vi.waitFor(() => expect(section()?.textContent).toContain('No names'));
    expect(section()?.hidden).toBe(false);
    expect(document.querySelector('.speaker-menu-voice')).toBe(row);
  });
});

describe('opening the menu again', () => {
  it('shows no section after an empty answer, however slow the next, then what it said', async () => {
    const server = fakeServer([]);
    const page = mount(server);
    const reopen = async (): Promise<void> => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await page.open();
    };
    await page.open();
    let answer: (g: Groups) => void = () => {};
    server.state.invite = new Promise<Groups>((resolve) => {
      answer = resolve;
    });
    await reopen();
    expect(server.state.inviteReads).toBe(2);
    expect(section()?.hidden).toBe(true);
    answer([{ title: 'Saltmarsh review', names: ['Alice'] }]);
    await vi.waitFor(async () => {
      await reopen();
      expect(names()).toEqual(['Alice']);
    });
  });
});

describe('a name the note-taker guessed', () => {
  it('is confirmed with one tap, and shows its "?" until then', async () => {
    const server = fakeServer([]);
    server.state.speakers = { A: 'Alice?' };
    await mount(server).open();
    expect(rows()[0]).toBe('Alice?');
    button('Yes, this is Alice')?.click();
    await vi.waitFor(() => expect(server.state.posts).toEqual([{ speaker: 'A', name: 'Alice' }]));
  });

  it('opens Rename without the "?", and OK on it confirms', async () => {
    const server = fakeServer([]);
    server.state.speakers = { A: 'Alice?' };
    const prompt = vi.fn((_: string, seed: string) => seed);
    await mount(server).open();
    vi.stubGlobal('prompt', prompt);
    button('Rename Alice?')?.click();
    await vi.waitFor(() => expect(server.state.posts).toEqual([{ speaker: 'A', name: 'Alice' }]));
  });

  it('is not asked about a name that is settled', async () => {
    const server = fakeServer([]);
    server.state.speakers = { A: 'Alice' };
    await mount(server).open();
    expect(button('Rename Alice')).toBeDefined();
    expect(texts('.speaker-menu-confirm')).toEqual([]);
  });
});

describe('a name given on another page', () => {
  it('reaches a menu already open, and the menu stops listening when it closes', async () => {
    const server = fakeServer([]);
    const page = mount(server);
    await page.open();
    expect(rows()).toEqual(['Speaker A', 'Speaker B']);
    expect(page.streams).toHaveLength(1);
    server.state.speakers = { B: 'Bob' };
    page.streams[0]?.dispatchEvent(new Event('meeting.speakers'));
    await vi.waitFor(() => expect(rows()).toEqual(['Speaker A', 'Bob']));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(page.streams[0]?.closed).toBe(true);
  });
});
