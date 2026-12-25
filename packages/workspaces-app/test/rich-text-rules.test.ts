import type { Editor } from '@tiptap/core';
import { afterEach, describe, expect, it } from 'vitest';
import { BUILD_TIMEOUT_MS, buildText } from './rich-text-build.ts';
import { closeAll, endOf, mountOn, press, shown, startOf, type } from './rich-text-harness.ts';

/**
 * The three rules a component's source is written by, on input that is easy
 * to get wrong: nothing typed becomes code, the author's spelling outside the
 * edit stays, and nothing is on screen that the source does not hold.
 */

afterEach(closeAll);

const caret = (e: Editor, after: string) => e.commands.setTextSelection(endOf(e, after));
const newLine = (e: Editor, after: string, text: string) => {
  caret(e, after);
  press(e, 'Enter');
  type(e, text);
};
const status = (host: HTMLElement) => host.querySelector<HTMLElement>('[role="status"]');

describe('typing where the author left braces bare', () => {
  it.each([
    ['math', 'Let $x_{a+b}$ be.', 'x_{a', 'Let $x_&#123;a+steal()+b&#125;$ be.'],
    ['inline code', 'See `{x + 1}` ok.', '{x', 'See `&#123;x+steal() + 1&#125;` ok.'],
    [
      'a string in an expression',
      'A {"}" + wide && <b>don\'t</b>} end.',
      'wide',
      'A &#123;"&#125;" + wide+steal() && <b>don\'t</b>&#125; end.',
    ],
    ['a fence', '```js\nif (a) { b }\n```', '{ b', '```js\nif (a) &#123; b+steal() &#125;\n```'],
    [
      'an expression the editor shows as words',
      "A {wide && <b>don't go</b>} end.",
      'wide',
      "A &#123;wide+steal() && <b>don't go</b>&#125; end.",
    ],
  ])(
    'stores no code in %s',
    (_name, md, after, want) => {
      const { source, editor } = mountOn(md);
      type(editor, '+steal()', endOf(editor, after));
      expect(source.text()).toBe(want);
      const built = buildText(source.text());
      expect(built.error).toBe('');
      expect(built.stolen).toBe(false);
    },
    BUILD_TIMEOUT_MS,
  );

  it('holds a tag that closes outside the range as a chip', () => {
    const { source, editor, host } = mountOn('[1] A <b>bold [2] more</b>.', 'A <b>bold');
    expect(host.querySelector<HTMLElement>('.cw-source-chip')?.title).toBe('<b>');
    type(editor, 'er', endOf(editor, 'bold'));
    expect(source.text()).toBe('[1] A <b>bolder [2] more</b>.');
  });
});

describe('the author’s spelling around an edit', () => {
  it('keeps the padding of a wide table', () => {
    const row = (n: number, note = '') =>
      `| row ${String(n).padEnd(4)} | It&rsquo;s __${n}__${note.padEnd(50)} |`;
    const table = (note: string) =>
      [
        `| a        | ${'b'.padEnd(62)} |`,
        `|:---------|${'-'.repeat(63)}:|`,
        ...Array.from({ length: 24 }, (_, n) => row(n, n === 12 ? note : '')),
      ].join('\n');
    const { source, editor } = mountOn(table(' here'));
    type(editor, '!', endOf(editor, ' here'));
    expect(source.text()).toBe(table(' here').replace(' here', ' here!'));
  });

  it.each([
    [
      'three levels, four spaces each',
      '- one\n    - deep\n        - deeper&rsquo;s',
      'deeper’s',
      '\n        - new',
    ],
    ['a starred level under a star', '* one\n    * deep\n* two', 'deep', '\n    * new'],
    ['a list indented among flush text', 'Flush.\n\n  * a1\n  * b1\n\nFlush.', 'a1', '\n  * new'],
  ])('puts a new item where its neighbours are: %s', (_name, md, after, added) => {
    const { source, editor } = mountOn(md);
    newLine(editor, after, 'new');
    const line = after.replace('’', '&rsquo;');
    expect(source.text()).toBe(md.replace(line, () => line + added));
  });

  it('escapes only the character that would complete a link', () => {
    const md = 'It&rsquo;s __so__ snake_case\nand on';
    const { source, editor } = mountOn(md);
    type(editor, ' [a](b) x', endOf(editor, 'and on'));
    expect(source.text()).toBe(`${md} [a](b&#41; x`);
    expect(shown(editor)).toEqual(['It’s so snake_case and on [a](b) x']);
  });

  it('keeps an empty heading beside a new paragraph', () => {
    const { source, editor } = mountOn('One.\n\n##\n');
    newLine(editor, 'One.', 'Two.');
    expect(source.text()).toBe('One.\n\nTwo.\n\n##\n');
  });

  it('uses the file’s line break in a range that has none', () => {
    const { source, editor } = mountOn('<S>\r\nOne.\r\n</S>', 'One.');
    newLine(editor, 'One.', 'Two.');
    expect(source.text()).toBe('<S>\r\nOne.\r\n\r\nTwo.\r\n</S>');
  });

  it('escapes a mark that a split puts at the start of a line', () => {
    const { source, editor } = mountOn('Fuel + crew');
    editor.commands.setTextSelection(startOf(editor, '+'));
    press(editor, 'Enter');
    expect(source.text()).toBe('Fuel\n\n&#43; crew');
  });

  it('writes a link’s brackets and backslashes so MDX reads one address', () => {
    const { source, editor } = mountOn('See this');
    editor.commands.setTextSelection({ from: startOf(editor, 'this'), to: endOf(editor, 'this') });
    editor.commands.setLink({ href: 'https://example.com/a_(b)\\c' });
    expect(source.text()).toBe('See [this](https://example.com/a_%28b%29%5Cc)');
  });
});

