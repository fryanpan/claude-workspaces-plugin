import type { Editor } from '@tiptap/core';
import { afterEach, describe, expect, it } from 'vitest';
import { renderCommentMarkdown } from '../src/comment-markdown.ts';
import { createComposerEditor } from '../src/md-composer-chunk.ts';
import type { ComposerEditor } from '../src/md-composer.ts';
import { type } from './rich-text-harness.ts';

/**
 * A comment keeps the characters that were typed: from a key in the box, to
 * the text stored and sent to an agent, to the comment on the page.
 */

const open: ComposerEditor[] = [];

function box(): { box: ComposerEditor; editor: Editor; dom: HTMLElement } {
  const parent = document.createElement('div');
  document.body.append(parent);
  const made = createComposerEditor({ parent, placeholder: '', onUpdate: () => {} });
  open.push(made);
  const dom = parent.querySelector<HTMLElement>('.ProseMirror') as HTMLElement;
  return { box: made, editor: (dom as unknown as { editor: Editor }).editor, dom };
}

afterEach(() => {
  for (const b of open.splice(0)) b.destroy();
  document.body.replaceChildren();
});

function posted(stored: string, writtenAt?: number): HTMLElement {
  const el = document.createElement('div');
  el.innerHTML = renderCommentMarkdown(stored, { writtenAt });
  return el;
}

/** The characters a reader sees, a line break as a newline. */
function seen(el: HTMLElement): string {
  for (const br of el.querySelectorAll('br')) br.replaceWith('\n');
  // The two spaces that write a line break are not drawn.
  const text = [...el.children].map((c) => c.textContent).join('\n\n');
  return text.replace(/ {2}\n/g, '\n');
}

function typed(text: string): string {
  const { box: b, editor } = box();
  type(editor, text);
  return b.getMarkdown();
}

/** Cmd+V, as a browser reports it. */
function paste(dom: HTMLElement, text: string): void {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  const clipboardData = { getData: (kind: string) => (kind === 'text/plain' ? text : '') };
  dom.dispatchEvent(Object.assign(event, { clipboardData }));
}

function pasted(text: string): string {
  const { box: b, dom } = box();
  paste(dom, text);
  return b.getMarkdown();
}

const FORMATTING = 'strong, em, del, code, a, li, h3, h4, h5, blockquote, script, img, table';

/** Typed characters, and what an agent receives when that differs. */
const LITERAL: Array<[string, string?]> = [
  ['5 * 4 * 3'],
  ['5 ** 4 ** 3'],
  ['[::1]'],
  ['a_b_'],
  ['<<JSON'],
  ['C:\\dir\\file and \\$HOME'],
  ['~/pier and ~/quay'],
  ['&lt; and &amp;'],
  ['x && y > z'],
  ['<script>alert(1)</script>'],
  ['<img src=x onerror=alert(1)>'],
  ['a*b*c', 'a\\*b\\*c'],
  ['a \\* b', 'a \\\\* b'],
];

describe('typed into the box', () => {
  it.each(LITERAL)('`%s` reads the same to an agent and on the page', (text, stored = text) => {
    expect(typed(text)).toBe(stored);
    const el = posted(stored);
    expect(el.querySelector(FORMATTING)).toBeNull();
    expect(seen(el)).toBe(text);
  });

  it.each([
    ['**Harborlight**', 'strong', 'Harborlight'],
    ['*Riverbend*', 'em', 'Riverbend'],
    ['~~Saltmarsh~~', 'del', 'Saltmarsh'],
    ['`<a_b> \\*`', 'code', '<a_b> \\*'],
    ['# Tides', '.cm-h', 'Tides'],
    ['- north pier', 'ul > li', 'north pier'],
    ['1. south pier', 'ol > li', 'south pier'],
  ])('`%s` is still formatting', (text, selector, words) => {
    expect(posted(typed(text)).querySelector(selector)?.textContent).toBe(words);
  });

  it('a link typed as markdown is a link, and stored as typed', () => {
    const text = 'see [tide_table](https://harborlight.example/a_b) now';
    const stored = typed(text);
    expect(stored).toBe(text);
    const a = posted(stored).querySelector('a');
    expect(a?.textContent).toBe('tide_table');
    expect(a?.getAttribute('href')).toBe('https://harborlight.example/a_b');
  });

  it('a `_` in the label of a link typed as markdown stays a `_`', () => {
    const { box: b, editor, dom } = box();
    type(
      editor,
      'see [__init__.py](https://harborlight.example/b) and [x_](https://harborlight.example/c) now',
    );
    b.setMarkdown(b.getMarkdown());
    const labels = (el: HTMLElement) => [...el.querySelectorAll('a')].map((a) => a.textContent);
    expect(labels(dom)).toEqual(['__init__.py', 'x_']);
    const page = posted(b.getMarkdown());
    expect(labels(page)).toEqual(['__init__.py', 'x_']);
    expect(page.querySelector('em, strong')).toBeNull();
  });

  it('a backslash before a line break is kept', () => {
    const { box: b, editor } = box();
    editor.commands.setContent({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'curl \\\n -x' }] }],
    });
    expect(posted(b.getMarkdown()).textContent).toContain('curl \\');
  });

  it('stores an address as typed, and the page links it', () => {
    const url = 'https://harborlight.example/w--_xK3_-P';
    const stored = typed(`see ${url} now`);
    expect(stored).toBe(`see ${url} now`);
    expect(posted(stored).querySelector('a')?.getAttribute('href')).toBe(url);
  });
});

