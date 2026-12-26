/**
 * The part of `mdx-component-editing-browser-driver.ts` that changes the file
 * under the doc's own editor: Alice and Bob each have `source.richText` open
 * on the same step of a tag, the file changes above it, below it and in the
 * step itself, and Alice goes on typing with real key input.
 *
 * audit: no-text — every value returned comes from the running page.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import type { Cdp } from '../../../scripts/headless-chrome.ts';

export interface FollowReading {
  /** After steps above and below changed, a block came above the tag. */
  around: {
    /** On Alice's page, then Bob's: the editor that was open has the focus,
     *  with the caret this many characters into its words. */
    alice: EditorSpot;
    bob: EditorSpot;
    draws: [number, number];
    /** The step in the file once each typed on where they were. */
    saved: string;
    shown: [string, string];
  };
  /** Keys typed with no pause while the file changed. */
  racing: {
    /** The step's words in the file, and those on Alice's page. */
    file: string;
    shown: string;
    /** What the editor says under its words, or ''. */
    status: string;
    keys: number;
  };
  /** The words of the open step changed in the file. */
  changed: { shown: string; status: string; editable: boolean; saved: string };
}

export interface EditorSpot {
  same: boolean;
  focused: boolean;
  caret: number;
}

type Until = <T>(what: string, read: () => Promise<T | null>, ms?: number) => Promise<T>;

const BLOCK = `document.querySelector('#editor .steps-text').closest('.mdx-block')`;
const EDITOR = `document.querySelector('#editor .steps-text .ProseMirror')`;
const STATUS = `document.querySelector('#editor .steps-text .cw-rich-status')`;

export async function followPhase(
  { alice, bob, file }: { alice: Cdp; bob: Cdp; file: string },
  until: Until,
  step: (what: string) => void,
): Promise<FollowReading> {
  const read = () => readFileSync(file, 'utf8');
  const change = (from: string, to: string) => {
    const now = read();
    if (!now.includes(from)) throw new Error(`the file has no ${from}`);
    writeFileSync(file, now.replace(from, to));
  };
  const saved = () => /<p>(The mill.*?)<\/p>/.exec(read())?.[1] ?? '';
  const tapEdit = (tab: Cdp) => tab.evaluate(`${BLOCK}.querySelector('.mdx-edit').click(); true`);
  const shown = async (tab: Cdp) => String(await tab.evaluate(`${EDITOR}?.textContent`));
  const status = async (tab: Cdp) =>
    String(await tab.evaluate(`${STATUS}.hidden ? '' : ${STATUS}.textContent`));
  const hears = (tab: Cdp, words: string) =>
    until(`the page to hear ${words}`, async () =>
      tab.evaluate(`window.stepsSource.text().includes(${JSON.stringify(words)}) || null`),
    );
  const openAt = async (tab: Cdp, at: number) => {
    await tab.evaluate(`(() => {
      window.heldFrames = [];
      window.realFrame ??= window.requestAnimationFrame;
      window.requestAnimationFrame = (f) => window.heldFrames.push(f);
      return true;
    })()`);
    await tapEdit(tab);
    await until('the editor in the step', async () => tab.evaluate(`!!${EDITOR} || null`));
    await tab.evaluate(`(() => {
      window.stepsEditor = ${EDITOR};
      window.stepsEditor.focus();
      const words = document.createTreeWalker(window.stepsEditor, NodeFilter.SHOW_TEXT).nextNode();
      getSelection().collapse(words, ${at});
      window.requestAnimationFrame = window.realFrame;
      for (const f of window.heldFrames) f(performance.now());
      return true;
    })()`);
    await until('the caret in the step', async () =>
      tab.evaluate(`getSelection().anchorOffset === ${at} || null`),
    );
  };
  const spot = async (tab: Cdp) =>
    (await tab.evaluate(`(() => ({
      same: window.stepsEditor === ${EDITOR} && window.stepsEditor.isConnected,
      focused: document.activeElement === window.stepsEditor,
      caret: window.stepsEditor.contains(getSelection().anchorNode)
        ? getSelection().anchorOffset
        : -1,
    }))()`)) as EditorSpot;
  const draws = async (tab: Cdp) => Number(await tab.evaluate('window.stepsDraws'));

  step('Alice and Bob open the doc’s editor on one step');
  const words = saved();
  await openAt(alice, 'The mill'.length);
  await openAt(bob, words.length - 1);
  const drew = [await draws(alice), await draws(bob)] as const;
  step('the file changes above, below and around that step');
  writeFileSync(
    file,
    read()
      .replace('opens at noon', 'opens at dusk')
      .replace('Herons nest', 'Gulls nest')
      .replace('<Steps id="mill">', 'The tide is in.\n\n<Steps id="mill">'),
  );
  await hears(alice, 'opens at dusk');
  await hears(bob, 'opens at dusk');
  const spots = { alice: await spot(alice), bob: await spot(bob) };
  for (const ch of ' old') await alice.send('Input.insertText', { text: ch });
  for (const ch of ' daily') await bob.send('Input.insertText', { text: ch });
  const want = words.length + ' old daily'.length;
  await until('both to be in the file', async () => (saved().length === want ? true : null)).catch(
    (err) => step(String(err)),
  );
  await until('both on both pages', async () =>
    (await shown(alice)).length === want && (await shown(bob)).length === want ? true : null,
  ).catch((err) => step(String(err)));
  const around: FollowReading['around'] = {
    ...spots,
    draws: [(await draws(alice)) - drew[0], (await draws(bob)) - drew[1]],
    saved: saved(),
    shown: [await shown(alice), await shown(bob)],
  };
  await tapEdit(bob);

  step('Alice types with no pause while the file changes');
  change('opens at dusk', 'opens at dawn');
  let keys = 0;
  const typeUntil = async (done: () => Promise<boolean>, most: number) => {
    for (; keys < most && !(await done()); keys++)
      await alice.send('Input.insertText', { text: 'abcdefghij'[keys % 10] as string });
  };
  const heard = async () =>
    (await alice.evaluate(`window.stepsSource.text().includes('opens at dawn')`)) === true;
  // The file may lose to keys the server had not written yet. Then this stops
  // at the last key, and every key is in the file.
  await typeUntil(heard, 200);
  const after = keys + 5;
  await typeUntil(async () => false, after);
  await until('the keys in the file, or the word that they are not', async () =>
    (await status(alice)) !== '' || saved() === (await shown(alice)) ? true : null,
  ).catch((err) => step(String(err)));
  const racing = { file: saved(), shown: await shown(alice), status: await status(alice), keys };
  await tapEdit(alice);

  step('the words of the open step change in the file');
  const last = saved();
  await until('the file and the page to agree', async () =>
    alice.evaluate(`window.stepsSource.text().includes(${JSON.stringify(last)}) || null`),
  );
  await openAt(alice, 'The mill'.length);
  const open = await shown(alice);
  if (open !== last) step(`the editor opened on other words: ${open}`);
  change('The mill', 'The mill by the weir');
  await hears(alice, 'by the weir');
  await alice.send('Input.insertText', { text: 'x' });
  const changed = {
    shown: (await shown(alice)) === open ? 'as they were' : await shown(alice),
    status: await status(alice),
    editable: (await alice.evaluate(`${EDITOR}.isContentEditable`)) === true,
    saved: saved() === last.replace('The mill', 'The mill by the weir') ? 'the file’s' : saved(),
  };
  await tapEdit(alice);
  return { around, racing, changed };
}