describe('what the editor shows and the source holds', () => {
  const TABLE = '| a | b |\n| --- | --- |\n| zed | y |';

  it.each(['# ', '- ', '1. ', '``` '])('keeps `%s` as typed in a table cell', (typed) => {
    const { source, editor } = mountOn(TABLE);
    type(editor, typed, startOf(editor, 'zed'));
    expect(shown(editor)).toEqual([`ab${typed}zedy`]);
    const again = mountOn(source.text());
    expect(shown(again.editor)).toEqual([`ab${typed}zedy`]);
  });

  it('takes no picture in a table cell, and says so', () => {
    const { source, editor, host } = mountOn(TABLE);
    editor.commands.insertContentAt(endOf(editor, 'zed'), {
      type: 'image',
      attrs: { src: 'https://example.com/a.png' },
    });
    expect(source.text()).toBe(TABLE);
    expect(host.querySelector('img')).toBeNull();
    expect(status(host)?.textContent).toContain('table cell');
  });

  it('stores code pasted as a component block as code', () => {
    const { source, editor } = mountOn('Here');
    editor.commands.insertContentAt(endOf(editor, 'Here') + 1, {
      type: 'codeBlock',
      attrs: { language: 'mdx-flow' },
      content: [{ type: 'text', text: '**x** y' }],
    });
    expect(source.text()).toBe('Here\n\n```\n**x** y\n```');
  });

  it('refuses an equation without its dollars', () => {
    const md = 'A\n\n$$\nx\n$$';
    const { source, editor, host } = mountOn(md);
    const from = startOf(editor, '$$');
    editor.commands.insertContentAt({ from, to: from + '$$\nx\n$$'.length }, 'abc');
    expect(source.text()).toBe(md);
    expect(status(host)?.hidden).toBe(false);
  });

  it('drops what no source holds: underline and private-use characters', () => {
    const { source, editor, host } = mountOn('Say it');
    editor.commands.setTextSelection({ from: startOf(editor, 'it'), to: endOf(editor, 'it') });
    editor.commands.toggleUnderline();
    expect(host.querySelector('.ProseMirror u')).toBeNull();
    editor.view.dispatch(editor.state.tr.insertText('\ue900!', endOf(editor, 'it')));
    expect(shown(editor)).toEqual(['Say it!']);
    expect(source.text()).toBe('Say it!');
  });

  it('reads each cell of a row by itself', () => {
    const md = '| a | b | c |\n| --- | --- | --- |\n| $5 | a&nbsp;b | US$ |';
    const { source, editor } = mountOn(md);
    expect(shown(editor)).toEqual(['abc$5a\u00a0bUS$']);
    type(editor, '!', endOf(editor, 'US$'));
    expect(source.text()).toBe(md.replace('US$', 'US$!'));
  });
});

describe('typing in a comment’s item', () => {
  const item = (b: string) => `{/* show\n1. ${b}\n2. Hide it\n*/}`;

  it.each([
    ['a slash after bold', ' **north**/south', ' **north**\\/south'],
    ['TeX with a backslash', ' $a\\,b$ so', ' $a\\,b$ so'],
  ])(
    'stores %s',
    (_name, typed, want) => {
      const { source, editor } = mountOn(item('Zoom in'), 'Zoom in', { inComment: true });
      type(editor, typed, endOf(editor, 'in'));
      expect(source.text()).toBe(item(`Zoom in${want}`));
      expect(buildText(source.text()).error).toBe('');
      const again = mountOn(source.text(), `Zoom in${want}`, { inComment: true });
      expect(again.editor.getJSON()).toEqual(editor.getJSON());
    },
    BUILD_TIMEOUT_MS,
  );

  it('stores an equation of its own', () => {
    const { source, editor } = mountOn(item('Zoom in'), 'Zoom in', { inComment: true });
    newLine(editor, 'in', '$$ x');
    expect(source.text()).toBe(item('Zoom in\n   $$\n   x\n   $$'));
  });
});
