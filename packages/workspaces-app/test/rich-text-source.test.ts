import { afterEach, describe, expect, it } from 'vitest';
import { closeAll, endOf, mountOn, press, shown, startOf, type } from './rich-text-harness.ts';

/**
 * What the rich text editor writes to a component's source: nothing until a
 * person changes something, then only what they changed, in a spelling both a
 * JSX compiler and an MDX reader take as the characters typed.
 */

afterEach(closeAll);

/** Every spelling an author may use that the editor would write differently. */
const AWKWARD = [
  '',
  '# A heading with _emphasis_ and __weight__',
  '',
  'Star *emphasis*, under _emphasis_, **weight** and __weight__, `code` and ~~gone~~.',
  'A second source line of the same paragraph,  ',
  'then a line after two spaces, and\\',
  'one after a backslash.',
  '',
  '* a star item',
  '* another, with “curly quotes” and ‘single’ ones',
  '    * nested four in',
  '',
  '    Not nested: 3 < 5, and &lt;b&gt; &amp; &rsquo; &nbsp; &#123;x&#125; &thinsp;.',
  '',
  '7. seventh',
  '8. eighth',
  '',
  'Escapes: \\< \\* \\_ \\[not a link\\](x) and 1\\. too, a [link](https://example.com/a_b?c=1&d=2).',
  '',
  '***',
  '',
  '| a | b |',
  '|:--|--:|',
  '| x \\| y | uno<br/>dos |',
  '',
  '```js',
  'const a = { b: 1 }; // <not a tag>',
  '```',
  '',
  '> quoted',
  '> twice',
  '',
  'Tags <b>stay</b>, {values} stay, {/* notes stay */} and <Note tone="calm">so do **these**</Note>.',
  '',
  '',
].join('\n');

describe('opening a range', () => {
  it('writes nothing when it is opened, focused and closed', () => {
    const { source, handle } = mountOn(AWKWARD);
    handle.focus();
    handle.destroy();
    expect(source.edits).toEqual([]);
    expect(source.text()).toBe(AWKWARD);
  });

  it('shows the characters, not their escapes', () => {
    const { editor } = mountOn('a \\* b &lt;c&gt; &#123;d&#125; &rsquo;e');
    expect(shown(editor)).toEqual(['a * b <c> {d} ’e']);
  });

  it('refuses a range it could not keep whole, with a reason', () => {
    expect(() => mountOn('a \ue900 b')).toThrow(/private-use/);
  });
});

describe('typing in one block', () => {
  it('changes that block by the letters typed and leaves the rest byte for byte', () => {
    const { source, editor } = mountOn(AWKWARD);
    type(editor, '!', endOf(editor, 'one after a backslash'));
    expect(source.text()).toBe(
      AWKWARD.replace('one after a backslash.', 'one after a backslash!.'),
    );
    expect(source.edits).toEqual([
      [{ from: AWKWARD.indexOf('backslash.') + 9, to: expect.any(Number), insert: '!' }],
    ]);
  });

  it('keeps the author’s spelling around it: underscores, entities, soft line breaks', () => {
    const md = 'An _old_ way\nof &rsquo;writing&rsquo; it\\*';
    const { source, editor } = mountOn(md);
    type(editor, 'er', endOf(editor, 'old'));
    type(editor, 's', endOf(editor, 'way'));
    expect(source.text()).toBe('An _older_ ways\nof &rsquo;writing&rsquo; it\\*');
  });

  it.each([
    ['a nested star item', 'nested four in', '    * nested four in', '    * nested four in!'],
    ['a list with its own numbers', 'eighth', '8. eighth', '8. eighth!'],
    ['a table cell', 'dos', 'uno<br/>dos |', 'uno<br/>dos! |'],
    ['a code block', 'const a', 'const a =', 'const a! ='],
    ['a quote', 'twice', '> twice', '> twice!'],
    ['a line with chips on it', 'stay, ', 'stay, {/*', 'stay, !{/*'],
  ])('writes one mark into %s', (_name, words, was, now) => {
    const { source, editor } = mountOn(AWKWARD);
    type(editor, '!', endOf(editor, words));
    expect(source.text()).toBe(AWKWARD.replace(was, now));
  });

  it('writes a new paragraph on Enter and nothing for the empty one before it', () => {
    const { source, editor } = mountOn('One.\n\nTwo.');
    editor.commands.setTextSelection(endOf(editor, 'One.'));
    press(editor, 'Enter');
    expect(source.edits).toEqual([]);
    type(editor, 'New.');
    expect(source.text()).toBe('One.\n\nNew.\n\nTwo.');
  });

  it('deletes a whole block with the blank line it stood in', () => {
    const { source, editor } = mountOn('One.\n\nTwo.\n\nThree.');
    const from = startOf(editor, 'Two.') - 1;
    editor.commands.deleteRange({ from, to: from + 'Two.'.length + 2 });
    expect(source.text()).toBe('One.\n\nThree.');
  });

  it('fills an empty range on a line of its own', () => {
    const { source, editor } = mountOn('<Stop>\n\n</Stop>', '\n\n');
    type(editor, 'Hello');
    expect(source.text()).toBe('<Stop>\nHello\n</Stop>');
  });
});

