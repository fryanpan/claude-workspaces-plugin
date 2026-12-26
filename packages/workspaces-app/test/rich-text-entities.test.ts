import { afterEach, describe, expect, it } from 'vitest';
import { BUILD_TIMEOUT_MS, buildText } from './rich-text-build.ts';
import { closeAll, endOf, mountOn, shown, type } from './rich-text-harness.ts';

/**
 * Characters a person types that spell an entity, such as `&lt;` in a note
 * about HTML: they are stored so that the board's build, an HTML page and
 * this editor all show the characters that were typed.
 */

afterEach(closeAll);

/** What an HTML page shows for `text`. */
const asHtml = (text: string) =>
  new DOMParser().parseFromString(`<p>${text}</p>`, 'text/html').querySelector('p')?.textContent;

describe('an entity typed a letter at a time', () => {
  it.each([
    ['&lt;', '&amp;lt;'],
    ['&amp;', '&amp;amp;'],
    ['&hellip;', '&amp;hellip;'],
    ['&#60;', '&amp;#60;'],
    // HTML reads these with no semicolon.
    ['&lt', '&amp;lt'],
    ['&copy 2026', '&amp;copy 2026'],
    ['&amp', '&amp;amp'],
    ['&#60', '&amp;#60'],
    ['&#x3c', '&amp;#x3c'],
    ['&nothing', '&amp;nothing'],
    // Nobody reads these as one.
    ['salt & sea', 'salt & sea'],
    ['R&D; yes', 'R&D; yes'],
    ['Q&A', 'Q&A'],
    ['&hellip', '&hellip'],
    ['a; b', 'a; b'],
  ])(
    '`%s` shows as typed everywhere',
    (typed, stored) => {
      const { source, editor } = mountOn('Say');
      type(editor, ` ${typed}`, endOf(editor, 'Say'));
      expect(source.text()).toBe(`Say ${stored}`);
      expect(shown(editor)).toEqual([`Say ${typed}`]);
      expect(shown(mountOn(source.text()).editor)).toEqual([`Say ${typed}`]);
      expect(asHtml(source.text())).toBe(`Say ${typed}`);
      expect(buildText(source.text())).toMatchObject({ error: '', children: [`Say ${typed}`] });
    },
    BUILD_TIMEOUT_MS,
  );

  it('is escaped once, however often the text is saved', () => {
    const first = mountOn('Say');
    type(first.editor, ' &lt; and &copy now', endOf(first.editor, 'Say'));
    const stored = 'Say &amp;lt; and &amp;copy now';
    expect(first.source.text()).toBe(stored);
    const { source, editor } = mountOn(stored);
    type(editor, '!', endOf(editor, 'now'));
    type(editor, 's', endOf(editor, '&lt'));
    expect(source.text()).toBe('Say &amp;lts; and &amp;copy now!');
  });

  it('in inline code is stored the same way', () => {
    const { source, editor } = mountOn('Say `a` now');
    type(editor, ' &lt;', endOf(editor, 'a'));
    expect(source.text()).toBe('Say `a &amp;lt;` now');
    expect(shown(mountOn(source.text()).editor)).toEqual(['Say a &lt; now']);
  });

  it('after an ampersand the author left bare', () => {
    const { source, editor } = mountOn('It&rsquo;s __so__ &');
    type(editor, 'lt;', endOf(editor, '&'));
    expect(source.text()).toBe('It&rsquo;s __so__ &amp;lt;');
  });
});

it('leaves an entity the author wrote without its semicolon until it is edited', () => {
  const { source, editor } = mountOn('&copy 2026, AT&T and on');
  type(editor, '!', endOf(editor, 'and on'));
  expect(source.text()).toBe('&copy 2026, AT&T and on!');
});

it('stays as typed inside a comment, where nothing reads an entity', () => {
  const { source, editor } = mountOn('{/* 1. note */}', 'note', { inComment: true });
  type(editor, ' &lt; &copy', endOf(editor, 'note'));
  expect(source.text()).toBe('{/* 1. note &lt; &copy */}');
});
