import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as realChunk from '../src/md-composer-chunk.ts';
import { composerState, setComposerEditorLoader } from '../src/md-composer.ts';
import { BEFORE_MARKDOWN_LABEL, SAVE_LABEL } from '../src/settings/prompt-editor.ts';
import type { PromptDetail, PromptRow, PromptsApi } from '../src/settings/prompts-api.ts';
import { mountPromptsPage, parsePromptsRoute } from '../src/settings/prompts-page.ts';
import { IPAD, PHONE, installSheets, setViewport, styleOf } from './css-harness.ts';
import { renderedHtml } from './support/composer.ts';

/**
 * The prompts page, driven rather than read.
 *
 * The page is a list, an editor and a router over two addresses, so what is
 * worth pinning is what a reader's actions DO: opening a row, saving words,
 * emptying the box, restoring the default, and coming back with Back. The API
 * is a stub — the routes over it have their own HTTP-level tests in
 * `packages/server/test/prompt-settings.test.ts`, and pairing the two here
 * would only test the stub.
 *
 * The last block is the CSS half, read off the cascade at the two viewports
 * this project verifies: the rail and the section nav go away on the phone,
 * and the words the reader came to edit take the height instead.
 *
 * All fixtures are synthetic. The repo is public.
 */

const ROWS: PromptRow[] = [
  {
    id: 'meeting-notes',
    name: 'Notetaking instructions',
    purpose: 'How the live note-taker writes the notes while the room talks.',
    scope: 'server',
    editable: true,
    edited: true,
  },
  {
    id: 'thread-summary',
    name: 'Thread summary',
    purpose: 'The two lines that summarise a comment thread on its card.',
    scope: 'server',
    editable: false,
    edited: false,
  },
  {
    id: 'review-item-criteria',
    name: 'Review item criteria',
    purpose: "What an agent's ask has to do before it reaches your queue.",
    scope: 'board',
    editable: true,
    edited: true,
  },
];

const NOTES: PromptDetail = {
  id: 'meeting-notes',
  name: 'Notetaking instructions',
  purpose: 'How the live note-taker writes the notes while the room talks.',
  editable: true,
  value: 'Two bullets per topic.',
  isDefault: false,
  default: 'The shipped notetaking instructions.',
};

const SUMMARY: PromptDetail = {
  id: 'thread-summary',
  name: 'Thread summary',
  purpose: 'The two lines that summarise a comment thread on its card.',
  editable: false,
  value: 'The shipped summary prompt.',
  isDefault: true,
  default: 'The shipped summary prompt.',
};

/** An API whose saves are recorded and whose reads follow what was saved. */
function stubApi(overrides: Partial<PromptsApi> = {}): {
  api: PromptsApi;
  saves: Array<{ id: string; value: string | null }>;
} {
  const saves: Array<{ id: string; value: string | null }> = [];
  const details: Record<string, PromptDetail> = {
    'meeting-notes': { ...NOTES },
    'thread-summary': { ...SUMMARY },
  };
  const api: PromptsApi = {
    list: async () => ROWS,
    detail: async (id) => details[id] ?? null,
    save: async (id, value) => {
      saves.push({ id, value });
      const detail = details[id];
      if (detail) {
        detail.value = value ?? detail.default;
        detail.isDefault = value === null;
      }
      return { ok: true };
    },
    ...overrides,
  };
  return { api, saves };
}

function env(pathname: string, api: PromptsApi) {
  const loc = { pathname, search: '?ws=w-Test123', assign: vi.fn() };
  return {
    loc,
    pageEnv: {
      document,
      location: loc,
      history: {
        pushState: (_d: unknown, _t: string, url: string) => {
          const parsed = new URL(url, 'http://x');
          loc.pathname = parsed.pathname;
          loc.search = parsed.search;
        },
      },
      api,
    },
  };
}

let root: HTMLElement;
beforeEach(() => {
  root = document.createElement('div');
  root.id = 'settings-root';
  document.body.appendChild(root);
});
afterEach(() => {
  root.remove();
  document.body.innerHTML = '';
});

