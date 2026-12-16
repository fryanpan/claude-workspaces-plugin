/**
 * What the page footnotes read off a page: the notes its markers name, the
 * text they sit beside, and a copy of a note that is only ever elements the
 * page already had. The margin and the popover are `footnotes-browser.test.ts`.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { noteContent, notesOf, textRoot } from '../src/footnote-page.ts';

afterEach(() => {
  document.body.innerHTML = '';
});

const mark = (id: string, words: string, ref: string) =>
  `<sup class="fn"><a href="#${id}" id="${ref}">${words}</a></sup>`;

function pageWith(body: string, items: string): HTMLElement {
  document.body.innerHTML = `${body}<ol class="fn-list">${items}</ol>`;
  return document.querySelector('ol.fn-list') as HTMLElement;
}

const drawn = (item: string): HTMLElement => {
  const list = pageWith(`<p>${mark('fn-a', '1', 'fnref-a')}</p>`, `<li id="fn-a">${item}</li>`);
  const note = notesOf(list, document)[0];
  if (!note) throw new Error('no note');
  const el = document.createElement('div');
  el.append(noteContent(note));
  return el;
};

describe('the notes a page names', () => {
  it('come in the order the text names them, with every marker of each', () => {
    const list = pageWith(
      `<p>${mark('fn-b', '[1]', 'r1')} ${mark('fn-a', '2', 'r2')} ${mark('fn-b', '1', 'r3')}</p>
       <p>${mark('fn-missing', '3', 'r4')}</p>`,
      '<li id="fn-a">Alpha</li><li id="fn-b">Beta</li><li id="fn-unused">Gamma</li>',
    );
    const notes = notesOf(list, document);
    expect(notes.map((n) => [n.n, n.item.id, n.markers.map((m) => m.link.id)])).toEqual([
      ['1', 'fn-b', ['r1', 'r3']],
      ['2', 'fn-a', ['r2']],
    ]);
  });

  it('match an id the link has percent-encoded', () => {
    const list = pageWith(
      `<p>${mark('fn-caf%C3%A9', '1', 'r1')}</p>`,
      '<li id="fn-café">Alpha</li>',
    );
    expect(notesOf(list, document)).toHaveLength(1);
  });

  it('sit beside the article, or whatever holds every marker', () => {
    const inArticle = pageWith(
      `<article><p>${mark('fn-a', '1', 'r1')}</p></article>`,
      '<li id="fn-a">Alpha</li>',
    );
    expect(textRoot(inArticle, notesOf(inArticle, document)).tagName).toBe('ARTICLE');

    const inTwo = pageWith(
      `<main><article><p>${mark('fn-a', '1', 'r1')}</p></article>
       <article><p>${mark('fn-b', '2', 'r2')}</p></article></main>`,
      '<li id="fn-a">Alpha</li><li id="fn-b">Beta</li>',
    );
    expect(textRoot(inTwo, notesOf(inTwo, document)).tagName).toBe('MAIN');
  });
});

describe("a copy of a note's content", () => {
  it('leaves its link back to the text, and its ids, with the list', () => {
    const el = drawn(
      '<p id="p1">Alpha <a href="#fnref-a">↩</a><a href="#top" role="doc-backlink">up</a></p>',
    );
    expect(el.textContent?.trim()).toBe('Alpha');
    expect(el.querySelectorAll('a, [id]')).toHaveLength(0);
    expect(document.querySelector('#fn-a')?.textContent).toContain('↩');
  });

  it('opens a source in a new tab, and a place on the page in this one', () => {
    const el = drawn('<a href="https://example.org/a">one</a> <a href="#two">two</a>');
    expect([...el.querySelectorAll('a')].map((a) => [a.target, a.rel])).toEqual([
      ['_blank', 'noopener noreferrer'],
      ['', ''],
    ]);
  });

  it('keeps words that look like markup as words', () => {
    const el = drawn('&lt;img src=x onerror="boom()"&gt; and more');
    expect(el.querySelector('img')).toBeNull();
    expect(el.textContent).toBe('<img src=x onerror="boom()"> and more');
  });
});