describe('characters that mean something in the source', () => {
  it('stores typed `<`, `{` and `}` as entities and shows them as typed', () => {
    const { source, editor } = mountOn('Say');
    type(editor, ' a < b {c}', endOf(editor, 'Say'));
    expect(source.text()).toBe('Say a &lt; b &#123;c&#125;');
    expect(shown(editor)).toEqual(['Say a < b {c}']);
  });

  it('leaves an unescaped one that was there until that very piece is edited', () => {
    const { source, editor } = mountOn('3 < 5 and more');
    type(editor, '!', endOf(editor, 'more'));
    expect(source.text()).toBe('3 < 5 and more!');
  });

  it('escapes a mark only when markdown would read it as one', () => {
    const { source, editor } = mountOn('Sum');
    type(editor, ': 2 * 3, a_b', endOf(editor, 'Sum'));
    expect(source.text()).toBe('Sum: 2 * 3, a_b');
    editor.commands.insertContent({ type: 'text', text: ' *so*' });
    expect(source.text()).not.toContain('*so*');
    expect(shown(editor)).toEqual(['Sum: 2 * 3, a_b *so*']);
    const again = mountOn(source.text());
    expect(shown(again.editor)).toEqual(['Sum: 2 * 3, a_b *so*']);
  });

  it('writes an ampersand as an entity only where it would start one', () => {
    const { source, editor } = mountOn('Salt');
    editor.commands.insertContentAt(endOf(editor, 'Salt'), { type: 'text', text: ' & sea &lt;' });
    expect(source.text()).toBe('Salt & sea &amp;lt;');
  });

  it('keeps a tag, an expression and a comment as chips nobody can type in', () => {
    const { source, editor, host } = mountOn('See <b>this</b>, {total} and {/* why */}.');
    const chips = [...host.querySelectorAll<HTMLElement>('.cw-source-chip')];
    expect(chips.map((c) => c.title)).toEqual(['<b>this</b>', '{total}', '{/* why */}']);
    expect(chips.every((c) => c.getAttribute('contenteditable') === 'false')).toBe(true);
    type(editor, 'Do ', startOf(editor, 'See'));
    expect(source.text()).toBe('Do See <b>this</b>, {total} and {/* why */}.');
  });

  it('takes no code from pasted HTML dressed as a chip', () => {
    const { source, editor } = mountOn('Here');
    editor.view.pasteHTML('<p>x<span data-cw-source="{steal()}">y</span></p>');
    expect(source.text()).not.toContain('{');
  });
});

