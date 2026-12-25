import type { Editor } from '@tiptap/core';
import { afterEach, describe, expect, it } from 'vitest';
import { applyChanges, rebase } from '../src/rich-text/diff.ts';
import { Chips, mask } from '../src/rich-text/source-codec.ts';
import { BUILD_TIMEOUT_MS, buildText } from './rich-text-build.ts';
import { closeAll, endOf, mountOn, press, shown, startOf, type } from './rich-text-harness.ts';

/**
 * Text that core's markdown reader and an MDX reader take differently. The
 * read-back before a write uses core's, so these name the exact source: what
 * CommonMark or MDX would read as a list, a rule, a link definition or module
 * code is written so that it cannot.
 */

afterEach(closeAll);

const caret = (e: Editor, at: number) => e.commands.setTextSelection(at);
const newBlock = (e: Editor, text: string) => {
  caret(e, endOf(e, 'Start'));
  press(e, 'Enter');
  e.commands.insertContent({ type: 'text', text });
};
const status = (host: HTMLElement) => host.querySelector<HTMLElement>('[role="status"]');

describe('a mark that comes to stand at the start of a line', () => {
  it.each([
    ['-----', '&#45;----'],
    ['_ _ _', '&#95; _ _'],
    ['#', '&#35;'],
    ['-', '&#45;'],
    ['7.', '7&#46;'],
  ])('is only itself in a paragraph of `%s`', (typed, want) => {
    const { source, editor } = mountOn('Start');
    newBlock(editor, typed);
    expect(source.text()).toBe(`Start\n\n${want}`);
    expect(shown(editor)).toEqual(['Start', typed]);
  });

  it('after the words before it are deleted', () => {
    const { source, editor } = mountOn('a + b');
    editor.commands.deleteRange({ from: startOf(editor, 'a'), to: startOf(editor, '+') });
    expect(source.text()).toBe('&#43; b');
  });

  it('on a further line of the source, which the editor shows as one', () => {
    const { source, editor } = mountOn('Fuel\nb + crew');
    editor.commands.deleteRange({ from: startOf(editor, 'b +'), to: startOf(editor, '+') });
    expect(source.text()).toBe('Fuel\n&#43; crew');
  });

  it('after a split before `1)`', () => {
    const { source, editor } = mountOn('Fuel 1) crew');
    caret(editor, startOf(editor, '1)'));
    press(editor, 'Enter');
    expect(source.text()).toBe('Fuel\n\n1&#41; crew');
  });

  it.each([
    ['its closing bracket', '[Note: see', '[Note', ']'],
    ['its opening bracket', 'Note]: see', '', '['],
  ])('when a link definition gets %s', (_name, md, after, typed) => {
    const { source, editor } = mountOn(md);
    type(editor, typed, after ? endOf(editor, after) : startOf(editor, 'Note'));
    expect(source.text()).toBe('[Note]&#58; see');
  });

  it('when a link definition’s name goes on over a line of the source', () => {
    const { source, editor } = mountOn('[Note\nthat] see');
    type(editor, ':', endOf(editor, 'that]'));
    expect(source.text()).toBe('[Note\nthat]&#58; see');
  });

  it('after a line break, where dashes make a heading', () => {
    const { source, editor } = mountOn('Start');
    caret(editor, endOf(editor, 'Start'));
    press(editor, 'Shift-Enter');
    editor.commands.insertContent({ type: 'text', text: '--' });
    expect(source.text()).toBe('Start\\\n&#45;-');
  });

  it('but the author’s own stays as written', () => {
    const { source, editor } = mountOn('\\+ crew\n\n7&#46; and');
    type(editor, '!', endOf(editor, 'crew'));
    type(editor, '!', endOf(editor, 'and'));
    expect(source.text()).toBe('\\+ crew!\n\n7&#46; and!');
  });
});

