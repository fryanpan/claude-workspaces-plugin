import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FakeSource,
  closeAll,
  endOf,
  mountOn,
  mountSource,
  press,
  shown,
  startOf,
  type,
} from './rich-text-harness.ts';

/**
 * The rich text editor beside other people and other parts of the page: what
 * arrives from elsewhere, whose undo a key press is, what a composition in
 * progress is spared, and the formatting menu.
 */

afterEach(() => {
  vi.useRealTimers();
  closeAll();
});

const TWO = 'Alice writes here.\n\nBob writes _there_.';

describe('a change from elsewhere', () => {
  it('shows at once and keeps the caret in its words', () => {
    const { source, editor } = mountOn(TWO);
    editor.commands.setTextSelection(endOf(editor, 'Bob writes'));
    source.elsewhere('Alice writes', 'Alice now writes');
    expect(shown(editor)).toEqual(['Alice now writes here.', 'Bob writes there.']);
    expect(editor.state.selection.from).toBe(endOf(editor, 'Bob writes'));
    expect(source.edits).toEqual([]);
  });

  it('keeps a selection in the very paragraph that changed', () => {
    const { source, editor } = mountOn(TWO);
    const from = startOf(editor, 'here');
    editor.commands.setTextSelection({ from, to: from + 4 });
    source.elsewhere('Alice writes', 'Alice still writes');
    const { selection, doc } = editor.state;
    expect(doc.textBetween(selection.from, selection.to)).toBe('here');
  });

  it('brings marks and new blocks along without moving the caret', () => {
    const { source, editor } = mountOn(TWO);
    editor.commands.setTextSelection(endOf(editor, 'Bob'));
    source.elsewhere('Bob writes', '## Harborlight\n\n- one\n\nBob **writes**');
    expect(editor.state.selection.from).toBe(endOf(editor, 'Bob'));
    editor.commands.setTextSelection(endOf(editor, 'Bob ') + 3);
    expect(editor.isActive('bold')).toBe(true);
    expect(shown(editor)).toEqual([
      'Alice writes here.',
      'Harborlight',
      'one',
      'Bob writes there.',
    ]);
  });

  it('loses nothing when two people type in turn, apart and in one paragraph', () => {
    const source = new FakeSource(TWO);
    const alice = mountSource(source, source.rangeOf(TWO));
    const bob = mountSource(source, source.rangeOf(TWO));
    type(alice.editor, ' now', endOf(alice.editor, 'Alice writes'));
    type(bob.editor, ' again', endOf(bob.editor, 'Bob writes'));
    type(alice.editor, ' indeed', endOf(alice.editor, 'here'));
    type(bob.editor, 'Dear ', startOf(bob.editor, 'Alice'));
    const want = 'Dear Alice writes now here indeed.\n\nBob writes again _there_.';
    expect(source.text()).toBe(want);
    expect(shown(alice.editor)).toEqual(shown(bob.editor));
  });

  it('leaves an empty line somebody just opened', () => {
    const { source, editor } = mountOn(TWO);
    editor.view.dom.focus();
    editor.commands.setTextSelection(endOf(editor, 'here.'));
    press(editor, 'Enter');
    source.elsewhere('Bob writes', 'Bob wrote');
    type(editor, 'And here.');
    expect(source.text()).toBe('Alice writes here.\n\nAnd here.\n\nBob wrote _there_.');
  });

  it('leaves the caret with its words when somebody splits the paragraph', () => {
    const { source, editor } = mountOn(TWO);
    editor.commands.setTextSelection(endOf(editor, 'Alice writes he'));
    source.elsewhere('Alice writes', 'Alice\n\nwrites');
    expect(shown(editor)[1]).toBe('writes here.');
    expect(editor.state.selection.from).toBe(endOf(editor, 'writes he'));
  });

  it('says when it cannot be shown, and stops saying so once it can', () => {
    const { source, editor, host } = mountOn(TWO);
    const status = host.querySelector<HTMLElement>('[role="status"]');
    source.elsewhere('Bob', 'Bob\ue900');
    expect(status?.hidden).toBe(false);
    expect(editor.isEditable).toBe(false);
    source.elsewhere('\ue900', '');
    expect(status?.hidden).toBe(true);
    expect(editor.isEditable).toBe(true);
  });

  it('outside the range changes nothing here', () => {
    const { source, editor, range } = mountOn(`[1] ${TWO}`, TWO);
    source.elsewhere('[1] ', 'Riverbend [10] ');
    type(editor, '!', endOf(editor, 'here'));
    expect(range.text()).toBe(TWO.replace('here', 'here!'));
    expect(source.text()).toBe(`Riverbend [10] ${range.text()}`);
  });
});

describe('letters being composed', () => {
  it('hold a change from elsewhere until the composition ends', async () => {
    vi.useFakeTimers();
    const { source, editor } = mountOn(TWO);
    const dom = editor.view.dom;
    editor.commands.setTextSelection(endOf(editor, 'Bob writes'));
    dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    expect(editor.view.composing).toBe(true);
    source.elsewhere('Alice writes', 'Alice reads');
    expect(shown(editor)[0]).toBe('Alice writes here.');
    // A letter composed meanwhile is written beside the change, not over it.
    editor.view.dispatch(editor.state.tr.insertText('é'));
    expect(source.text()).toBe('Alice reads here.\n\nBob writesé _there_.');
    expect(shown(editor)[0]).toBe('Alice writes here.');
    dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(200);
    expect(shown(editor)).toEqual(['Alice reads here.', 'Bob writesé there.']);
  });
});

