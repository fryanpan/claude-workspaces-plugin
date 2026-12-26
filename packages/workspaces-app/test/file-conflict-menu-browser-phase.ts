/**
 * The part of `rich-text-browser-driver.ts` where the doc's file changes
 * while a component's editor is open and its formatting menu is at the foot
 * of the page, where the file-change notice shows first.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import type { Cdp } from '../../../scripts/headless-chrome.ts';

export interface ConflictMenuReading {
  viewport: number;
  /** A tap in the middle of Bold would press it, with the notice up. */
  boldTappable: boolean;
  /** The notice lies over the menu, and would at the foot of the page. */
  coversMenu: boolean;
  wouldCoverMenu: boolean;
  /** The notice lies over the line being typed. */
  coversLine: boolean;
  inWindow: boolean;
}

const NOTICE = `document.querySelector('.file-conflict')`;

export async function conflictOverMenu(
  tab: Cdp,
  viewport: number,
  file: string,
  hasPendingWrite: () => boolean,
  until: <T>(what: string, read: () => Promise<T | null>) => Promise<T>,
): Promise<ConflictMenuReading> {
  await tab.evaluate(`(() => {
    const menu = document.querySelector('.story-menu');
    menu.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:1000;background:#fff';
    document.querySelector('.story-host .ProseMirror').focus({ preventScroll: true });
    return true;
  })()`);
  await until('the menu at the foot of the page', async () =>
    tab.evaluate(`(!document.querySelector('.cw-rich-bar').hidden) || null`),
  );
  // One key the file does not have yet, then the file changes before the
  // server writes it. A slow runner that lost the window types another key.
  await until('a key waiting to be written', async () => {
    await tab.send('Input.insertText', { text: 'x' });
    const landed = readFileSync(file, 'utf8');
    if (!hasPendingWrite()) return null;
    writeFileSync(file, `${landed}\nSaltmarsh version ${viewport}\n`);
    return true;
  });
  await until('the notice', async () => tab.evaluate(`!!${NOTICE} || null`));
  return (await tab.evaluate(`(() => {
    const bar = ${NOTICE}, bold = document.querySelector('.cw-rich-bar [data-cmd="bold"]');
    const tappable = () => {
      const r = bold.getBoundingClientRect();
      return bold.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    };
    const overMenu = () => {
      const b = bar.getBoundingClientRect();
      const m = document.querySelector('.cw-rich-bar').getBoundingClientRect();
      return b.top < m.bottom && m.top < b.bottom;
    };
    const n = bar.getBoundingClientRect();
    const at = getSelection().focusNode;
    const l = (at instanceof Element ? at : at.parentElement).getBoundingClientRect();
    const read = {
      viewport: ${viewport},
      boldTappable: tappable(),
      coversMenu: overMenu(),
      coversLine: n.top < l.bottom && l.top < n.bottom,
      inWindow: n.left >= 0 && n.top >= 0 && n.right <= innerWidth && n.bottom <= innerHeight,
    };
    const was = bar.style.cssText;
    bar.style.cssText = '';
    const wouldCoverMenu = overMenu();
    bar.style.cssText = was;
    return { ...read, wouldCoverMenu };
  })()`)) as ConflictMenuReading;
}
