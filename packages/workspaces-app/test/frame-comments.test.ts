/**
 * The Comments tab on a mock's or an app's page (`frame-comments.ts`): the
 * mock's threads listed in the right panel from the page's own socket, live;
 * a thread picked here sent to the frame, a pin tapped there opening its
 * thread here, and the bar's Comments button opening and closing the tab.
 * The frame and the socket are stand-ins; the doc is a real Yjs doc.
 */
import { type FeedbackClient, type User, createThread } from '@claude-workspaces/core';
import * as encoding from 'lib0/encoding';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { type HostEnv, hostMock } from '../../widget/src/mock-host.ts';
import { MSG_ACCESS } from '../src/doc-access.ts';
import { mountFrameComments } from '../src/right-panel/frame-comments.ts';
import { publishPagePanel, retractPagePanel } from '../src/right-panel/page-panel.ts';
import { type RightPanel, createRightPanel } from '../src/right-panel/right-panel.ts';

const ALICE: User = { id: 'u-alice', name: 'Alice', kind: 'known', color: '#2e7dd7' };
const BOB: User = { id: 'u-bob', name: 'Bob', kind: 'known', color: '#0a7b83' };

let ydoc: Y.Doc;
const doc = document;
/** Takes the case's mount down, so the next case's panel is not adopted by it. */
let unmount: () => void = () => {};
let panel: RightPanel;
let page: { panel: RightPanel; host: HTMLElement };
let bar: HTMLButtonElement;
/** What the page posted to the frame, and the frame's own window. */
let posted: Array<{ msg: unknown; origin: string }>;
let frameWin: { postMessage: (msg: unknown, origin: string) => void };
let sockets: string[];
/** Taps on the bar that reached `mock-host.ts`'s own handler. */
let frameViewTaps: number;
/** The page's doc socket, which the server's frames arrive on. */
let socket: EventTarget;
/** The server telling this socket its access level (`doc-access.ts`). */
const accessFrame = (role: string): void => {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MSG_ACCESS);
  encoding.writeVarString(enc, JSON.stringify({ role, mode: 'enforce' }));
  const data = encoding.toUint8Array(enc).slice().buffer;
  socket.dispatchEvent(new MessageEvent('message', { data }));
};

function thread(id: string, text: string, by: User = BOB): void {
  createThread(ydoc, {
    threadId: id,
    anchor: {
      kind: 'element',
      fingerprint: { tag: 'button', text: 'Pay' } as never,
      snippet: { text: 'Pay £18.40' },
    },
    createdBy: by,
    firstComment: { id: `c-${id}`, text },
  });
}

const cards = () =>
  [...doc.querySelectorAll<HTMLElement>('.frame-threads .thread')].map((c) => c.dataset.threadId);
const flush = () => new Promise((r) => requestAnimationFrame(() => r(null)));
const fromFrame = (data: unknown, source: unknown = frameWin, origin = 'null') =>
  window.dispatchEvent(new MessageEvent('message', { data, source: source as Window, origin }));

beforeEach(() => {
  ydoc = new Y.Doc();
  posted = [];
  sockets = [];
  frameViewTaps = 0;
  socket = new EventTarget();
  frameWin = { postMessage: (msg, origin) => posted.push({ msg, origin }) };
  history.replaceState(null, '', '/workspaces/w-harbor/mockups/d-ferry');
  bar = doc.createElement('button');
  bar.innerHTML = '<span>Comments</span><span data-cw-new hidden></span>';
  bar.addEventListener('click', () => frameViewTaps++);
  const frameEl = document.createElement('section');
  document.body.append(bar, frameEl);
  panel = createRightPanel({ doc: document, frame: frameEl });
  frameEl.prepend(panel.strip);
  panel.add({
    id: 'chat',
    label: 'Lead chat',
    icon: '',
    body: document.createElement('div'),
    rank: 2,
  });
  const iframe = {
    src: 'http://localhost:3000/workspaces/w-harbor/mockups/d-ferry?cw-frame=1',
    sandbox: { contains: () => false },
    contentWindow: frameWin,
    ownerDocument: document,
  } as unknown as HTMLIFrameElement;
  thread('t-pay', 'Show the bike fee before this button');
  unmount = mountFrameComments({
    doc,
    workspaceId: 'w-harbor',
    docId: 'd-ferry',
    user: ALICE,
    bar,
    frame: () => iframe,
    connect: (url) => {
      sockets.push(url);
      return {
        ydoc,
        ws: socket,
        onReady: (cb: () => void) => cb(),
        onStatus: (cb: (s: string) => void) => cb('open'),
        close: () => {},
      } as unknown as FeedbackClient;
    },
  });
  page = { panel, host: doc.createElement('div') };
  doc.body.append(page.host);
  publishPagePanel(doc, page);
});