describe('the address', () => {
  it('separates the list from one prompt, and carries the board along', () => {
    expect(parsePromptsRoute('/settings/prompts', '?ws=w-A')).toEqual({
      promptId: null,
      workspaceId: 'w-A',
    });
    expect(parsePromptsRoute('/settings/prompts/meeting-notes', '?ws=w-A')).toEqual({
      promptId: 'meeting-notes',
      workspaceId: 'w-A',
    });
    // No board in context is a real state, not a crash: the page is still
    // the five server-wide prompts.
    expect(parsePromptsRoute('/settings/prompts', '')).toEqual({
      promptId: null,
      workspaceId: null,
    });
  });
});

describe('the list', () => {
  it('names every prompt with its purpose, and marks the edited ones', async () => {
    const { api } = stubApi();
    const { pageEnv } = env('/settings/prompts', api);
    await mountPromptsPage(root, pageEnv).render();
    const rows = root.querySelectorAll('.prompt-row');
    expect(rows).toHaveLength(3);
    expect(rows[0]?.querySelector('.prompt-name')?.textContent).toBe('Notetaking instructions');
    expect(rows[0]?.querySelector('.prompt-purpose')?.textContent).toContain(
      'while the room talks',
    );
    // The one marker a row carries — how you find what you changed last week.
    expect(rows[0]?.querySelector('.prompt-edited')?.textContent).toBe('Edited');
    expect(rows[1]?.querySelector('.prompt-edited')).toBeNull();
  });

  it('opens a board-scoped row on this page like any other', async () => {
    const { api } = stubApi();
    const { pageEnv } = env('/settings/prompts', api);
    await mountPromptsPage(root, pageEnv).render();
    const criteria = root.querySelector('a[data-prompt-id="review-item-criteria"]');
    // The review criteria keep their words on the BOARD and also have a
    // field in the board's own settings panel — neither fact reaches the
    // row. A row that looks like its siblings and lands somewhere else is
    // the wrong-target surprise this page is shaped to avoid; which request
    // carries the words is `prompts-api.ts`'s business.
    expect(criteria?.getAttribute('href')).toBe(
      '/settings/prompts/review-item-criteria?ws=w-Test123',
    );
    expect(criteria?.getAttribute('data-external')).toBeNull();
  });

  it('says so rather than emptying the page when the read fails', async () => {
    const { api } = stubApi({ list: async () => null });
    const { pageEnv } = env('/settings/prompts', api);
    await mountPromptsPage(root, pageEnv).render();
    expect(root.textContent).toContain('Could not read the prompts');
  });
});