describe('the author’s spelling', () => {
  it('keeps a list numbered 1, 1, 1', () => {
    const { source, editor } = mountOn('1. a1\n1. b1\n1. c1');
    caret(editor, endOf(editor, 'a1'));
    press(editor, 'Enter');
    type(editor, 'new');
    expect(source.text()).toBe('1. a1\n1. new\n1. b1\n1. c1');
  });

  it('counts on in a list of one item beside another such list', () => {
    const { source, editor } = mountOn('- a1\n  1. x1\n- b1\n  1. y1');
    caret(editor, endOf(editor, 'x1'));
    press(editor, 'Enter');
    type(editor, 'new');
    expect(source.text()).toBe('- a1\n  1. x1\n  2. new\n- b1\n  1. y1');
  });

  it('takes numbered lines of code for code', () => {
    const { source, editor } = mountOn('```js {1,3}\n1. {a} x\n1. {b} x\n```');
    editor.commands.insertContentAt(endOf(editor, '{b} x'), { type: 'text', text: '\n2. c' });
    expect(source.text()).toBe('```js {1,3}\n1. {a} x\n1. {b} x\n2. c\n```');
  });

  it('takes two line breaks in a table cell', () => {
    const { source, editor } = mountOn('| a | b |\n| --- | --- |\n| zed | y |');
    caret(editor, endOf(editor, 'zed'));
    press(editor, 'Shift-Enter');
    press(editor, 'Shift-Enter');
    type(editor, 'two');
    expect(source.text()).toBe('| a | b |\n| --- | --- |\n| zed<br/><br/>two | y |');
  });

  it('is kept around letters that would complete an entity', () => {
    const md = 'It&rsquo;s __so__ \\[x\\] a &';
    const { source, editor } = mountOn(md);
    type(editor, 'lt;', endOf(editor, 'a &'));
    expect(source.text()).toBe(`${md}lt&#59;`);
    expect(shown(mountOn(source.text()).editor)).toEqual(shown(editor));
  });

  it('keeps an address with brackets one address', () => {
    const { source, editor } = mountOn('See Foo');
    editor.commands.setTextSelection({ from: startOf(editor, 'Foo'), to: endOf(editor, 'Foo') });
    editor.commands.setLink({ href: 'https://example.com/wiki/Foo_(bar)' });
    expect(source.text()).toBe('See [Foo](https://example.com/wiki/Foo_%28bar%29)');
  });

  it.each([
    ['inside the braces', '{x', 'y', 'see `&#123;xy&#125;` ok'],
    ['after them', '{x}', '!', 'see `&#123;x&#125;!` ok'],
  ])(
    'escapes both braces of code when one is typed beside, %s',
    (_name, after, typed, want) => {
      const { source, editor } = mountOn('see `{x}` ok');
      type(editor, typed, endOf(editor, after));
      expect(source.text()).toBe(want);
      expect(buildText(source.text()).error).toBe('');
    },
    BUILD_TIMEOUT_MS,
  );

  it('shows a picture that has a width, and keeps the width', () => {
    const md = '![boat](https://example.com/a.png){width=480}\n\nHere';
    const { source, editor, host } = mountOn(md);
    type(editor, '!', endOf(editor, 'Here'));
    expect(source.text()).toBe(`${md}!`);
    expect(shown(editor)).toEqual(['Here!']);
    const widths: unknown[] = [];
    editor.state.doc.forEach((n) => {
      if (n.type.name === 'image') widths.push(Number(n.attrs.width));
    });
    expect(widths).toEqual([480]);
    expect(host.querySelector('.cw-source-chip')).toBeNull();
  });
});

describe('code pasted under a name core writes without a fence', () => {
  const paste = (language: string, text: string) => {
    const m = mountOn('Here');
    m.editor.commands.insertContentAt(endOf(m.editor, 'Here') + 1, {
      type: 'codeBlock',
      attrs: { language },
      content: [{ type: 'text', text }],
    });
    return m;
  };

  it.each(['mdx-flow', 'yaml-frontmatter'])('is stored in a plain fence: %s', (language) => {
    const { source } = paste(language, 'export const a = steal()');
    expect(source.text()).toBe('Here\n\n```\nexport const a = steal()\n```');
  });

  it.each([
    ['without its dollars', 'import "https://example.com/a.js"'],
    ['with module code inside', '$$\nx\n\nexport const a = steal()\n$$'],
  ])('is refused as an equation %s', (_name, text) => {
    const { source, editor, host } = paste('math-display', text);
    expect(source.text()).toBe('Here');
    expect(shown(editor)).toEqual(['Here']);
    expect(status(host)?.hidden).toBe(false);
  });

  it('keeps only a plain language name', () => {
    expect(paste('c++', 'x').source.text()).toBe('Here\n\n```c++\nx\n```');
    expect(paste('{steal()}', 'x').source.text()).toBe('Here\n\n```\nx\n```');
  });
});

