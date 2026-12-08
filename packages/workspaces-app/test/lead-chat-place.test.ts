/**
 * The bar stops short of the comment widget's corner buttons, which load after
 * it. Driven through `createPlacer` with the boxes a 1180x820 board measures
 * (read off a real run of `lead-chat-heard-browser-driver.ts`): the agent
 * button ends at 74, and once the widget and its mic are in, the thread list
 * chip beside the comment button starts at 1060.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDock } from '../src/lead-chat/lead-chat-dock.ts';
import {
  CORNER_ROOM,
  type LeadChatPlacer,
  createPlacer,
} from '../src/lead-chat/lead-chat-place.ts';

const VW = 1180;
const VH = 820;

const at = (el: Element, left: number, top: number, width: number, height: number): void => {
  el.getBoundingClientRect = () =>
    ({
      left,
      top,
      width,
      height,
      right: left + width,
      bottom: top + height,
      x: left,
      y: top,
    }) as DOMRect;
};

let placer: LeadChatPlacer | null = null;
let pane: HTMLElement | null = null;
const cleanups: Array<() => void> = [];

function placeBar(vw = VW): HTMLElement {
  for (const [key, value] of [
    ['innerWidth', vw],
    ['innerHeight', VH],
  ] as const) {
    const was = Object.getOwnPropertyDescriptor(window, key);
    Object.defineProperty(window, key, { configurable: true, value });
    cleanups.push(() =>
      was
        ? Object.defineProperty(window, key, was)
        : delete (window as unknown as Record<string, unknown>)[key],
    );
  }
  const button = document.createElement('button');
  at(button, 30, 748, 44, 44);
  const bar = document.createElement('button');
  const panel = document.createElement('section');
  panel.hidden = true;
  pane = panel;
  const list = document.createElement('div');
  document.body.append(button, bar, panel);
  cleanups.push(() => {
    button.remove();
    bar.remove();
    panel.remove();
  });
  const dock = createDock({
    doc: document,
    grip: document.createElement('div'),
    storage: null,
    onResize: () => {},
  });
  placer = createPlacer({
    doc: document,
    win: window,
    placement: 'dock',
    button,
    bar,
    pane: panel,
    list,
    dock,
  });
  placer.place();
  return bar;
}

/** A widget on the page, drawn as far as its comment button. */
function addWidget(): ShadowRoot {
  const widget = document.createElement('claude-feedback-widget');
  const root = widget.attachShadow({ mode: 'open' });
  const fab = document.createElement('button');
  fab.className = 'fab';
  at(fab, 1114, 754, 48, 48);
  root.append(fab);
  document.body.append(widget);
  cleanups.push(() => widget.remove());
  return root;
}

/** The mic arrives, and the thread list moves beside the comment button. */
function addSideChip(root: ShadowRoot): void {
  const chip = document.createElement('button');
  chip.className = 'fab-list side';
  at(chip, 1060, 756, 44, 44);
  root.prepend(chip);
}

const barRight = (bar: HTMLElement): number =>
  Number.parseFloat(bar.style.left) + Number.parseFloat(bar.style.width);

describe('the bar beside a widget that loads after it', () => {
  afterEach(() => {
    placer?.stop();
    placer = null;
    for (const undo of cleanups.splice(0).reverse()) undo();
  });

  it('keeps the default room while no widget is on the page', () => {
    const bar = placeBar();
    expect(barRight(bar)).toBe(VW - CORNER_ROOM + 12 - 8);
  });

  it('steps back from the widget the moment it arrives, without waiting for the chat to draw', async () => {
    const bar = placeBar();
    addWidget();
    await vi.waitFor(() => expect(barRight(bar)).toBe(1114 - 8));
  });

  it('steps back again when the mic moves the thread list beside the comment button', async () => {
    const bar = placeBar();
    const root = addWidget();
    await vi.waitFor(() => expect(barRight(bar)).toBe(1114 - 8));
    addSideChip(root);
    await vi.waitFor(() => expect(barRight(bar)).toBe(1060 - 8));
  });
});

describe("the open panel under the page's top bar", () => {
  afterEach(() => {
    placer?.stop();
    placer = null;
    for (const undo of cleanups.splice(0).reverse()) undo();
  });

  /** A top bar 48px tall, marked the way every page marks its own. */
  const topBar = (): void => {
    const header = document.createElement('header');
    header.setAttribute('data-top-bar', '');
    at(header, 0, 0, VW, 48);
    document.body.prepend(header);
    cleanups.push(() => header.remove());
  };
  const open = (): HTMLElement => {
    if (!pane || !placer) throw new Error('placeBar first');
    pane.hidden = false;
    placer.place();
    return pane;
  };

  it('docks below the top bar on a wide screen, so the bar and its controls stay in reach', () => {
    topBar();
    placeBar();
    const p = open();
    expect(p.classList.contains('lc-dock')).toBe(true);
    expect(p.style.top).toBe('48px');
  });

  it('starts the narrow sheet below the top bar too', () => {
    topBar();
    placeBar(430);
    const p = open();
    expect(p.classList.contains('lc-sheet')).toBe(true);
    expect(p.style.top).toBe('48px');
  });

  /** An open task's header, also marked: at the top of the screen on a
   *  phone, under the board's bar wide. */
  const taskHead = (top: number): void => {
    const head = document.createElement('div');
    head.setAttribute('data-top-bar', '');
    at(head, 0, top, VW, 64);
    document.body.append(head);
    cleanups.push(() => head.remove());
  };

  it("starts the narrow sheet below an open task's header, which covers the bar", () => {
    topBar();
    taskHead(0);
    placeBar(430);
    expect(open().style.top).toBe('64px');
  });

  it("stays level with the bar wide, where the task's header sits under it", () => {
    topBar();
    taskHead(48);
    placeBar();
    expect(open().style.top).toBe('48px');
  });

  it('starts at the top of a page that has no top bar', () => {
    placeBar();
    expect(open().style.top).toBe('0px');
  });
});
