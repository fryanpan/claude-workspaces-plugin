/**
 * The notes page's speaker menu offers "Rename", and the rename reaches the
 * server for the meeting the voice belongs to.
 *
 * Bryan, 2026-12-16, in a live meeting whose notes read "@Remote Speaker A":
 * "I can't edit speaker names?" The menu could rename a voice only when its
 * mount passed a `renameSpeaker`, and the doc page's mount stopped passing
 * one when the meeting strip that supplied it was removed. Fixtures are
 * synthetic.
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

const okRes = (body: unknown) =>
  ({ ok: true, status: 200, json: () => Promise.resolve(body) }) as unknown as Response;

const MEETING = 'm-standup-1';
const RECORD = {
  meetingId: MEETING,
  transcript: [
    { turn: 0, text: 'Move the gate to Harborlight.', speaker: 'remote:A' },
    { turn: 1, text: 'Not before Friday.', speaker: 'remote:B' },
  ],
  speakers: {},
};

let teardown: Array<() => void> = [];
afterEach(() => {
  for (const fn of teardown.reverse()) fn();
  teardown = [];
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

function mount(fetchImpl: typeof fetch): Editor {
  vi.stubGlobal('fetch', fetchImpl);
  teardown.push(() => vi.unstubAllGlobals());
  const ydoc = new Y.Doc();
  getProseFragment(ydoc).push(
    parseMarkdownBlocks(
      '- [@Remote Speaker A](speaker:remote:A) wants the gate moved.\n' +
        '- [@Remote Speaker A](speaker:remote:A) says Riverbend next.\n',
    ),
  );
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
  const scope = new MountScope();
  mountDocSpeakerMenu({
    docId: 'standup',
    editor: { editor } as unknown as EditorHandle,
    scope,
    canWrite: () => true,
  });
  teardown.push(() => {
    scope.dispose();
    editor.destroy();
    host.remove();
  });
  return editor;
}

/** The server: a doc with one meeting, and a rename route that records. */
function server(posts: Array<{ url: string; body: unknown }>): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST') {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return okRes({ speakers: { 'remote:A': 'Alice' } });
    }
    if (url.endsWith('/docs/standup/meetings')) {
      return okRes({ meetings: [{ meetingId: MEETING, startedAt: 1 }] });
    }
    if (url.endsWith(`/docs/standup/meetings/${MEETING}`)) return okRes(RECORD);
    throw new Error(`unexpected fetch ${url}`);
  }) as unknown as typeof fetch;
}

async function openMenuOnFirstTag(editor: Editor): Promise<void> {
  const tag = editor.view.dom.querySelector('a[href^="speaker:"]') as HTMLAnchorElement;
  tag.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(document.querySelector('.speaker-menu-voice')).not.toBeNull());
}

describe('the notes page speaker menu', () => {
  it('offers Rename on an unnamed voice and sends the name to its meeting', async () => {
    const posts: Array<{ url: string; body: unknown }> = [];
    const editor = mount(server(posts));
    await openMenuOnFirstTag(editor);

    const rename = document.querySelector<HTMLButtonElement>('.speaker-menu-rename');
    expect(rename?.textContent).toBe('Rename Remote Speaker A');

    vi.stubGlobal(
      'prompt',
      vi.fn(() => 'Alice'),
    );
    rename?.click();
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.url).toContain(`/docs/standup/meetings/${MEETING}/speakers`);
    expect(posts[0]?.body).toEqual({ speaker: 'remote:A', name: 'Alice' });
    // A kept name closes the menu; the notes themselves are rewritten by the
    // server and arrive through the doc's own sync.
    await vi.waitFor(() => expect(document.querySelector('.speaker-menu')).toBeNull());
  });

  it('says so when the server did not keep the name', async () => {
    const editor = mount(
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST') return { ok: false, status: 500 } as Response;
        if (url.endsWith('/meetings')) {
          return okRes({ meetings: [{ meetingId: MEETING, startedAt: 1 }] });
        }
        return okRes(RECORD);
      }) as unknown as typeof fetch,
    );
    await openMenuOnFirstTag(editor);
    vi.stubGlobal(
      'prompt',
      vi.fn(() => 'Alice'),
    );
    document.querySelector<HTMLButtonElement>('.speaker-menu-rename')?.click();
    await vi.waitFor(() =>
      expect(document.querySelector('.speaker-menu')?.textContent).toContain(
        "That name wasn't saved.",
      ),
    );
  });

  it('says why when the label belongs to more than one meeting in these notes', async () => {
    const editor = mount(
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST') {
          return {
            ok: false,
            status: 409,
            json: () => Promise.resolve({ error: 'ambiguous: another meeting has this label' }),
          } as unknown as Response;
        }
        if (url.endsWith('/meetings')) {
          return okRes({ meetings: [{ meetingId: MEETING, startedAt: 1 }] });
        }
        return okRes(RECORD);
      }) as unknown as typeof fetch,
    );
    await openMenuOnFirstTag(editor);
    vi.stubGlobal(
      'prompt',
      vi.fn(() => 'Alice'),
    );
    document.querySelector<HTMLButtonElement>('.speaker-menu-rename')?.click();
    await vi.waitFor(() =>
      expect(document.querySelector('.speaker-menu')?.textContent).toContain(
        'Another meeting in these notes also has this voice label',
      ),
    );
  });
});
