import { describe, expect, it } from 'vitest';
import type { EditorHandle } from '../src/editor.ts';
import { IPAD, PHONE, installSheets, setViewport, styleOf } from './css-harness.ts';
import {
  type Mounted,
  TAG,
  deleteBlock,
  drain,
  drawn,
  file,
  hooks,
  insertBefore,
  md,
  on,
  open,
  replace,
  settle,
  sourceOf,
  useSourcePages,
} from './mdx-component-source-pages.ts';

/**
 * While a component says a person is editing in it, nothing remounts it and
 * the corner buttons step aside on a narrow page; it can take over the
 * block's Edit button, and one that does not keeps the source editor.
 */

useSourcePages();

const onMountCleanup = (run: (m: Mounted) => void) => {
  hooks.onMount = (m) => () => run(m);
};

describe('while a component is being edited', () => {
  it('no build replaces it, and the newest mounts once when editing ends', async () => {
    const { mine, a, mySource, theirSource } = await drawn();
    const heard: string[] = [];
    mySource.on((_t, by) => heard.push(by));
    mySource.setEditing(true);
    insertBefore(mySource, 'hourly', 'Alice ');
    file(mine, mySource.text(), 'b');
    // The control: the other page is not editing, so it does redraw.
    await settle(() => on('theirs').length === 2);
    insertBefore(theirSource, 'hourly', 'never lands ');
    insertBefore(sourceOf('theirs'), 'hourly', 'Bob ');
    file(mine, mySource.text(), 'c');
    await settle(() => on('theirs').length === 3);
    await drain();
    expect(on('mine').map((m) => m.hash)).toEqual(['a']);
    expect(a.editor.view.dom.querySelector('.mdx-live')?.textContent).toBe('story a');
    expect(heard).toEqual(['here', 'elsewhere']);

    mySource.setEditing(false, { caret: 7 });
    await settle(() => on('mine').length === 2);
    await drain();
    expect(on('mine').map((m) => m.hash)).toEqual(['a', 'c']);
    expect(sourceOf('mine').resume).toEqual({ caret: 7 });
    expect(sourceOf('mine').text()).toContain('Alice Bob hourly');

    file(mine, sourceOf('mine').text(), 'd');
    await settle(() => on('mine').length === 3);
    expect(sourceOf('mine').resume).toBeUndefined();
  });

  it('the replaced drawing’s cleanup does not take the resume from the next', async () => {
    onMountCleanup((m) => m.source?.setEditing(false));
    const { mine, mySource } = await drawn();
    mySource.setEditing(true);
    file(mine, TAG, 'b');
    mySource.setEditing(false, { caret: 3 });
    await settle(() => on('mine').length === 2);
    expect(sourceOf('mine').resume).toEqual({ caret: 3 });
  });

  it('what Done left is dropped when nothing changed, not kept for a later build', async () => {
    const { mine, mySource } = await drawn();
    mySource.setEditing(true);
    mySource.setEditing(false, { caret: 3 });
    await drain();
    expect(on('mine')).toHaveLength(1);
    file(mine, TAG, 'b');
    await settle(() => on('mine').length === 2);
    expect(sourceOf('mine').resume).toBeUndefined();
  });

  const saveInCleanup = () =>
    onMountCleanup((m) => {
      if (m.source && m.page === 'mine') insertBefore(m.source, 'hourly', 'late ');
    });

  it('a cleanup can save as the page closes', async () => {
    saveInCleanup();
    const { theirs, a } = await drawn();
    a.editor.destroy();
    expect(md(theirs)).toContain('late hourly');
  });

  it('a cleanup’s save does not bring back a block its own page deleted', async () => {
    saveInCleanup();
    const { mine, theirs, a } = await drawn();
    deleteBlock(a, 0);
    await drain();
    expect(md(mine)).not.toContain('<Story');
    expect(md(theirs)).not.toContain('<Story');
  });

  it('a build that was already loading does not replace it either', async () => {
    const { mine, mySource } = await drawn();
    let go = () => {};
    hooks.gate = new Promise((r) => {
      go = r;
    });
    file(mine, TAG, 'b');
    mySource.setEditing(true);
    go();
    await drain();
    expect(on('mine').map((m) => m.hash)).toEqual(['a']);
    mySource.setEditing(false);
    await settle(() => on('mine').length === 2);
    expect(on('mine').map((m) => m.hash)).toEqual(['a', 'b']);
  });

  it('a source that stops reading as a component keeps the drawing until it ends', async () => {
    const { a, mySource } = await drawn();
    const live = () => a.editor.view.dom.querySelector('.mdx-live')?.textContent ?? null;
    mySource.setEditing(true);
    replace(mySource, TAG, '<Pier />');
    await drain();
    expect(live()).toBe('story a');
    mySource.setEditing(false);
    expect(live()).toBeNull();
  });

  it('a block a peer deletes refuses the next write and throws nothing', async () => {
    const { b, theirs, mySource } = await drawn();
    mySource.setEditing(true);
    const range = mySource.range(3, 9);
    expect(document.body.classList.contains('component-editing')).toBe(true);
    deleteBlock(b, 0);
    await drain();
    expect(document.body.classList.contains('component-editing')).toBe(false);
    expect(md(theirs)).not.toContain('<Story');
    expect(mySource.canWrite).toBe(false);
    const out = mySource.edit([{ from: 0, to: 0, insert: 'x' }]);
    expect(out.ok).toBe(false);
    mySource.undo();
    mySource.redo();
    mySource.setEditing(false);
    expect(range.text()).toBe('');
    expect(mySource.text()).toBe('');
    expect(md(theirs)).not.toContain('x<');
  });
});

