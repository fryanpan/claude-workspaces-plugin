/**
 * StarterKit whose typed and pasted marks need words right inside them.
 *
 * Tiptap's own rules check only that a mark is not followed by nothing but
 * spaces, so `5 ** 4 ** 3` became 5, a bold 4 and 3, and `2 * 3 * 4` lost its
 * stars. Markdown opens a mark only before a character that is not a space and
 * closes one only after such a character; these rules ask the same.
 */
import { Mark, markInputRule, markPasteRule } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';

/** Each mark's name and the characters it is typed with. */
const TYPED: Record<string, string[]> = {
  bold: ['**', '__'],
  italic: ['*', '_'],
  strike: ['~~'],
};

/** `delim`, words with no space at either end, and `delim` again. */
function typedMark(delim: string, end: '$' | '', flags?: string): RegExp {
  const char = `\\${delim[0]}`;
  const d = char.repeat(delim.length);
  return new RegExp(
    `(?:^|\\s)(${d}(?!\\s)([^${char}]*[^${char}\\s])${d}(?!\\s+${d}))${end}`,
    flags,
  );
}

export const ProseStarterKit = StarterKit.extend({
  addExtensions() {
    return (this.parent?.() ?? []).map((extension) => {
      const delims = TYPED[extension.name];
      if (!delims || !(extension instanceof Mark)) return extension;
      return extension.extend({
        addInputRules() {
          return delims.map((d) => markInputRule({ find: typedMark(d, '$'), type: this.type }));
        },
        addPasteRules() {
          return delims.map((d) => markPasteRule({ find: typedMark(d, '', 'g'), type: this.type }));
        },
      });
    });
  },
});
