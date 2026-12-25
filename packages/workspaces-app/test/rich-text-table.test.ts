import type { Editor } from '@tiptap/core';
import { afterEach, describe, expect, it } from 'vitest';
import { BUILD_TIMEOUT_MS, buildText } from './rich-text-build.ts';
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
 * Many small sources, each with one edit. The whole source after it is
 * compared, so a byte changed outside the edited block fails; then the source
 * is built, and opened again to see that it reads as the editor shows it.
 */

afterEach(closeAll);

interface Case {
  name: string;
  block: string;
  edit(editor: Editor): void;
  /** The block afterwards. */
  want: string;
  /** False when the block's own bare `<`, `>` or `{` already stops the build. */
  builds?: false;
}

const typing = (text: string, after: string) => (e: Editor) => type(e, text, endOf(e, after));
const caret = (e: Editor, after: string) => e.commands.setTextSelection(endOf(e, after));
const select = (e: Editor, text: string) =>
  e.commands.setTextSelection({ from: startOf(e, text), to: endOf(e, text) });

const CASES: Case[] = [
  {
    name: 'words beside emphasis',
    block: 'A _plain_ line.',
    edit: typing(' more', 'line'),
    want: 'A _plain_ line more.',
  },
  {
    name: 'words over two source lines',
    block: 'One line\nand __two__.',
    edit: typing('!', 'two'),
    want: 'One line\nand __two!__.',
  },
  {
    name: 'a paragraph split in two',
    block: 'One _line_ and pair.',
    edit: (e) => {
      e.commands.setTextSelection(startOf(e, 'pair'));
      press(e, 'Enter');
    },
    want: 'One _line_ and\n\npair.',
  },
  {
    name: 'a new item in a starred list',
    block: '* one\n* two',
    edit: (e) => {
      caret(e, 'one');
      press(e, 'Enter');
      type(e, 'new');
    },
    want: '* one\n* new\n* two',
  },
  {
    name: 'a nested item',
    block: '- one\n    - _deep_ in\n- two',
    edit: typing('side', ' in'),
    want: '- one\n    - _deep_ inside\n- two',
  },
  {
    name: 'a numbered list that starts at 7',
    block: '7. seven\n8. eight',
    edit: typing('h', 'eight'),
    want: '7. seven\n8. eighth',
  },
  {
    name: 'a paragraph opened between two items',
    block: '- one\n- two',
    edit: (e) => {
      caret(e, 'one');
      press(e, 'Enter');
      press(e, 'Enter');
      type(e, 'Between');
    },
    want: '- one\n\nBetween\n\n- two',
  },
  {
    name: 'an item moved in with Tab',
    block: '- one\n- two',
    edit: (e) => {
      caret(e, 'two');
      press(e, 'Tab');
    },
    want: '- one\n  - two',
  },
  {
    name: 'a heading',
    block: '## River*bend*',
    edit: (e) => type(e, 'The ', startOf(e, 'River')),
    want: '## The River*bend*',
  },
  {
    name: 'a paragraph made a heading',
    block: 'Turn _me_.',
    edit: (e) => {
      caret(e, 'me');
      e.commands.toggleHeading({ level: 2 });
    },
    want: '## Turn _me_.',
  },
  {
    name: 'a paragraph made a numbered list',
    block: 'Turn _me_.',
    edit: (e) => {
      caret(e, 'me');
      e.commands.toggleOrderedList();
    },
    want: '1. Turn _me_.',
  },
  {
    name: 'a paragraph made code',
    block: 'Turn me.',
    edit: (e) => {
      caret(e, 'me');
      e.commands.toggleCodeBlock();
    },
    want: '```\nTurn me.\n```',
  },
  {
    name: 'code',
    block: '```js\nlet a;\n  let b;\n```',
    edit: typing(' // <x> {y}', 'let a;'),
    want: '```js\nlet a; // &lt;x&gt; &#123;y&#125;\n  let b;\n```',
  },
  {
    name: 'code holding bare braces, after a language with notes',
    block: '```js {1,3}\nconst a = { b: 1 };\n```',
    edit: typing(' // x', '};'),
    want: '```js {1,3}\nconst a = { b: 1 }; // x\n```',
    builds: false,
  },
  {
    name: 'a quote that was there',
    block: '> quoted\n> _twice_ so',
    edit: typing('!', 'so'),
    want: '> quoted\n> _twice_ so!',
    builds: false,
  },
  {
    name: 'a table cell',
    block: '| a | b |\n|:--|--:|\n| x \\| y | uno<br/>dos |',
    edit: typing('!', 'x | y'),
    want: '| a | b |\n|:--|--:|\n| x \\| y! | uno<br/>dos |',
  },
  {
    name: 'a bar in a table cell’s code',
    block: '| a | b |\n| --- | --- |\n| `xy` | _z_ |',
    edit: typing('|', 'x'),
    want: '| a | b |\n| --- | --- |\n| `x\\|y` | _z_ |',
  },
  {
    name: 'inline code',
    block: 'Run `go on` _now_.',
    edit: typing('<{', 'go'),
    want: 'Run `go&lt;&#123; on` _now_.',
  },
  {
    name: 'beside a link with a title',
    block: 'See [the map](https://example.com/a_b "Town map") now.',
    edit: typing(' or later', 'now'),
    want: 'See [the map](https://example.com/a_b "Town map") now or later.',
  },
  {
    name: 'in a link with a title',
    block: 'See [the map](https://example.com/a_b "Town map") now.',
    edit: typing(' big', 'the'),
    want: 'See [the big map](https://example.com/a_b "Town map") now.',
  },
  {
    name: 'a paragraph with a link made a list',
    block: 'See [the map](https://example.com/a_b "Town map") _now_.',
    edit: (e) => {
      caret(e, 'See');
      e.commands.toggleBulletList();
    },
    want: '- See [the map](https://example.com/a_b "Town map") _now_.',
  },
  {
    name: 'beside a bare `<` and `{`',
    block: 'if 3 < 5 and {braces} stay',
    edit: typing('!', 'stay'),
    want: 'if 3 < 5 and {braces} stay!',
    builds: false,
  },
  {
    name: 'beside a tag',
    block: 'A <b>tag</b> here.',
    edit: typing(' too', 'here'),
    want: 'A <b>tag</b> here too.',
  },
  {
    name: 'around a hard break',
    block: 'One\\\n_two_ so.',
    edit: typing('!', 'so'),
    want: 'One\\\n_two_ so!.',
  },
  {
    name: 'a word made bold',
    block: 'A plain _line_.',
    edit: (e) => {
      select(e, 'plain');
      e.commands.toggleBold();
    },
    want: 'A **plain** _line_.',
  },
  {
    name: 'a word no longer bold',
    block: 'A __bold__ _word_.',
    edit: (e) => {
      select(e, 'bold');
      e.commands.toggleBold();
    },
    want: 'A bold _word_.',
  },
  {
    name: 'beside math',
    block: 'Let $x_1$ _be_ so.',
    edit: typing('!', 'so'),
    want: 'Let $x_1$ _be_ so!.',
  },
  {
    name: 'beside entities',
    block: 'a &amp; b &lt;c&gt; done',
    edit: typing('!', 'done'),
    want: 'a &amp; b &lt;c&gt; done!',
  },
];

