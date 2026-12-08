/**
 * A doc's comments drawer as a module of the page's right panel
 * (`doc/comments-panel.ts`): it waits for the chat to build a panel, moves
 * in, starts open only where the panel docks, follows the newest mount's
 * hooks, is dismissed by the panel's Close the way the drawer's own Close
 * dismisses it, goes back into the doc's grid when the chat is torn down,
 * and moves into the next panel the chat builds.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommentsDrawer } from '../src/doc/comments-panel.ts';
import type { RightPanel } from '../src/right-panel/right-panel.ts';

// The drawer's state is one per document, so each case loads the modules
// fresh rather than sharing the test document's state with the last case.
let M: {
  comments: typeof import('../src/doc/comments-panel.ts');
  registry: typeof import('../src/right-panel/page-panel.ts');
  panel: typeof import('../src/right-panel/right-panel.ts');
};
const doc = document;
const was = Object.getOwnPropertyDescriptor(window, 'innerWidth');

beforeEach(async () => {
  vi.resetModules();
  M = {
    comments: await import('../src/doc/comments-panel.ts'),
    registry: await import('../src/right-panel/page-panel.ts'),
    panel: await import('../src/right-panel/right-panel.ts'),
  };
});

afterEach(() => {
  doc.body.replaceChildren();
  if (was) Object.defineProperty(window, 'innerWidth', was);
});

interface Calls {
  closes: number;
  dismisses: number;
}

/** A review-chrome mount's hooks over the page's drawer. `open` is the
 *  drawer's state; close keeps the stored choice, dismiss is the reader's. */
function mount(els: Elements, open: boolean): { calls: Calls; drawer: CommentsDrawer } {
  const calls = { closes: 0, dismisses: 0 };
  els.open = open;
  const drawer: CommentsDrawer = {
    doc,
    pane: els.pane,
    shell: els.shell,
    toggle: els.toggle,
    count: els.count,
    isOpen: () => els.open,
    close: () => {
      calls.closes++;
      els.open = false;
    },
    dismiss: () => {
      calls.dismisses++;
      els.open = false;
    },
    measure: () => {},
  };
  return { calls, drawer };
}

interface Elements {
  shell: HTMLElement;
  pane: HTMLElement;
  after: HTMLElement;
  toggle: HTMLButtonElement;
  count: HTMLElement;
  open: boolean;
}

/** The page's drawer markup, `px` wide: the panel docks over 1100. */
function page(px = 1180): Elements {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: px });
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
  return { shell, pane, after, toggle, count, open: false };
}

function chat(): { panel: RightPanel; host: HTMLElement } {
  const host = doc.createElement('div');
  doc.body.append(host);
  const frame = doc.createElement('section');
  host.attachShadow({ mode: 'open' }).append(frame);
  const panel = M.panel.createRightPanel({ doc, frame });
  frame.prepend(panel.strip);
  panel.add({ id: 'chat', label: 'Lead chat', icon: '', body: doc.createElement('div'), rank: 2 });
  const published = { panel, host };
  M.registry.publishPagePanel(doc, published);
  return published;
}

describe("the doc's comments in the right panel", () => {
  it('wait for the panel, then move in as a tab before the chat with the count beside it', () => {
    const els = page();
    M.comments.commentsIntoPanel(mount(els, false).drawer);
    expect(els.pane.parentElement).toBe(els.shell);
    const { panel, host } = chat();
    expect(els.pane.parentElement).toBe(host);
    expect(els.pane.slot).toBe('comments');
    expect(els.shell.hasAttribute('data-rp-comments')).toBe(true);
    const tabs = [...(host.shadowRoot?.querySelectorAll<HTMLElement>('.rp-tab') ?? [])];
    expect(tabs.map((t) => t.dataset.tab)).toEqual(['comments', 'chat']);
    expect(tabs[0]?.querySelector('.rp-n')?.textContent).toBe('3');
    expect(panel.open()).toBe(false);
  });

  it('start open where the panel docks beside the doc', () => {
    const els = page();
    const { calls, drawer } = mount(els, true);
    M.comments.commentsIntoPanel(drawer);
    const { panel } = chat();
    expect(panel.showing('comments')).toBe(true);
    expect(calls.closes).toBe(0);
  });

  it('wait to be asked where the panel would be a sheet over the doc, keeping the stored choice', () => {
    const els = page(430);
    const { calls, drawer } = mount(els, true);
    M.comments.commentsIntoPanel(drawer);
    const { panel } = chat();
    expect(panel.open()).toBe(false);
    expect(calls.closes).toBe(1);
    expect(calls.dismisses).toBe(0);
  });

  it("are dismissed by the panel's Close, as the drawer's own Close dismisses them", () => {
    const els = page();
    const { calls, drawer } = mount(els, true);
    const inPanel = M.comments.commentsIntoPanel(drawer);
    const { panel } = chat();
    inPanel.setOn(true);
    panel.close.click();
    expect(calls.dismisses).toBe(1);
    expect(calls.closes).toBe(0);
    expect(panel.open()).toBe(false);
  });

  it("follow the newest mount's hooks when the reader opens another doc", () => {
    const els = page();
    const first = mount(els, true);
    M.comments.commentsIntoPanel(first.drawer);
    const { panel } = chat();
    const second = mount(els, true);
    M.comments.commentsIntoPanel(second.drawer).setOn(true);
    expect(panel.showing('comments')).toBe(true);
    panel.close.click();
    expect(second.calls.dismisses).toBe(1);
    expect(first.calls.dismisses).toBe(0);
  });

  it("go back into the doc's grid, where they were, when the chat is torn down", () => {
    const els = page();
    M.comments.commentsIntoPanel(mount(els, false).drawer);
    const p = chat();
    M.registry.retractPagePanel(doc, p);
    p.host.remove();
    expect(els.pane.parentElement).toBe(els.shell);
    expect(els.pane.nextElementSibling).toBe(els.after);
    expect(els.pane.hasAttribute('slot')).toBe(false);
    expect(els.shell.hasAttribute('data-rp-comments')).toBe(false);
  });

  it('move into the next panel the chat builds', () => {
    const els = page();
    M.comments.commentsIntoPanel(mount(els, false).drawer);
    const first = chat();
    M.registry.retractPagePanel(doc, first);
    first.host.remove();
    const second = chat();
    expect(els.pane.parentElement).toBe(second.host);
    expect(els.shell.hasAttribute('data-rp-comments')).toBe(true);
    expect(second.panel.has('comments')).toBe(true);
  });
});
