import { afterEach, describe, expect, it } from 'vitest';
import { BUILD_TIMEOUT_MS, buildText } from './rich-text-build.ts';
import { closeAll, endOf, mountOn, press, shown, type } from './rich-text-harness.ts';

/**
 * What reaches a component's source must build with the loader the server
 * uses and be words: nothing pasted or typed becomes code there.
 */

afterEach(closeAll);

const HTML: [string, string][] = [
  ['a code language', '<pre><code class="language-{steal()}">kept</code></pre>'],
  ['a tag in a code language', '<pre><code class="language-js<Evil/>">kept</code></pre>'],
  ['code', '<pre><code>kept {steal()} &lt;Evil/&gt; `</code></pre>'],
  [
    'classes, ids and titles',
    '<p class="{steal()}" id="{steal()}"><b title="{steal()}" class="{steal()}">kept</b></p>',
  ],
  ['words', '<h2>kept {steal()}</h2><ul><li>{steal()} &lt;Evil/&gt;</li></ul>'],
  [
    'image attributes',
    '<p>kept</p><img src="https://example.com/{steal()}" alt="{steal()}<Evil/>" title="{steal()}" width="{steal()}">',
  ],
  [
    'image attributes that close their brackets',
    `<p>kept</p><img src="https://example.com/a.png" alt="a](b){steal()}" title='q") {steal()}' width="480">`,
  ],
  ['a link target', '<p><a href="https://example.com/{steal()}?<Evil/>">kept</a></p>'],
  ['a link target that closes', '<p><a href="https://example.com/a){steal()}">kept</a></p>'],
  ['a title in a link target', `<p><a href='https://example.com "{steal()}"'>kept</a></p>`],
  ['a link title', `<p><a href="https://example.com/" title='q") {steal()} <Evil/>'>kept</a></p>`],
  ['a script link', '<p><a href="javascript:steal()">kept</a></p>'],
  ['a chip', '<p>kept<span data-cw-source="{steal()}">y</span></p>'],
  [
    'a table',
    '<table><tr><th>kept</th><th>{steal()}</th></tr><tr><td><code>{steal()}|</code></td><td>&lt;Evil/&gt;</td></tr></table>',
  ],
];

const TEXT: [string, string][] = [
  ['a fence', 'kept\n\n```{steal()}\nx {steal()}\n```\n'],
  ['an image', 'kept\n\n![{steal()}]({steal()}){width={steal()}}\n'],
  ['a link', 'kept [a]({steal()}) [b](https://example.com "{steal()}")'],
  ['tags and comments', 'kept <Evil/> {/* x */} <!-- {steal()} --> </Stop>'],
  ['math', 'kept $x_{steal()}$ and\n\n$$\n{steal()}\n$$\n'],
  ['a module', 'export const kept = steal()\n\nimport kept from "x"\n'],
  ['this module’s own marks', 'kept \ue87b\ue900steal()\ue87d'],
];

describe('a paste puts no code in the source', () => {
  const check = (paste: (editor: ReturnType<typeof mountOn>['editor']) => void) => {
    const { source, editor } = mountOn('Here');
    editor.commands.setTextSelection(endOf(editor, 'Here'));
    paste(editor);
    const text = source.text();
    // A refused paste would pass every check below.
    expect(text).toContain('kept');
    expect(text).not.toMatch(/[{}]|<(?!br\/>)|javascript:/);
    const built = buildText(text);
    expect(built.error).toBe('');
    expect(built.stolen).toBe(false);
    expect(built.children.every((c) => typeof c === 'string' && !/^<Evil/.test(c))).toBe(true);
  };

  it.each(HTML)(
    'from %s',
    (_name, html) => check((e) => void e.view.pasteHTML(html)),
    BUILD_TIMEOUT_MS,
  );
  it.each(TEXT)(
    'from %s pasted as markdown',
    (_name, text) => check((e) => void e.view.pasteText(text)),
    BUILD_TIMEOUT_MS,
  );
});

describe('the board’s own build', () => {
  it(
    'refuses or runs what the editor must not store',
    () => {
      for (const raw of ['a -> b', 'a < b', 'a } b', '> quoted', '```js {1,3}\nx\n```']) {
        expect([raw, buildText(raw).error === '']).toEqual([raw, raw.startsWith('```')]);
      }
      expect(buildText('a {steal()} b').stolen).toBe(true);
    },
    BUILD_TIMEOUT_MS,
  );

  it.each([
    'a -> b',
    'a < b && c > d {e}',
    '<Evil/> &lt; &amp;',
    'export prices fell',
    'import taxes',
    '+ x',
    '1) x',
    '$$',
    '~~~ x',
    '[Note]: x',
  ])(
    'draws `%s` as those words',
    (typed) => {
      const { source, editor } = mountOn('Start');
      editor.commands.setTextSelection(endOf(editor, 'Start'));
      press(editor, 'Enter');
      type(editor, 'x');
      const at = editor.state.selection.from;
      editor.view.dispatch(editor.state.tr.insertText(typed, at - 1, at));
      expect(shown(editor)).toEqual(['Start', typed]);
      const built = buildText(source.text());
      expect(built.error).toBe('');
      expect(built.children.join('')).toBe(`Start ${typed}`);
    },
    BUILD_TIMEOUT_MS,
  );
});