/** The document as the editor holds it, without the empty lines that no
 *  source keeps. */
function content(editor: Editor): unknown[] {
  const out: unknown[] = [];
  editor.state.doc.forEach((node) => {
    if (node.textContent !== '' || node.type.name !== 'paragraph') out.push(node.toJSON());
  });
  return out;
}

const indented = (md: string) => md.replace(/^(?=.)/gm, '    ');
const flush = (md: string) => md;

describe.each([
  ['flush', flush],
  ['indented', indented],
] as const)('one edit, in %s text', (_name, laid) => {
  it.each(CASES)(
    '$name',
    ({ block, edit, want, builds }) => {
      const around = (b: string) =>
        laid(
          `\nAbove _this_ &rsquo;s  kept,\nand __this__.\n\n${b}\n\n***\n\n* Below\n    * _kept_\n`,
        );
      const { source, editor } = mountOn(around(block));
      edit(editor);
      expect(source.text()).toBe(around(want));
      expect(content(mountOn(source.text()).editor)).toEqual(content(editor));
      if (builds !== false) expect(buildText(source.text()).error).toBe('');
    },
    BUILD_TIMEOUT_MS,
  );
});

describe('one edit in a comment’s item', () => {
  it.each<Case>([
    {
      name: 'characters that need no escape there',
      block: 'Zoom to _Riverbend_ now',
      edit: typing(' a < b {c}', 'now'),
      want: 'Zoom to _Riverbend_ now a < b {c}',
    },
    {
      name: 'what would end the comment',
      block: 'Zoom __in__',
      edit: typing(' */ so', 'in'),
      want: 'Zoom __in *\\/ so__',
    },
    {
      name: 'a new line',
      block: 'Zoom _in_\n   then wait',
      edit: (e) => {
        caret(e, 'in');
        press(e, 'Enter');
        type(e, 'and hide');
      },
      want: 'Zoom _in_\n   _and hide_\n   then wait',
    },
    {
      name: 'stars that are only stars',
      block: 'Zoom _in_ now',
      edit: (e) => e.commands.insertContentAt(endOf(e, 'now'), { type: 'text', text: ' *so* \\' }),
      want: 'Zoom _in_ now \\*so\\* \\',
    },
    {
      name: 'bold typed with its stars',
      block: 'Zoom _in_ now',
      edit: typing(' **so** then', 'now'),
      want: 'Zoom _in_ now **so** then',
    },
    {
      name: 'beside an escape that was there',
      block: 'Zoom \\*in\\* now, `a\\*b`',
      edit: typing('!', 'now'),
      want: 'Zoom \\*in\\* now!, `a\\*b`',
    },
    {
      name: 'a link with a title',
      block: 'See [the map](https://example.com/a_b "Town map")',
      edit: typing(' big', 'the'),
      want: 'See [the big map](https://example.com/a_b "Town map")',
    },
  ])(
    '$name',
    ({ block, edit, want }) => {
      const around = (b: string) => `{/* show 4c1e09\n1. _First_ item\n2. ${b}\n3. Hide it\n*/}`;
      const { source, editor } = mountOn(around(block), block, { inComment: true });
      edit(editor);
      expect(source.text()).toBe(around(want));
      const again = mountOn(source.text(), want, { inComment: true });
      expect(content(again.editor)).toEqual(content(editor));
      expect(buildText(source.text()).error).toBe('');
    },
    BUILD_TIMEOUT_MS,
  );
});