describe('one prompt, open', () => {
  it('shows the words, the default behind a disclosure, and Save', async () => {
    const { api } = stubApi();
    const { pageEnv } = env('/settings/prompts/meeting-notes', api);
    await mountPromptsPage(root, pageEnv).render();
    const box = root.querySelector('#prompt-box') as HTMLTextAreaElement;
    expect(box.value).toBe('Two bullets per topic.');
    // Collapsed, because on the iPad height is the scarce axis and the thing
    // he came to edit must not be pushed down by a copy of itself.
    const disclosure = root.querySelector('details.prompt-default-view') as HTMLDetailsElement;
    expect(disclosure.open).toBe(false);
    expect(disclosure.querySelector('summary')?.textContent).toBe('Show the default');
    expect((disclosure.querySelector('#prompt-default') as HTMLTextAreaElement).value).toBe(
      'The shipped notetaking instructions.',
    );
    expect(disclosure.querySelector('.ProseMirror')?.textContent).toBe(
      'The shipped notetaking instructions.',
    );
    // The Save button carries the promise; there is no caption under it.
    expect(root.querySelector('#prompt-save')?.textContent).toBe(SAVE_LABEL);
    // And the promise is stated in words that are true of all seven prompts.
    // It read "the next NOTE uses this" until that was seen on the review
    // criteria row, where only one of the seven writes notes.
    expect(SAVE_LABEL).not.toMatch(/note/i);
  });

  it('saves what was typed and repaints from what the server holds', async () => {
    const { api, saves } = stubApi();
    const { pageEnv } = env('/settings/prompts/meeting-notes', api);
    const page = mountPromptsPage(root, pageEnv);
    await page.render();
    const box = root.querySelector('#prompt-box') as HTMLTextAreaElement;
    box.value = '  One bullet per topic.  ';
    (root.querySelector('#prompt-save') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 0));
    expect(saves).toEqual([{ id: 'meeting-notes', value: 'One bullet per topic.' }]);
    expect((root.querySelector('#prompt-box') as HTMLTextAreaElement).value).toBe(
      'One bullet per topic.',
    );
  });

  it.each([
    ['saved by the old box: `<` again', Date.UTC(2026, 10, 1), 'Fill in <topic>, not `&lt;`.'],
    ['saved since: as typed', Date.UTC(2027, 0, 5), 'Fill in &lt;topic&gt;, not `&lt;`.'],
    ['with no saved time: as it is', undefined, 'Fill in &lt;topic&gt;, not `&lt;`.'],
  ])('a prompt holding `&lt;` %s, shown and saved', async (_when, savedAt, words) => {
    const value = 'Fill in &lt;topic&gt;, not `&lt;`.';
    const { api, saves } = stubApi({ detail: async () => ({ ...NOTES, value, savedAt }) });
    await mountPromptsPage(root, env('/settings/prompts/meeting-notes', api).pageEnv).render();
    expect(root.querySelector('.ProseMirror')?.textContent).toBe(words.replace(/`/g, ''));
    (root.querySelector('#prompt-save') as HTMLButtonElement).click();
    expect(saves).toEqual([{ id: 'meeting-notes', value: words }]);
  });

  it('refuses an empty box instead of writing emptiness over the words', async () => {
    const { api, saves } = stubApi();
    const { pageEnv } = env('/settings/prompts/meeting-notes', api);
    await mountPromptsPage(root, pageEnv).render();
    const box = root.querySelector('#prompt-box') as HTMLTextAreaElement;
    box.value = '   ';
    (root.querySelector('#prompt-save') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 0));
    // Select-all-delete is a slip far more often than a request to send no
    // instructions, and restoring the default has its own button.
    expect(saves).toEqual([]);
    expect(document.getElementById('settings-toast')?.textContent).toContain('cannot be empty');
  });

  it('restores the default and comes back with the default’s own words', async () => {
    const { api, saves } = stubApi();
    const { pageEnv } = env('/settings/prompts/meeting-notes', api);
    await mountPromptsPage(root, pageEnv).render();
    (root.querySelector('#prompt-restore') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 0));
    expect(saves).toEqual([{ id: 'meeting-notes', value: null }]);
    expect((root.querySelector('#prompt-box') as HTMLTextAreaElement).value).toBe(
      'The shipped notetaking instructions.',
    );
    // Edited marker gone, because the words are the shipped ones again.
    expect(root.querySelector('.prompt-editor-head .prompt-edited')).toBeNull();
  });

  it('shows the thread summary without anything to type in', async () => {
    const { api } = stubApi();
    const { pageEnv } = env('/settings/prompts/thread-summary', api);
    await mountPromptsPage(root, pageEnv).render();
    // Read-only by decision, not by omission: every edit marks ~900 stored
    // summaries stale and the next backfill re-pays for all of them.
    expect(root.querySelector('#prompt-box')).toBeNull();
    expect(root.querySelector('#prompt-save')).toBeNull();
    expect(root.querySelector('.prompt-readonly .ProseMirror')?.textContent).toBe(
      'The shipped summary prompt.',
    );
    // Shown in the markdown editor like the others, but not one to type in.
    expect(
      root.querySelector('.prompt-readonly .ProseMirror')?.getAttribute('contenteditable'),
    ).toBe('false');
    // No disclosure either: with no override possible the default is the text
    // already on screen, so "Show the default" would open onto a copy of it.
    expect(root.querySelector('.prompt-default-view')).toBeNull();
  });

  it('edits in the markdown editor, so a `###` section reads as a heading', async () => {
    const { api } = stubApi({
      detail: async () => ({
        ...NOTES,
        value: '### Notes\n\n- Write one point in each note.',
      }),
    });
    const { pageEnv } = env('/settings/prompts/meeting-notes', api);
    await mountPromptsPage(root, pageEnv).render();
    const box = root.querySelector('#prompt-box') as HTMLTextAreaElement;
    // The textarea stays as the value Save sends; the words are on screen in
    // the editor beside it.
    expect(box.parentElement?.classList.contains('md-composer-live')).toBe(true);
    const editor = box.parentElement?.querySelector('.ProseMirror');
    expect(editor?.getAttribute('contenteditable')).toBe('true');
    expect(editor?.querySelector('h3')?.textContent).toBe('Notes');
    expect(editor?.querySelector('li')?.textContent).toBe('Write one point in each note.');
    // Seeding the editor does not rewrite the words it was given.
    expect(box.value).toBe('### Notes\n\n- Write one point in each note.');
  });

  it('says when the words in force were written before markdown, until they are saved over', async () => {
    const details: Record<string, PromptDetail> = {
      'meeting-notes': { ...NOTES, writtenBeforeMarkdown: true },
    };
    const { api } = stubApi({
      detail: async (id) => details[id] ?? null,
      save: async (id, value) => {
        const d = details[id];
        if (d) {
          d.value = value ?? d.default;
          d.isDefault = value === null;
          d.writtenBeforeMarkdown = false;
        }
        return { ok: true };
      },
    });
    const { pageEnv } = env('/settings/prompts/meeting-notes', api);
    await mountPromptsPage(root, pageEnv).render();
    const mark = () => root.querySelector('.prompt-editor-head .prompt-before-md');
    expect(mark()?.textContent).toBe(BEFORE_MARKDOWN_LABEL);
    const box = root.querySelector('#prompt-box') as HTMLTextAreaElement;
    box.value = '### Notes\n\n- One point.';
    (root.querySelector('#prompt-save') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 0));
    expect(mark()).toBeNull();
    // Still edited — the new words are an override too.
    expect(root.querySelector('.prompt-editor-head .prompt-edited')).not.toBeNull();
  });

  it('never says "written before markdown" over the default', async () => {
    const { api } = stubApi({
      detail: async () => ({ ...NOTES, isDefault: true, writtenBeforeMarkdown: true }),
    });
    const { pageEnv } = env('/settings/prompts/meeting-notes', api);
    await mountPromptsPage(root, pageEnv).render();
    expect(root.querySelector('.prompt-before-md')).toBeNull();
  });

  it('disables rather than empties the box when the read fails', async () => {
    const { api } = stubApi({ detail: async () => null });
    const { pageEnv } = env('/settings/prompts/meeting-notes', api);
    await mountPromptsPage(root, pageEnv).render();
    expect(root.textContent).toContain('Could not read this prompt');
    expect(root.querySelector('#prompt-box')).toBeNull();
  });
});

