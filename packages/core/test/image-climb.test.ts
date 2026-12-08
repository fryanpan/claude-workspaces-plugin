import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  imagePath,
  imageVersionKey,
  imageVersionOf,
  imageVersionsMap,
  relativeImageKeys,
} from '../src/image-versions.ts';
import * as prose from '../src/prose.ts';

/**
 * A relative image path as the page addresses it and the server reads it: the
 * folders it climbs above the `.md`, and the names below that point.
 */
describe('imagePath', () => {
  it('splits a leading climb from the names below it', () => {
    expect(imagePath('../images/x.png')).toEqual({ up: 1, segments: ['images', 'x.png'] });
    expect(imagePath('../../a/b.png')).toEqual({ up: 2, segments: ['a', 'b.png'] });
    expect(imagePath('img/x.png')).toEqual({ up: 0, segments: ['img', 'x.png'] });
  });

  it('folds an inner climb into the name before it', () => {
    expect(imagePath('img/../x.png')).toEqual({ up: 0, segments: ['x.png'] });
    expect(imagePath('img/../../x.png')).toEqual({ up: 1, segments: ['x.png'] });
    expect(imagePath('./a/./b/../c.png')).toEqual({ up: 0, segments: ['a', 'c.png'] });
  });

  it('reads an encoded climb as a climb, and cuts the query and fragment', () => {
    expect(imagePath('%2E%2E/x.png?v=3#top')).toEqual({ up: 1, segments: ['x.png'] });
  });

  it('answers null for a path that names no file once folded, or is not relative', () => {
    for (const src of ['..', '../..', 'a/..', '', '/x.png', 'https://example.com/x.png', '#x']) {
      expect(imagePath(src), src).toBeNull();
    }
  });
});

describe('imageVersionKey', () => {
  it('spells a climb only as leading ../', () => {
    expect(imageVersionKey('../images/x.png')).toBe('../images/x.png');
    expect(imageVersionKey('img/../../x.png')).toBe('../x.png');
    expect(imageVersionKey('./img//x.png')).toBe('img/x.png');
    expect(imageVersionKey('https://example.com/x.png')).toBeNull();
  });

  it('finds a recorded version by any spelling of the same path', () => {
    const ydoc = new Y.Doc();
    const map = imageVersionsMap(ydoc);
    map.set('../images/x.png', 42);
    expect(imageVersionOf(map, 'sub/../../images/x.png')).toBe(42);
    expect(imageVersionOf(map, '../images/y.png')).toBeUndefined();
  });

  it('keys a doc’s climbing images the same way', () => {
    const ydoc = new Y.Doc();
    prose
      .getProseFragment(ydoc)
      .push(prose.parseMarkdownBlocks('![](../images/x.png)\n\n![](img/../../y.png)\n'));
    expect(relativeImageKeys(prose.getProseFragment(ydoc))).toEqual([
      '../images/x.png',
      '../y.png',
    ]);
  });
});

describe('deleteImageBlock', () => {
  const docWith = (md: string) => {
    const ydoc = new Y.Doc();
    prose.getProseFragment(ydoc).push(prose.parseMarkdownBlocks(md));
    return ydoc;
  };
  const md = (ydoc: Y.Doc) => prose.serializeFragmentToMarkdown(prose.getProseFragment(ydoc));

  it('deletes the one image with that src', () => {
    const ydoc = docWith('# Harborlight\n\n![](../a.png)\n\nRiverbend.\n');
    expect(prose.deleteImageBlock(ydoc, { src: '../a.png' })).toEqual({
      ok: true,
      deleted: { tag: 'image', snippet: '../a.png' },
    });
    expect(md(ydoc)).toBe('# Harborlight\n\nRiverbend.\n');
  });

  it('refuses a repeated src without an occurrence, and takes the one named', () => {
    const ydoc = docWith('![a](x.png)\n\n![b](x.png)\n');
    expect(prose.deleteImageBlock(ydoc, { src: 'x.png' })).toEqual({
      ok: false,
      error: 'ambiguous',
      count: 2,
    });
    expect(prose.deleteImageBlock(ydoc, { src: 'x.png', occurrence: 2 }).ok).toBe(true);
    expect(md(ydoc)).toBe('![a](x.png)\n');
  });

  it('refuses a src the doc lacks, and an occurrence past the last', () => {
    const ydoc = docWith('![a](x.png)\n');
    expect(prose.deleteImageBlock(ydoc, { src: 'y.png' })).toEqual({
      ok: false,
      error: 'no-match',
    });
    expect(prose.deleteImageBlock(ydoc, { src: 'x.png', occurrence: 3 })).toEqual({
      ok: false,
      error: 'no-match',
      count: 1,
    });
    expect(md(ydoc)).toBe('![a](x.png)\n');
  });
});