describe('text MDX or JSX would read as something else', () => {
  it.each([
    [' -> b', 'Start -&gt; b'],
    [' <b> {c}', 'Start &lt;b&gt; &#123;c&#125;'],
  ])('stores typed `%s` so the component still builds', (typed, want) => {
    const { source, editor } = mountOn('Start');
    type(editor, typed, endOf(editor, 'Start'));
    expect(source.text()).toBe(want);
  });

  it.each([
    ['export prices fell', '&#101;xport prices fell'],
    ['import taxes', '&#105;mport taxes'],
    ['exports fell', 'exports fell'],
    ['+ x', '&#43; x'],
    ['1) x', '1&#41; x'],
    ['~~~ x', '~~&#126; x'],
    ['[Note]: x', '[Note]&#58; x'],
  ])('stores a paragraph typed as `%s` as those words', (typed, want) => {
    const { source, editor } = mountOn('Start');
    editor.commands.setTextSelection(endOf(editor, 'Start'));
    press(editor, 'Enter');
    if (/^[+~]/.test(typed)) editor.commands.insertContent({ type: 'text', text: typed });
    else type(editor, typed);
    expect(source.text()).toBe(`Start\n\n${want}`);
    expect(shown(editor)).toEqual(['Start', typed]);
  });

  it('escapes a raw `<` once the letters beside it change', () => {
    const { source, editor } = mountOn('if i < n then, 3 < 5');
    const at = endOf(editor, 'if i <');
    editor.commands.deleteRange({ from: at, to: at + 1 });
    expect(source.text()).toBe('if i &lt;n then, 3 < 5');
  });

  it('refuses a quote block, says why, and keeps the text', () => {
    const { source, editor, host } = mountOn('Start');
    editor.commands.toggleBlockquote();
    expect(source.text()).toBe('Start');
    expect(shown(editor)).toEqual(['Start']);
    expect(host.querySelector('[role="status"]')?.textContent).toContain('quote');
    editor.commands.setTextSelection(endOf(editor, 'Start'));
    press(editor, 'Enter');
    type(editor, '> 5 boats');
    expect(source.text()).toBe('Start\n\n&gt; 5 boats');
  });

  it('refuses a fence typed inside a code block, which would end it', () => {
    const md = '```\nx\n```\n\nNext.';
    const { source, editor } = mountOn(md);
    type(editor, '``', endOf(editor, 'x'));
    editor.commands.insertContentAt(endOf(editor, 'x``'), { type: 'text', text: '\n```' });
    expect(source.text()).toBe(md.replace('x', 'x``'));
    expect(shown(editor)).toEqual(['x``', 'Next.']);
  });

  it('stores no code from a pasted code block’s language or an image’s width', () => {
    const { source, editor } = mountOn('Start');
    editor.commands.insertContentAt(endOf(editor, 'Start') + 1, [
      {
        type: 'codeBlock',
        attrs: { language: '{steal()}' },
        content: [{ type: 'text', text: 'x' }],
      },
      { type: 'image', attrs: { src: 'https://example.com/a.png', alt: 'boat', width: 480 } },
    ]);
    expect(source.text()).toBe('Start\n\n```steal()\nx\n```\n\n![boat](https://example.com/a.png)');
  });
});

describe('a component whose text is indented', () => {
  const MD =
    '\n  First.\n\n  Second.\n\n  7. seventh\n     - inner\n  8. eighth\n\n  ```js\n  if (a) {\n    b();\n  }\n  ```\n';

  it('reads the blocks the indentation holds', () => {
    const { editor } = mountOn(MD);
    const types: string[] = [];
    editor.state.doc.forEach((n) => {
      if (n.textContent) types.push(n.type.name);
    });
    expect(types).toEqual(['paragraph', 'paragraph', 'orderedList', 'codeBlock']);
    expect(shown(editor).at(-1)).toBe('if (a) {\n  b();\n}');
  });

  it('starts every new line where the others start', () => {
    const { source, editor } = mountOn(MD);
    editor.commands.setTextSelection(endOf(editor, 'First.'));
    press(editor, 'Enter');
    type(editor, '- one');
    press(editor, 'Enter');
    type(editor, 'two');
    expect(source.text()).toBe(MD.replace('First.\n', 'First.\n\n  - one\n  - two\n'));
    editor.commands.setTextSelection(endOf(editor, 'inner'));
    press(editor, 'Enter');
    type(editor, 'outer');
    editor.commands.setTextSelection(endOf(editor, 'eighth'));
    press(editor, 'Enter');
    type(editor, 'ninth');
    expect(source.text()).toContain(
      '\n  7. seventh\n     - inner\n     - outer\n  8. eighth\n  9. ninth\n\n',
    );
    editor.commands.setTextSelection(endOf(editor, 'b();'));
    press(editor, 'Enter');
    type(editor, 'c');
    // The code's bare braces are escaped with it: they would run as code.
    expect(source.text()).toMatch(
      /\n {2}if \(a\) &#123;\n {4}b\(\);\n {2}\s*c\n {2}&#125;\n {2}```\n$/,
    );
  });

  it('knows the indentation of a range that starts after it', () => {
    const { source, editor } = mountOn('<Stop>\n  First.\n</Stop>', 'First.');
    editor.commands.setTextSelection(endOf(editor, 'First.'));
    press(editor, 'Enter');
    type(editor, 'Next.');
    expect(source.text()).toBe('<Stop>\n  First.\n\n  Next.\n</Stop>');
  });
});