describe('what no source holds', () => {
  it('is not offered: underline, and a line break in a heading', () => {
    const { source, editor } = mountOn('## Say it');
    const was = editor.getJSON();
    editor.commands.setTextSelection({ from: startOf(editor, 'it'), to: endOf(editor, 'it') });
    expect(press(editor, 'Mod-u')).toBe(true);
    caret(editor, endOf(editor, 'Say'));
    expect(press(editor, 'Shift-Enter')).toBe(true);
    expect(editor.getJSON()).toEqual(was);
    expect(source.edits).toEqual([]);
  });

  it.each<[string, string, (e: Editor) => void]>([
    [
      'a backtick inside code',
      'See `ab` _so_',
      (e) => e.commands.insertContentAt(endOf(e, 'a'), '`'),
    ],
    [
      'a table inside a list item',
      '- one\n- two',
      (e) => {
        caret(e, endOf(e, 'one'));
        e.commands.insertTable({ rows: 2, cols: 2 });
      },
    ],
    [
      'a picture inside a list item',
      '- one\n- two',
      (e) =>
        e.commands.insertContentAt(endOf(e, 'one') + 1, {
          type: 'image',
          attrs: { src: 'https://example.com/a.png', alt: 'boat' },
        }),
    ],
    [
      'merged cells',
      'Here',
      (e) =>
        e.view.pasteHTML(
          '<table><tr><th colspan="2">a</th></tr><tr><td>b</td><td>c</td></tr></table>',
        ),
    ],
  ])('is refused with a reason: %s', (_name, md, change) => {
    const { source, editor, host } = mountOn(md);
    const was = shown(editor);
    change(editor);
    expect(source.text()).toBe(md);
    expect(shown(editor)).toEqual(was);
    expect(status(host)?.hidden).toBe(false);
  });

  it('shows a pasted table’s first row as the headings it is stored as', () => {
    const { source, editor, host } = mountOn('Here');
    caret(editor, endOf(editor, 'Here'));
    press(editor, 'Enter');
    editor.view.pasteHTML(
      '<table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table>',
    );
    expect(source.text()).toBe('Here\n\n| a | b |\n| --- | --- |\n| c | d |');
    expect([...host.querySelectorAll('th')].map((c) => c.textContent)).toEqual(['a', 'b']);
  });

  it('is no entity with many zeros', () => {
    const { source, editor } = mountOn('Start');
    editor.commands.insertContentAt(endOf(editor, 'Start'), {
      type: 'text',
      text: ' &#00000123;',
    });
    expect(source.text()).toBe('Start &amp;#00000123;');
  });
});

describe('a long session', () => {
  it('never runs out of marks for tags that are gone', () => {
    const chips = new Chips();
    for (let n = 0; n < 4000; n++) {
      const { text } = mask(`A <b>${n}</b> tag`, chips, 'text', '');
      const chip = [...text].find((ch) => chips.rawOf(ch) !== null) ?? '';
      expect(chips.rawOf(chip)).toBe(`<b>${n}</b>`);
    }
    expect(chips.has('<b>3999</b>')).toBe(true);
    const many = Array.from({ length: 2000 }, (_, n) => `<b>${n}</b>`).join(' ');
    expect(() => mask(many, chips, 'text', '')).toThrow(/too many/);
  });
});

describe('words two people replace at once', () => {
  const base = 'one two three';
  const mine = [{ from: 4, to: 7, insert: '2' }];

  it.each([
    ['inside them', { from: 5, to: 5, insert: 'X' }, 'one X2 three'],
    ['all of them', { from: 4, to: 7, insert: 'deux' }, 'one deux2 three'],
    ['their start', { from: 4, to: 5, insert: 'BIG T' }, 'one BIG T2 three'],
    ['their end', { from: 6, to: 7, insert: 'XY' }, 'one XY2 three'],
    ['past their start', { from: 2, to: 5, insert: 'Z' }, 'onZ2 three'],
    ['past their end', { from: 5, to: 9, insert: 'Z' }, 'one 2Zhree'],
    ['far around them', { from: 0, to: 13, insert: 'all' }, 'all2'],
  ])('keep what each wrote, whoever is moved past the other: %s', (_name, change, want) => {
    const theirs = [change];
    expect(applyChanges(applyChanges(base, theirs), rebase(mine, theirs))).toBe(want);
    expect(applyChanges(applyChanges(base, mine), rebase(theirs, mine, -1))).toBe(want);
  });
});
