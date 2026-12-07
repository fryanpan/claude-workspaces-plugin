import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  getProseFragment,
  parseMarkdownBlocks,
  serializeFragmentToMarkdown,
  serializeKeepingSource,
} from '../src/prose.ts';

/**
 * An embed line's `wide` attribute (`::scratch{block="x" wide}`) lives only
 * in the line's text, so it has to come back out of the write-back exactly
 * as written: a doc saved and read again keeps its wide frame.
 */
const SOURCE = `# Riverbend traffic

Intro paragraph.

::scratch{block="side-street-traffic" wide}

::html{src="map/index.html" wide}

::scratch{block="narrow-chart"}

Closing words.
`;

function docOf(markdown: string): Y.XmlFragment {
  const fragment = getProseFragment(new Y.Doc());
  fragment.push(parseMarkdownBlocks(markdown));
  return fragment;
}

/** Replace `from` with `to` inside the live doc's text, as a keystroke would. */
function editText(fragment: Y.XmlFragment, from: string, to: string): void {
  const walk = (node: Y.XmlElement | Y.XmlFragment): boolean => {
    for (const child of node.toArray()) {
      if (child instanceof Y.XmlText) {
        const at = child.toString().indexOf(from);
        if (at >= 0) {
          child.delete(at, from.length);
          child.insert(at, to);
          return true;
        }
      } else if (child instanceof Y.XmlElement && walk(child)) return true;
    }
    return false;
  };
  if (!walk(fragment)) throw new Error(`no text ${from}`);
}

describe('an embed line keeps `wide` through the markdown write-back', () => {
  it('serializes a freshly parsed doc back to the same lines', () => {
    expect(serializeFragmentToMarkdown(docOf(SOURCE))).toBe(SOURCE);
  });

  it('keeps `wide` when the embed line itself is edited and written again', () => {
    const live = docOf(SOURCE);
    editText(live, 'side-street-traffic', 'main-street-traffic');
    const out = serializeKeepingSource(live, SOURCE);
    expect(out).toBe(SOURCE.replace('side-street-traffic', 'main-street-traffic'));
    // And a second read of what was written still holds the attribute.
    expect(serializeFragmentToMarkdown(docOf(out))).toBe(out);
  });
});