describe('the block’s Edit button', () => {
  const block = (h: EditorHandle) =>
    h.editor.view.dom.querySelector('.mdx-block.has-component') as HTMLElement;
  const button = (h: EditorHandle) => block(h).querySelector('.mdx-edit') as HTMLButtonElement;

  it('calls a component that took it over, and never opens the source', async () => {
    const { mine, a, mySource } = await drawn();
    const taps: boolean[] = [];
    const stop = mySource.onEdit((on) => {
      taps.push(on);
      mySource.setEditing(on);
    });
    button(a).click();
    expect(taps).toEqual([true]);
    expect(button(a).textContent).toBe('Done');
    expect(button(a).getAttribute('aria-pressed')).toBe('true');
    expect(block(a).classList.contains('is-editing')).toBe(false);
    button(a).click();
    expect(taps).toEqual([true, false]);
    expect(button(a).textContent).toBe('Edit');

    // Done takes effect once however many builds follow.
    file(mine, TAG, 'b');
    await settle(() => on('mine').length === 2);
    await drain();
    expect(on('mine')).toHaveLength(2);
    stop();
  });

  it('is asked once per mount when the component registers as it mounts', async () => {
    hooks.onMount = (m) => m.source?.onEdit(() => {});
    const { mine } = await drawn();
    file(mine, TAG, 'b');
    await settle(() => on('mine').length === 2);
    await drain();
    expect(on('mine').map((m) => m.hash)).toEqual(['a', 'b']);
  });

  it('opens the source once the tag no longer names the component that took it', async () => {
    const { a, mySource } = await drawn();
    mySource.onEdit((on) => mySource.setEditing(on));
    const wrapper = block(a);
    replace(mySource, TAG, '<Pier />');
    expect(wrapper.classList.contains('has-component')).toBe(false);
    (wrapper.querySelector('.mdx-edit') as HTMLButtonElement).click();
    expect(wrapper.classList.contains('is-editing')).toBe(true);
  });

  it('opens the source for a component that did not, as it always has', async () => {
    const { a, mySource } = await drawn();
    mySource.text();
    button(a).click();
    expect(block(a).classList.contains('is-editing')).toBe(true);
    expect(button(a).textContent).toBe('Done');
    button(a).click();
    expect(block(a).classList.contains('is-editing')).toBe(false);
    expect(button(a).textContent).toBe('Edit');
    // Given back, it opens the source again.
    mySource.onEdit(() => {})();
    button(a).click();
    expect(block(a).classList.contains('is-editing')).toBe(true);
  });
});

describe('the corner buttons while a component is edited', () => {
  for (const [vp, during] of [
    [PHONE, 'hidden'],
    [IPAD, 'visible'],
  ] as const) {
    it(`are ${during} at ${vp.width}px, and shown before and after`, async () => {
      setViewport(vp);
      open.push(installSheets('styles.css', 'doc.css'));
      const widget = document.createElement('claude-feedback-widget');
      document.body.appendChild(widget);
      const seen = () => styleOf(widget).visibility || 'visible';
      const { mySource } = await drawn();
      expect(seen()).toBe('visible');
      mySource.setEditing(true);
      expect(seen()).toBe(during);
      mySource.setEditing(false);
      expect(seen()).toBe('visible');
    });
  }
});