afterEach(() => {
  unmount();
  retractPagePanel(doc, page);
  doc.body.innerHTML = '';
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("a mock's comments in the right panel", () => {
  it("lists the mock's threads from the page's own socket, and one made anywhere joins them", async () => {
    expect(sockets).toEqual(['ws://localhost:3000/workspaces/w-harbor/docs/d-ferry/y']);
    expect(panel.has('comments')).toBe(true);
    expect(cards()).toEqual(['t-pay']);
    expect(doc.querySelector('.rp-tab[data-tab="comments"] .rp-n')?.textContent).toBe('1');
    thread('t-seat', 'Which side gets the sun?');
    await flush();
    expect(cards().sort()).toEqual(['t-pay', 't-seat']);
    expect(doc.querySelector('.rp-tab[data-tab="comments"] .rp-n')?.textContent).toBe('2');
  });

  it('tells the frame it lists the threads, at once and on each page the frame loads', () => {
    expect(posted).toEqual([{ msg: { cw: 'host-list' }, origin: '*' }]);
    fromFrame({ cw: 'frame-start' });
    expect(posted.at(-1)).toEqual({ msg: { cw: 'host-list' }, origin: '*' });
  });

  it('sends a thread picked here to the frame, which rings its pin', () => {
    panel.setOn('comments', true);
    doc.querySelector<HTMLElement>('.frame-threads .thread[data-thread-id="t-pay"]')?.click();
    expect(posted.at(-1)).toEqual({ msg: { cw: 'thread', id: 't-pay' }, origin: '*' });
    expect(
      doc.querySelector('.frame-threads .thread[data-thread-id="t-pay"]')?.classList,
    ).toContain('active');
  });

  it('opens the thread of a pin tapped in the frame, and hears no other window or origin', () => {
    fromFrame({ cw: 'pin', thread: 't-pay' }, {});
    fromFrame({ cw: 'pin', thread: 't-pay' }, frameWin, 'https://riverbend.example');
    fromFrame({ cw: 'pin', thread: '"><b>' });
    expect(panel.isOn('comments')).toBe(false);
    fromFrame({ cw: 'pin', thread: 't-pay' });
    expect(panel.showing('comments')).toBe(true);
    expect(
      doc.querySelector('.frame-threads .thread[data-thread-id="t-pay"]')?.classList,
    ).toContain('active');
  });

  it("opens and closes the tab from the bar's Comments button, which no longer reaches the frame's view", () => {
    bar.click();
    expect(panel.showing('comments')).toBe(true);
    expect(bar.getAttribute('aria-pressed')).toBe('true');
    bar.click();
    expect(panel.isOn('comments')).toBe(false);
    expect(bar.getAttribute('aria-pressed')).toBe('false');
    expect(frameViewTaps).toBe(0);
  });

  it("keeps the bar's button on while the comments show, whatever the frame's own view says late", () => {
    // The real host around the frame, hearing the frame through `say`.
    let say: (ev: MessageEvent) => void = () => {};
    const placeholder = doc.createElement('iframe');
    doc.body.append(placeholder);
    const script = doc.createElement('script');
    script.dataset.docId = 'd-ferry';
    hostMock({
      script,
      placeholder,
      bar,
      location: { host: 'localhost:3000', protocol: 'http:' },
      storage: () => localStorage,
      session: () => sessionStorage,
      onMessage: (fn) => {
        say = fn;
      },
    } as Partial<HostEnv> as HostEnv);
    const frame = doc.querySelector('iframe');
    const viewShut = {
      source: frame?.contentWindow ?? null,
      data: { cw: 'comments-state', open: false, fresh: false },
      ports: [],
    } as unknown as MessageEvent;

    panel.setOn('comments', true);
    say(viewShut);
    expect(bar.getAttribute('aria-pressed')).toBe('true');

    // With the panel gone the frame's view has the bar again.
    retractPagePanel(doc, page);
    expect(bar.getAttribute('aria-pressed')).toBe('false');
    say({ ...viewShut, data: { cw: 'comments-state', open: true } } as MessageEvent);
    expect(bar.getAttribute('aria-pressed')).toBe('true');
  });

  it('offers a Can view member no reply or resolve, as the doc page does', () => {
    accessFrame('view');
    expect(doc.body.classList).toContain('role-view');
    accessFrame('comment');
    expect(doc.body.classList).not.toContain('role-view');
  });

  it('gives the frame its own view back when the chat takes its panel down, and claims it again with the next', () => {
    retractPagePanel(doc, page);
    expect(posted.at(-1)).toEqual({ msg: { cw: 'host-unlist' }, origin: '*' });
    const before = posted.length;
    fromFrame({ cw: 'frame-start' });
    expect(posted.length).toBe(before);
    publishPagePanel(doc, page);
    expect(posted.at(-1)).toEqual({ msg: { cw: 'host-list' }, origin: '*' });
  });

  it('takes its list and its hold on the bar out of the panel when unmounted', () => {
    accessFrame('view');
    unmount();
    unmount = () => {};
    expect(doc.querySelector('.frame-threads')).toBeNull();
    expect(doc.body.classList).not.toContain('role-view');
    bar.click();
    expect(frameViewTaps).toBe(1);
  });
});
