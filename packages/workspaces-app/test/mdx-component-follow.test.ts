/** Where a live range goes when a file change puts a new tag in the old one's
 *  place: only where one place is certain. */
import { describe, expect, it } from 'vitest';
import { placeIn } from '../src/mdx-component-follow.ts';

/** The place of the words in `[…]`, shown the same way in the new text. */
function follow(marked: string, now: string): string | null {
  const from = marked.indexOf('[');
  const to = marked.indexOf(']') - 1;
  const at = placeIn(marked.replace(/[[\]]/g, ''), now, from, to);
  return at === null
    ? null
    : `${now.slice(0, at)}[${now.slice(at, at + to - from)}]${now.slice(at + to - from)}`;
}

describe('a range in a tag the file changed', () => {
  it.each([
    ['a change after it', '<S><p>[oars]</p><p>rope</p></S>', '<S><p>oars</p><p>sail</p></S>'],
    ['a change before it', '<S><p>rope</p><p>[oars]</p></S>', '<S><p>sail</p><p>oars</p></S>'],
    ['both, and its words once', '<S a><p>[oars]</p>b</S>', '<S c><p>oars</p>d</S>'],
    ['its words twice, a change after', '<S>oars <p>[oars]</p>b</S>', '<S>oars <p>oars</p>c</S>'],
    ['no words, a change after', '<S><p>[]</p>b</S>', '<S><p></p>c</S>'],
    ['no words, a change before', '<S a><p>[]</p></S>', '<S b><p></p></S>'],
    ['the whole tag, unchanged', '[<S>oars</S>]', '<S>oars</S>'],
  ])('%s: keeps its place', (_name, was, now) => {
    expect(follow(was, now)?.replace(/[[\]]/g, '')).toBe(now);
    expect(/\[.*\]/.exec(follow(was, now) ?? '')?.[0]).toBe(/\[.*\]/.exec(was)?.[0]);
  });

  it.each([
    ['its words changed', '<S><p>[oars]</p></S>', '<S><p>oar</p></S>'],
    ['more words after its own', '<S><p>[oars]</p></S>', '<S><p>oars, rope</p></S>'],
    ['more words before its own', '<S><p>[oars]</p></S>', '<S><p>roars</p></S>'],
    ['words put where it was empty', '<S><p>[]</p></S>', '<S><p>oars</p></S>'],
    ['its words twice, both sides changed', '<S a>[oars] oars</S>', '<S b>oars oars </S>'],
    ['an equal neighbour put beside it', '<S><p>[oars]</p></S>', '<S><p>oars</p><p>oars</p></S>'],
    ['no words, both sides changed', '<S a><p>[]</p>b</S>', '<S c><p></p>d</S>'],
  ])('%s: has none', (_name, was, now) => {
    expect(follow(was, now)).toBeNull();
  });
});