describe('the doc’s own editing', () => {
  it('formats as you type, from the same input rules', () => {
    const { source, editor } = mountOn('Start');
    editor.commands.setTextSelection(endOf(editor, 'Start'));
    press(editor, 'Enter');
    type(editor, '## Harborlight');
    press(editor, 'Enter');
    type(editor, '- one');
    press(editor, 'Enter');
    type(editor, 'two **big** $x_1$');
    expect(source.text()).toBe('Start\n\n## Harborlight\n\n- one\n- two **big** $x_1$');
  });

  it('keeps the author’s emphasis mark while words are typed in it', () => {
    const { source, editor } = mountOn('It is _quiet_.');
    type(editor, 'er now', endOf(editor, 'quiet'));
    expect(source.text()).toBe('It is _quieter now_.');
    expect(shown(editor)).toEqual(['It is quieter now.']);
  });

  it('numbers a new item after the one before it', () => {
    const { source, editor } = mountOn('7. seven\n8. nine');
    editor.commands.setTextSelection(endOf(editor, 'seven'));
    press(editor, 'Enter');
    type(editor, 'eight');
    expect(source.text()).toBe('7. seven\n8. eight\n9. nine');
  });

  it('indents a list item with Tab', () => {
    const { source, editor } = mountOn('- one\n- two');
    editor.commands.setTextSelection(endOf(editor, 'two'));
    press(editor, 'Tab');
    expect(source.text()).toBe('- one\n  - two');
  });

  it('bolds a word by writing only the marks', () => {
    const { source, editor } = mountOn('A plain _line_.');
    const from = startOf(editor, 'plain');
    editor
      .chain()
      .setTextSelection({ from, to: from + 5 })
      .toggleBold()
      .run();
    expect(source.text()).toBe('A **plain** _line_.');
  });
});

describe('a range inside a line', () => {
  const LINE = '[1] The first box.  [2] The second box.\n\nNext.';

  it('writes only between its ends', () => {
    const { source, editor } = mountOn(LINE, 'The first box.');
    type(editor, ' More.', endOf(editor, 'box.'));
    expect(source.text()).toBe('[1] The first box. More.  [2] The second box.\n\nNext.');
  });

  it('holds a second paragraph after Enter', () => {
    const { source, editor, range } = mountOn(LINE, 'The first box.');
    editor.commands.setTextSelection(endOf(editor, 'The first'));
    press(editor, 'Enter');
    expect(range.text()).toBe('The first\n\nbox.');
    expect(source.text()).toBe('[1] The first\n\nbox.  [2] The second box.\n\nNext.');
  });

  it('gives a list lines of its own', () => {
    const { source, editor } = mountOn(LINE, 'The first box.');
    editor.commands.setTextSelection(endOf(editor, 'The'));
    editor.commands.toggleBulletList();
    expect(source.text()).toBe('[1] \n\n- The first box.\n\n  [2] The second box.\n\nNext.');
  });
});

describe('a comment item', () => {
  const COMMENT = '{/* show\n1. Zoom to **Riverbend** now\n2. Hide it\n*/}';
  const open = () => mountOn(COMMENT, 'Zoom to **Riverbend** now', { inComment: true });

  it('adds an indented line to the item on Enter and on Shift-Enter', () => {
    const { source, editor } = open();
    editor.commands.setTextSelection(endOf(editor, 'now'));
    press(editor, 'Enter');
    type(editor, 'Then wait');
    press(editor, 'Shift-Enter');
    type(editor, 'And go');
    expect(source.text()).toBe(
      '{/* show\n1. Zoom to **Riverbend** now\n   Then wait\n   And go\n2. Hide it\n*/}',
    );
    expect(shown(editor)).toEqual(['Zoom to Riverbend now', 'Then wait', 'And go']);
  });

  it('reads the lines back as lines, and edits one alone', () => {
    const md = COMMENT.replace('now', 'now\n   then _wait_');
    const { source, editor } = mountOn(md, 'Zoom to **Riverbend** now\n   then _wait_', {
      inComment: true,
    });
    expect(shown(editor)).toEqual(['Zoom to Riverbend now', 'then wait']);
    type(editor, 's', endOf(editor, 'wait'));
    expect(source.text()).toBe(md.replace('_wait_', '_waits_'));
  });

  it('escapes only what would end the comment', () => {
    const { source, editor } = open();
    type(editor, ' a < b {c} & */ d', endOf(editor, 'now'));
    expect(source.text()).toContain('a < b {c} & *\\/ d');
    expect(source.text().match(/\*\//g)).toHaveLength(1);
    expect(shown(editor)[0]).toContain('& */ d');
  });
});