describe('undo and redo', () => {
  it('are the source’s own, with the caret where the change was', () => {
    const { source, editor } = mountOn(TWO);
    const undo = vi.spyOn(source, 'undo');
    const redo = vi.spyOn(source, 'redo');
    type(editor, '!', endOf(editor, 'here'));
    editor.commands.setTextSelection(endOf(editor, 'Bob writes'));
    expect(press(editor, 'Mod-z')).toBe(true);
    expect(source.text()).toBe(TWO);
    expect(shown(editor)[0]).toBe('Alice writes here.');
    expect(editor.state.selection.from).toBe(endOf(editor, 'here'));
    expect(press(editor, 'Mod-Shift-z')).toBe(true);
    expect(shown(editor)[0]).toBe('Alice writes here!.');
    expect(undo).toHaveBeenCalledTimes(1);
    expect(redo).toHaveBeenCalledTimes(1);
  });

  it('are told which writes are typing, so a word is one step', () => {
    const { source, editor } = mountOn(TWO);
    type(editor, ' <now', endOf(editor, 'here'));
    const from = startOf(editor, 'Bob');
    editor
      .chain()
      .setTextSelection({ from, to: from + 3 })
      .toggleBold()
      .run();
    expect(source.typing).toEqual([...Array(source.edits.length - 1).fill(true), false]);
  });

  it('come from the browser’s own Undo too', () => {
    const { source, editor } = mountOn(TWO);
    type(editor, '!', endOf(editor, 'here'));
    const ev = new InputEvent('beforeinput', {
      inputType: 'historyUndo',
      bubbles: true,
      cancelable: true,
    });
    editor.view.dom.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(source.text()).toBe(TWO);
  });
});

describe('a source that takes no writes', () => {
  it('is read, not edited, and follows permission as it changes', () => {
    const source = new FakeSource(TWO);
    source.canWrite = false;
    const { editor } = mountSource(source, source.rangeOf(TWO));
    expect(editor.isEditable).toBe(false);
    source.canWrite = true;
    source.elsewhere('Bob', 'Alice');
    expect(editor.isEditable).toBe(true);
  });

  it('says why a write was refused and shows what the source still holds', () => {
    const { source, editor, host } = mountOn(TWO);
    source.refusal = 'This tag was deleted.';
    type(editor, '!', endOf(editor, 'here'));
    const status = host.querySelector<HTMLElement>('[role="status"]');
    expect(status?.textContent).toBe('This tag was deleted.');
    expect(status?.hidden).toBe(false);
    expect(shown(editor)[0]).toBe('Alice writes here.');
    source.refusal = null;
    type(editor, '?', endOf(editor, 'here'));
    expect(status?.hidden).toBe(true);
    expect(source.text()).toBe(TWO.replace('here', 'here?'));
  });
});

describe('the formatting menu', () => {
  const PAGE_BAR = `<div id="format-bar" class="format-bar is-collapsed">
    <button type="button" data-cmd="bold">B</button><button type="button" data-cmd="h2">H2</button>
    <button type="button" data-cmd="table">T</button>
    <span class="sep"></span><button type="button" data-cmd="width">W</button></div>`;

  it('is the page’s own, shown while the editor has focus, and formats this text', () => {
    document.body.innerHTML = PAGE_BAR;
    const { source, editor, handle } = mountOn(TWO);
    const bar = document.querySelector<HTMLElement>('.cw-rich-bar');
    expect(bar?.hidden).toBe(true);
    editor.emit('focus', { editor, event: new FocusEvent('focus'), transaction: editor.state.tr });
    expect(bar?.hidden).toBe(false);
    expect(bar?.querySelector('[data-cmd="width"]')).toBeNull();
    editor.commands.setTextSelection(endOf(editor, 'Bob'));
    bar?.querySelector<HTMLElement>('[data-cmd="h2"]')?.click();
    expect(source.text()).toBe('Alice writes here.\n\n## Bob writes _there_.');
    editor.emit('blur', { editor, event: new FocusEvent('blur'), transaction: editor.state.tr });
    expect(bar?.hidden).toBe(true);
    handle.destroy();
    expect(document.querySelector('.cw-rich-bar')).toBeNull();
    expect(document.querySelectorAll('#format-bar')).toHaveLength(1);
  });

  it('goes in the element a component names, one place for all its editors', () => {
    document.body.innerHTML = PAGE_BAR;
    const menuIn = document.body.appendChild(document.createElement('div'));
    const [one, two] = [mountOn(TWO, TWO, { menuIn }), mountOn(TWO, TWO, { menuIn })];
    const bars = [...menuIn.querySelectorAll<HTMLElement>('.cw-rich-bar')];
    expect(bars.map((b) => b.hidden)).toEqual([true, true]);
    expect(menuIn.childElementCount).toBe(1);
    const focus = (e: typeof one.editor, on: 'focus' | 'blur') =>
      e.emit(on, { editor: e, event: new FocusEvent(on), transaction: e.state.tr });
    focus(two.editor, 'focus');
    expect(bars.map((b) => b.hidden)).toEqual([true, false]);
    two.editor.commands.setTextSelection(endOf(two.editor, 'Bob'));
    bars[1]?.querySelector<HTMLElement>('[data-cmd="h2"]')?.click();
    expect(two.source.text()).toContain('## Bob writes');
    expect(one.source.text()).toBe(TWO);
    focus(two.editor, 'blur');
    expect(bars.map((b) => b.hidden)).toEqual([true, true]);
    one.handle.destroy();
    expect(menuIn.querySelectorAll('.cw-rich-bar')).toHaveLength(1);
    two.handle.destroy();
    expect(menuIn.childElementCount).toBe(0);
  });

  it('shows the placeholder in an empty range', () => {
    const { host } = mountOn('<Stop>\n\n</Stop>', '\n\n', { placeholder: 'Write here' });
    expect(host.querySelector('p')?.getAttribute('data-placeholder')).toBe('Write here');
  });
});
