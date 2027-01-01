/** A folder of links, and every path of up to three steps through it, for
 *  comparing two versions of `realpath` (`real-path.test.ts`). */
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const COMPOSED = 'caf\u00e9';
const DECOMPOSED = 'cafe\u0301';

/** Fill `dir`, which must be empty. */
export function buildLinkTree(dir: string): void {
  const at = (...parts: string[]) => join(dir, ...parts);
  mkdirSync(at('Folder', 'Inner'), { recursive: true });
  writeFileSync(at('Folder', 'Note.md'), 'x');
  writeFileSync(at('Folder', 'Inner', 'Note.md'), 'x');
  // One name in each Unicode form. A disk that treats the forms as one name
  // still stores the form it was given.
  mkdirSync(at(COMPOSED));
  writeFileSync(at(COMPOSED, 'Note.md'), 'x');
  mkdirSync(at('Folder', DECOMPOSED));
  const links: Array<[string, string]> = [
    ['to-folder', 'Folder'],
    ['to-inner', at('Folder', 'Inner')],
    ['to-other-case', 'FOLDER/inner'],
    ['to-note', 'Folder/Note.md'],
    ['to-accent', DECOMPOSED],
    ['to-missing', 'Folder/absent'],
    ['to-self', '.'],
    ['chain-1', 'chain-2'],
    ['chain-2', at('chain-3')],
    ['chain-3', 'to-folder/../to-inner'],
    ['loop-1', 'loop-2'],
    ['loop-2', 'loop-1'],
    ['Folder/up', '..'],
    ['Folder/Inner/back', '../../to-folder'],
  ];
  for (const [name, target] of links) symlinkSync(target, at(name));
  // Past the number of links any system follows in one path.
  writeFileSync(at('long-0'), 'x');
  for (let n = 1; n <= 45; n++) symlinkSync(`long-${n - 1}`, at(`long-${n}`));
  writeFileSync(at('unreadable.md'), 'x');
  chmodSync(at('unreadable.md'), 0o200);
  mkdirSync(at('unlisted'));
  writeFileSync(at('unlisted', 'Note.md'), 'x');
  chmodSync(at('unlisted'), 0o300);
}

const STEPS = [
  ...['Folder', 'FOLDER', 'Inner', 'inner', 'Note.md', 'note.MD', COMPOSED, DECOMPOSED],
  ...[COMPOSED.toUpperCase(), 'to-folder', 'TO-FOLDER', 'to-inner', 'to-other-case', 'to-note'],
  ...['to-accent', 'to-missing', 'to-self', 'chain-1', 'loop-1', 'up', 'back', 'absent', '..'],
  ...['.', '', 'unreadable.md', 'unlisted'],
];

/** Every path of one, two or three steps, and the long chains. */
export function pathCases(dir: string): string[] {
  const out = Array.from({ length: 46 }, (_, n) => `${dir}/long-${n}`);
  for (const a of STEPS) {
    out.push(`${dir}/${a}`);
    for (const b of STEPS) {
      out.push(`${dir}/${a}/${b}`);
      for (const c of STEPS) out.push(`${dir}/${a}/${b}/${c}`);
    }
  }
  return out;
}
