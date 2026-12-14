import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { outlineTextOf } from '../src/prose-outline.ts';
import {
  applyMarkdownToFragment,
  getProseFragment,
  serializeFragmentDroppingHardBreaks,
  serializeFragmentToMarkdown,
} from '../src/prose.ts';

/**
 * A hard line break (Shift+Enter in the editor) is a `hardBreak` element
 * between two text runs. Write-back used to drop it, so the editor showed
 * "Lead-in⏎Text" while the bound file got "Lead-inText". It is written as
 * CommonMark's backslash break, its continuation indented to stay inside a
 * list item, and reads back as the same element.
 */

type Run = string | { bold: string } | 'BR';

function paragraphOf(runs: Run[]): Y.XmlElement {
  const p = new Y.XmlElement('paragraph');
  p.insert(
    0,
    runs.map((r) => {
      if (r === 'BR') return new Y.XmlElement('hardBreak');
      const t = new Y.XmlText();
      if (typeof r === 'string') t.insert(0, r);
      else t.insert(0, r.bold, { bold: true });
      return t;
    }),
  );
  return p;
}

function wrap(name: string, child: Y.XmlElement): Y.XmlElement {
  const el = new Y.XmlElement(name);
  el.insert(0, [child]);
  return el;
}

function docWith(block: Y.XmlElement): Y.XmlFragment {
  const doc = new Y.Doc();
  const frag = getProseFragment(doc);
  frag.insert(0, [block]);
  return frag;
}

function parsed(markdown: string): Y.XmlFragment {
  const frag = getProseFragment(new Y.Doc());
  applyMarkdownToFragment(frag, markdown);
  return frag;
}

const cases: Array<{ name: string; block: () => Y.XmlElement; markdown: string }> = [
  {
    name: 'a paragraph',
    block: () => paragraphOf(['Lead-in', 'BR', 'Text']),
    markdown: 'Lead-in\\\nText',
  },
  {
    name: 'a bullet item, after bold text',
    block: () =>
      wrap('bulletList', wrap('listItem', paragraphOf([{ bold: 'Lead-in' }, 'BR', 'Text']))),
    markdown: '- **Lead-in**\\\n  Text',
  },
  {
    name: 'an ordered item',
    block: () => wrap('orderedList', wrap('listItem', paragraphOf(['First', 'BR', 'Second']))),
    markdown: '1. First\\\n   Second',
  },
  {
    name: 'a blockquote',
    block: () => wrap('blockquote', paragraphOf(['Harborlight', 'BR', 'Riverbend'])),
    markdown: '> Harborlight\\\n> Riverbend',
  },
];

describe('hard line break write-back', () => {
  for (const c of cases) {
    it(`writes a hardBreak in ${c.name} as backslash + newline`, () => {
      expect(serializeFragmentToMarkdown(docWith(c.block()))).toBe(`${c.markdown}\n`);
    });

    it(`reads the backslash break in ${c.name} back as the same hardBreak`, () => {
      const frag = parsed(c.markdown);
      expect(frag.toString()).toBe(docWith(c.block()).toString());
      expect(serializeFragmentToMarkdown(frag)).toBe(`${c.markdown}\n`);
    });
  }

  it('keeps several breaks and the text around them', () => {
    const md = 'one\\\ntwo\\\nthree';
    const frag = parsed(md);
    expect(frag.toString()).toBe(
      docWith(paragraphOf(['one', 'BR', 'two', 'BR', 'three'])).toString(),
    );
    expect(serializeFragmentToMarkdown(frag)).toBe(`${md}\n`);
  });

  it('leaves an escaped backslash at a line end as text, not a break', () => {
    const frag = parsed('a\\\\\nb');
    expect(frag.toString()).not.toContain('<hardbreak>');
  });

  it('leaves a backslash ending a line inside a code span as code, not a break', () => {
    const frag = parsed('Run `a\\\nb` and ``c`\\\nd`` now');
    expect(frag.toString()).not.toContain('<hardbreak>');
    expect(frag.toString()).toContain('<code>a\\ b</code>');
  });

  it('still breaks after a code span that closed on its own line', () => {
    const frag = parsed('Run `a`\\\nnow');
    expect(frag.toString()).toContain('<hardbreak>');
  });

  it('leaves a trailing backslash on the last line of a paragraph as text', () => {
    const frag = parsed('Saltmarsh\\');
    expect(frag.toString()).not.toContain('<hardbreak>');
  });

  it('shows the break as a space in the outline, not as joined words', () => {
    const item = wrap('listItem', paragraphOf([{ bold: 'Lead-in' }, 'BR', 'Text']));
    docWith(wrap('bulletList', item));
    expect(outlineTextOf(item)).toBe('**Lead-in** Text');
  });

  it('writes a hardBreak in a heading as a space, keeping one heading line', () => {
    const frag = docWith(new Y.XmlElement('heading'));
    const h = frag.get(0) as Y.XmlElement<{ level: number }>;
    h.setAttribute('level', 2);
    h.insert(0, [new Y.XmlText('Alice'), new Y.XmlElement('hardBreak'), new Y.XmlText('Bob')]);
    expect(serializeFragmentToMarkdown(frag)).toBe('## Alice Bob\n');
  });

  it('drops a trailing break, so the file holds no literal backslash', () => {
    const frag = docWith(paragraphOf(['foo', 'BR']));
    frag.insert(1, [paragraphOf(['next'])]);
    expect(serializeFragmentToMarkdown(frag)).toBe('foo\n\nnext\n');
    const item = docWith(wrap('bulletList', wrap('listItem', paragraphOf(['foo', 'BR']))));
    expect(serializeFragmentToMarkdown(item)).toBe('- foo\n');
  });

  it('writes nothing for a paragraph that holds only breaks', () => {
    expect(serializeFragmentToMarkdown(docWith(paragraphOf(['BR', 'BR'])))).toBe('');
  });

  for (const after of [
    '# not a heading',
    '- not an item',
    '1. not an item',
    '> not a quote',
    '---',
  ]) {
    it(`keeps "${after}" after a break inside its paragraph`, () => {
      const block = () => paragraphOf(['a', 'BR', after]);
      const md = serializeFragmentToMarkdown(docWith(block()));
      const frag = parsed(md);
      expect(frag.toString()).toBe(docWith(block()).toString());
      expect(serializeFragmentToMarkdown(frag)).toBe(md);
    });
  }

  it('writes the joined text an older server wrote, for recognising its files', () => {
    const frag = docWith(
      wrap('bulletList', wrap('listItem', paragraphOf([{ bold: 'Lead-in' }, 'BR', 'Text']))),
    );
    expect(serializeFragmentDroppingHardBreaks(frag)).toBe('- **Lead-in**Text\n');
    expect(serializeFragmentToMarkdown(frag)).toBe('- **Lead-in**\\\n  Text\n');
  });
});
