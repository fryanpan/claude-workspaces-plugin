import { describe, expect, it } from 'vitest';
import { HIDDEN, hideEscapes, isEscape, showEscapes } from '../src/comment-escapes.ts';

describe('comment escapes', () => {
  const read = (s: string, entities = false) => showEscapes(hideEscapes(s, entities));

  it('reads an escaped markdown character as the character', () => {
    expect(read('\\*a\\* \\[b\\] \\\\ \\_')).toBe('*a* [b] \\ _');
    expect(hideEscapes('\\*a')).not.toContain('*');
  });

  it('reads a block’s escape only where the block could start', () => {
    expect(read('\\# a\n  \\- b\n12\\. c\n> \\+ d')).toBe('# a\n  - b\n12. c\n> + d');
    expect(read('a \\# b \\- c v1\\.2 x\\.')).toBe('a \\# b \\- c v1\\.2 x\\.');
  });

  it('starts nothing after a long indent, so a long line stays cheap to read', () => {
    expect(read(`${' '.repeat(60)}\\- a`)).toBe(`${' '.repeat(60)}\\- a`);
  });

  it('leaves every other backslash, and all of inline code', () => {
    expect(read('\\$HOME C:\\dir `\\*`')).toBe('\\$HOME C:\\dir `\\*`');
  });

  it('reads one level of `&lt;` and `&gt;`, and only when asked', () => {
    expect(read('&lt;a&gt; &amp;lt; `&lt;`', true)).toBe('<a> &amp;lt; `&lt;`');
    expect(read('&lt;')).toBe('&lt;');
  });

  it('drops a stand-in character typed in the text', () => {
    const typed = String.fromCharCode(0xe002, 0xe010);
    expect(typed.replace(HIDDEN, '')).toBe('');
    expect(read(`a${typed}b`)).toBe('ab');
  });

  it('says which backslash is an escape', () => {
    expect(isEscape('\\*', 0)).toBe(true);
    expect(isEscape('\\$', 0)).toBe(false);
    expect(isEscape('*', 0)).toBe(false);
  });
});