describe('a change no spelling holds', () => {
  const refused = (
    { source, editor, host }: ReturnType<typeof mountOn>,
    change: () => void,
  ): void => {
    const text = source.text();
    const was = content(editor);
    change();
    expect(source.edits).toEqual([]);
    expect(source.text()).toBe(text);
    expect(content(editor)).toEqual(was);
    expect(host.querySelector<HTMLElement>('[role="status"]')?.hidden).toBe(false);
  };

  it('is not written, and the editor goes back: a fence inside a comment’s code', () => {
    const item = 'Zoom\n   ```\n   x\n   ```';
    const m = mountOn(`{/* 1. ${item}\n*/}`, item, { inComment: true });
    refused(m, () =>
      m.editor.commands.insertContentAt(endOf(m.editor, 'x'), { type: 'text', text: '\n```' }),
    );
  });

  it('is not written, and the editor goes back: a quote in a component’s text', () => {
    const m = mountOn('One _so_.\n\nTwo.');
    refused(m, () => m.editor.commands.toggleBlockquote());
  });

  it('is not written, and the editor goes back: a fence inside code', () => {
    const m = mountOn('```\nx\n```\n\nNext.');
    refused(m, () =>
      m.editor.commands.insertContentAt(endOf(m.editor, 'x'), { type: 'text', text: '\n```' }),
    );
  });
});

describe('boxes split by markers in one source', () => {
  const TOUR = `<Tour map="demo">
<TourStop state={{"view": "north", "over": 75}}>

{/* show a03b7f draft
1. Zoom to the north side
2. Highlight the **quiet** streets
*/}

**The North Side**

[1] Here is the _first_ box.  [2] The second box starts in the same paragraph.

[2.5] This one arrives halfway.

- a list item
- another with {braces}

[3, 5s] This one has 3 < 5.

[4*] And this one clears the others on a phone.

</TourStop>
</Tour>
`;
  const BOXES = {
    first: 'Here is the _first_ box.',
    second: 'The second box starts in the same paragraph.',
    list: 'This one arrives halfway.\n\n- a list item\n- another with {braces}',
    timed: 'This one has 3 < 5.',
    phone: 'And this one clears the others on a phone.',
  };

  it('are edited one by one, and nothing outside them changes', () => {
    const source = new FakeSource(TOUR);
    const box = (part: string, inComment?: true) =>
      mountSource(source, source.rangeOf(part), inComment ? { inComment } : {}).editor;
    const first = box(BOXES.first);
    const second = box(BOXES.second);
    const list = box(BOXES.list);
    const timed = box(BOXES.timed);
    const phone = box(BOXES.phone);
    const item = box('Highlight the **quiet** streets', true);

    type(first, ' [9] More <b>.', endOf(first, 'box.'));
    caret(second, 'box');
    press(second, 'Enter');
    type(list, ' {now}', endOf(list, 'list item'));
    type(timed, ' So', endOf(timed, '5.'));
    type(phone, 'small ', startOf(phone, 'phone'));
    caret(item, 'streets');
    press(item, 'Enter');
    type(item, 'and wait');

    expect(source.text()).toBe(
      TOUR.replace(BOXES.first, `${BOXES.first} [9] More &lt;b&gt;.`)
        .replace(BOXES.second, 'The second box\n\nstarts in the same paragraph.')
        .replace('a list item', 'a list item &#123;now&#125;')
        .replace(BOXES.timed, `${BOXES.timed} So`)
        .replace('a phone', 'a small phone')
        .replace('streets\n', 'streets\n   and wait\n'),
    );
    // The space the paragraph was split at stays on screen until it is reopened.
    expect(shown(second).map((p) => p.trim())).toEqual([
      'The second box',
      'starts in the same paragraph.',
    ]);
  });
});
