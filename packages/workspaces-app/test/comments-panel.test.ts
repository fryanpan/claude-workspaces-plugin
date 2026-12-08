/**
 * A doc's comments drawer as a module of the page's right panel
 * (`doc/comments-panel.ts`): it moves into the panel when the chat builds
 * one, goes back into the doc's grid when the chat is torn down, and moves
 * into the next panel the chat builds.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { commentsIntoPanel } from '../src/doc/comments-panel.ts';
import { publishPagePanel, retractPagePanel } from '../src/right-panel/page-panel.ts';
import { type RightPanel, createRightPanel } from '../src/right-panel/right-panel.ts';

let doc: Document;

function page() {
  doc = document.implementation.createHTMLDocument('doc');
  const shell = doc.createElement('div');
  shell.id = 'shell';
  const main = doc.createElement('main');
  const pane = doc.createElement('aside');
  pane.id = 'threads-pane';
  const after = doc.createElement('footer');
  shell.append(main, pane, after);
  const toggle = doc.createElement('button');
  const count = doc.createElement('span');
  count.textContent = '3';
  toggle.append(count);
  doc.body.append(toggle, shell);
  let open = false;
  commentsIntoPanel({
    doc,
    pane,
    shell,
    toggle,
    count,
    isOpen: () => open,
    close: () => {
      open = false;
    },
    measure: () => {},
  });
  return { shell, pane, after };
}

function chat(): { panel: RightPanel; host: HTMLElement } {
  const host = doc.createElement('div');
  doc.body.append(host);
  const frame = doc.createElement('section');
  host.attachShadow({ mode: 'open' }).append(frame);
  const panel = createRightPanel({ doc, frame });
  panel.add({ id: 'chat', label: 'Lead chat', icon: '', body: doc.createElement('div'), rank: 2 });
  const published = { panel, host };
  publishPagePanel(doc, published);
  return published;
}

afterEach(() => {
  doc?.body.replaceChildren();
});

describe("the doc's comments in the right panel", () => {
  it('move into the panel as a tab before the chat', () => {
    const { shell, pane } = page();
    const { panel, host } = chat();
    expect(pane.parentElement).toBe(host);
    expect(pane.slot).toBe('comments');
    expect(shell.hasAttribute('data-rp-comments')).toBe(true);
    expect(panel.has('comments')).toBe(true);
  });

  it("go back into the doc's grid, where they were, when the chat is torn down", () => {
    const { shell, pane, after } = page();
    const p = chat();
    retractPagePanel(doc, p);
    p.host.remove();
    expect(pane.parentElement).toBe(shell);
    expect(pane.nextElementSibling).toBe(after);
    expect(pane.hasAttribute('slot')).toBe(false);
    expect(shell.hasAttribute('data-rp-comments')).toBe(false);
  });

  it('move into the next panel the chat builds', () => {
    const { shell, pane } = page();
    const first = chat();
    retractPagePanel(doc, first);
    first.host.remove();
    const second = chat();
    expect(pane.parentElement).toBe(second.host);
    expect(shell.hasAttribute('data-rp-comments')).toBe(true);
    expect(second.panel.has('comments')).toBe(true);
  });
});