/**
 * The words are markdown, and the page shows them formatted. What is worth
 * pinning is that it never shows them any OTHER way first: the suite hands
 * composers their chunk synchronously, so these two put the production shape
 * back — a chunk that arrives a macrotask late — and ask what is on screen in
 * the meantime.
 */
describe('the first paint of an opened prompt', () => {
  /** The chunk, a macrotask late, as a network makes it. */
  function lateChunk(): void {
    setComposerEditorLoader(
      () => new Promise((resolve) => setTimeout(() => resolve(realChunk), 0)),
    );
  }
  afterEach(() => setComposerEditorLoader(() => realChunk));

  it('holds the words back until the editor can show them formatted', async () => {
    lateChunk();
    const { api } = stubApi({
      detail: async () => ({ ...NOTES, value: '### Notes\n\nTwo **bullets** per topic.' }),
    });
    const { pageEnv } = env('/settings/prompts/meeting-notes', api);
    await mountPromptsPage(root, pageEnv).render();
    // The read is finished, so the words are on screen — and the box they are
    // in is the editor, not the textarea that would have shown `###` as `###`.
    const box = root.querySelector('#prompt-box') as HTMLTextAreaElement;
    expect(composerState(box)).toBe('live');
    expect(box.parentElement?.classList.contains('md-composer-live')).toBe(true);
    expect(renderedHtml(box)).toContain('<strong>bullets</strong>');
    expect(renderedHtml(box)).toContain('<h3>');
  });

  it('shows the same prompt nothing at all while the editor is still coming', async () => {
    lateChunk();
    const { api } = stubApi();
    const { pageEnv } = env('/settings/prompts/meeting-notes', api);
    const painted = mountPromptsPage(root, pageEnv).render();
    // Between the read landing and the chunk landing there is no box of any
    // kind: an empty pane is honest, a pane full of markdown source is not.
    await Promise.resolve();
    await Promise.resolve();
    expect(root.querySelector('#prompt-box')).toBeNull();
    await painted;
    expect(root.querySelector('#prompt-box')).not.toBeNull();
  });

  it('reports a failed read at once rather than waiting on the editor', async () => {
    // Nothing will be painted into the editor, so there is nothing to hold
    // back. Waiting anyway would sit on a blank pane for the preload's whole
    // timeout and then say exactly this.
    setComposerEditorLoader(() => new Promise(() => {}));
    const { api } = stubApi({ detail: async () => null });
    const { pageEnv } = env('/settings/prompts/meeting-notes', api);
    const painted = mountPromptsPage(root, pageEnv).render();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(root.textContent).toContain('Could not read this prompt');
    await painted;
  });
});

