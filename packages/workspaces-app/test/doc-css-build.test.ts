// @vitest-environment node
/**
 * The doc page's stylesheet takes its footnote styles from the components
 * package, and a build that could not place them stops. That the notes are
 * then drawn right is `footnote-margin-browser.test.ts`, which renders the
 * composed sheet.
 */
import { NOTE_CSS } from '@claude-workspaces/components/footnote-css';
import { describe, expect, it } from 'vitest';
import { docCss } from '../scripts/doc-css.ts';

describe('the composed doc.css', () => {
  it('puts the shared footnote styles where the sheet asks for them', () => {
    expect(docCss('a{}/* @note-css */b{}')).toBe(`a{}${NOTE_CSS}b{}`);
  });

  it('refuses a sheet that names the place never, or twice', () => {
    expect(() => docCss('a{}')).toThrow('0 times');
    expect(() => docCss('/* @note-css *//* @note-css */')).toThrow('2 times');
  });
});