describe('pasted into the box', () => {
  const COMMAND = [
    'curl -sS "http://[::1]:80/a_b_" \\',
    '  -H "x: *" -H "y: *" \\',
    '  -d @- <<JSON',
    '# 5 * 4 * 3',
    '{ "a": "\\$HOME" }',
    'JSON',
  ].join('\n');

  it('a shell command over several lines keeps every character', () => {
    const stored = pasted(COMMAND);
    expect(stored).toContain(COMMAND);
    expect(posted(stored).querySelector('pre')?.textContent).toBe(COMMAND);
  });

  it('a shell command pasted after words leaves the words alone', () => {
    const { box: b, editor, dom } = box();
    type(editor, 'Alice ran ');
    paste(dom, COMMAND);
    const el = posted(b.getMarkdown());
    expect(el.querySelector('p')?.textContent?.trim()).toBe('Alice ran');
    expect(el.querySelector('pre')?.textContent).toBe(COMMAND);
  });

  it('a shell command pasted into a list goes after it, unindented', () => {
    const { box: b, editor, dom } = box();
    type(editor, '- run this');
    paste(dom, COMMAND);
    const el = posted(b.getMarkdown());
    expect(el.querySelector('li')?.textContent).toBe('run this');
    expect(el.querySelector('pre')?.textContent).toBe(COMMAND);
  });

  it('a shell loop keeps its indents and its `#` line', () => {
    const loop = 'for f in *; do\n  # one pier\n  echo "$f"\ndone';
    expect(posted(pasted(loop)).querySelector('pre')?.textContent).toBe(loop);
  });

  it.each(['cat <<JSON', 'find . -name \\*.ts -o -name \\*.js', 'one\ntwo', '&lt;b&gt; <b>'])(
    '`%s` shows the same characters',
    (text) => {
      expect(seen(posted(pasted(text)))).toBe(text);
    },
  );

  it('markdown is still formatting', () => {
    const el = posted(pasted('**Harborlight**\n\n- [tides](https://harborlight.example/a_b)'));
    expect(el.querySelector('strong')?.textContent).toBe('Harborlight');
    expect(el.querySelector('li a')?.getAttribute('href')).toBe('https://harborlight.example/a_b');
  });
});

describe('a draft put back in the box', () => {
  it.each([
    ...LITERAL.map(([text]) => text),
    '- x',
    '1. x',
    '# x',
    '***',
    '_x_ and `y`',
    'ends in \\',
  ])('`%s` gains nothing, however many times', (text) => {
    const { box: b, editor, dom } = box();
    // As a node, so no typing rule turns it into formatting first.
    editor.commands.setContent({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
    });
    const stored = b.getMarkdown();
    for (let i = 0; i < 3; i++) b.setMarkdown(b.getMarkdown());
    expect(b.getMarkdown()).toBe(stored);
    expect(dom.textContent).toBe(text);
    expect(seen(posted(stored))).toBe(text);
  });

  it('keeps a link whose label is its own relative address', () => {
    const { box: b } = box();
    b.setMarkdown('[../notes/plan.md](../notes/plan.md)');
    expect(b.getMarkdown()).toBe('[../notes/plan.md](../notes/plan.md)');
  });

  it('keeps its formatting', () => {
    const { box: b } = box();
    const stored =
      '**b** *i* ~~s~~ `c` [l](https://harborlight.example/a_%28b%29)  \nnext\n\n- one\n- two';
    b.setMarkdown(stored);
    expect(b.getMarkdown()).toBe(stored);
  });

  it('never makes an element from what was typed', () => {
    const { box: b, dom } = box();
    b.setMarkdown(
      '<script>alert(1)</script> <img src=x onerror=alert(1)> [x](javascript:alert(1)) [y](java&#10;script:alert(1))',
    );
    expect(dom.querySelector('script, img:not(.ProseMirror-separator), a')).toBeNull();
  });
});

describe('a comment stored by the box of before', () => {
  const OLD = Date.UTC(2026, 10, 1);

  it('shows without the extra characters', () => {
    expect(seen(posted('<https://harborlight.example/a_b>', OLD))).toBe(
      'https://harborlight.example/a_b',
    );
    expect(seen(posted('cat &lt;&lt;JSON to \\[::1\\] a\\_b\\_', OLD))).toBe(
      'cat <<JSON to [::1] a_b_',
    );
  });

  it('links an address whose `_` was escaped inside its angle marks', () => {
    const el = posted('see <https://harborlight.example/w--\\_xK3\\_-P>', OLD);
    expect(el.textContent).toBe('see https://harborlight.example/w--_xK3_-P');
    expect(el.querySelector('a')?.getAttribute('href')).toBe(
      'https://harborlight.example/w--_xK3_-P',
    );
  });

  it('decodes one level, to text: it can never become an element', () => {
    const el = posted('&lt;img src=x onerror=alert(1)&gt; &amp;lt;b&gt;', OLD);
    expect(el.querySelector('img, b')).toBeNull();
    expect(seen(el)).toBe('<img src=x onerror=alert(1)> &amp;lt;b>');
  });

  it('keeps an entity in code, and in a comment written since', () => {
    expect(seen(posted('`&lt;`', OLD))).toBe('&lt;');
    expect(seen(posted('&lt;', Date.UTC(2027, 0, 5)))).toBe('&lt;');
  });
});