describe('moving between the two', () => {
  it('opens a row and comes back to the list', async () => {
    const { api } = stubApi();
    const { pageEnv, loc } = env('/settings/prompts', api);
    const page = mountPromptsPage(root, pageEnv);
    await page.render();
    page.go('/settings/prompts/meeting-notes?ws=w-Test123');
    await new Promise((r) => setTimeout(r, 0));
    expect(loc.pathname).toBe('/settings/prompts/meeting-notes');
    expect(root.querySelector('#prompt-box')).not.toBeNull();
    // Back re-reads the address rather than repainting a remembered route.
    loc.pathname = '/settings/prompts';
    await page.render();
    expect(root.querySelectorAll('.prompt-row')).toHaveLength(3);
  });
});

describe('the page at both sizes', () => {
  let cleanup = () => {};
  beforeEach(() => {
    // The order renderSettingsShell links them: shared tokens, then the
    // page's own rules. tokens.css is left out for the reason css-harness
    // gives — the mapping half alone re-points every colour at nothing.
    cleanup = installSheets('styles.css', 'settings.css');
  });
  afterEach(() => cleanup());

  async function mountAt(width: number, height: number, path: string): Promise<void> {
    setViewport({ width, height });
    const { api } = stubApi();
    const { pageEnv } = env(path, api);
    await mountPromptsPage(root, pageEnv).render();
  }

  it('keeps the rail and the section nav on the iPad', async () => {
    await mountAt(IPAD.width, IPAD.height, '/settings/prompts');
    const rail = root.querySelector('.settings-rail') as HTMLElement;
    const subnav = root.querySelector('.settings-subnav') as HTMLElement;
    expect(styleOf(rail).display).not.toBe('none');
    expect(styleOf(subnav).display).not.toBe('none');
  });

  it('drops both at 430px and gives the words the room', async () => {
    await mountAt(PHONE.width, PHONE.height, '/settings/prompts/meeting-notes');
    // The rail and the section nav are the two things a phone cannot pay for.
    expect(styleOf(root.querySelector('.settings-rail') as HTMLElement).display).toBe('none');
    expect(styleOf(root.querySelector('.settings-subnav') as HTMLElement).display).toBe('none');
    // The editor grows into what is left rather than sitting at a fixed
    // height, and at 16px, below which iOS Safari zooms the page on focus.
    const surface = root
      .querySelector('#prompt-box')
      ?.parentElement?.querySelector('.md-composer-surface') as HTMLElement;
    const box = styleOf(surface);
    expect(box.flexGrow).toBe('1');
    expect(box.minHeight).toBe('220px');
    expect(box.fontSize).toBe('16px');
    // The way back is a tap target on the phone, where the rail is gone.
    expect(styleOf(root.querySelector('#settings-back') as HTMLElement).display).toBe('flex');
    const save = styleOf(root.querySelector('#prompt-save') as HTMLElement);
    expect(Number.parseInt(save.minHeight, 10)).toBeGreaterThanOrEqual(44);
  });

  // A prompt is ~1,800px of words. Behind the disclosure they used to arrive
  // in a 190px window — a box to scroll inside a page that already scrolls.
  // Opened, the default takes the height its words need at both sizes.
  for (const size of [IPAD, PHONE]) {
    it(`opens the default at its full height at ${size.width}px`, async () => {
      await mountAt(size.width, size.height, '/settings/prompts/meeting-notes');
      const surface = root
        .querySelector('details.prompt-default-view #prompt-default')
        ?.parentElement?.querySelector('.md-composer-surface') as HTMLElement;
      expect(surface).toBeTruthy();
      expect(styleOf(surface).maxHeight).toBe('none');
    });
  }
});
