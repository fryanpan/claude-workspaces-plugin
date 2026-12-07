import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import {
  WIDGET_DOCK_HEIGHT_VAR,
  WIDGET_TAG,
  mountCommentButtons,
  wantsCommentButtons,
} from '../src/doc/doc-comment-buttons.ts';
import { MountScope } from '../src/mount-scope.ts';

/**
 * The doc page's corner buttons: one widget per mounted doc, pointed at that
 * doc, gone when the doc is, and never on a page opened as an embed. The
 * browser half — that the buttons draw in the corner — is
 * `doc-round-buttons-browser.test.ts`.
 */

afterEach(() => {
  for (const el of document.querySelectorAll(WIDGET_TAG)) el.remove();
});

const mount = (over: { search?: string; docId?: string; scope?: MountScope } = {}) => {
  const load = vi.fn(async () => undefined);
  const scope = over.scope ?? new MountScope();
  const el = mountCommentButtons({
    doc: document,
    workspaceId: 'w-1',
    docId: over.docId ?? 'd-riverbend',
    search: over.search ?? '',
    scope,
    load,
  });
  return { el, load, scope };
};

describe('the round comment buttons on a doc page', () => {
  it('puts one widget on the page for the doc on screen, in the board it was reached from', () => {
    const { el, load } = mount({ search: '?thread=t-1' });
    expect(document.querySelectorAll(WIDGET_TAG)).toHaveLength(1);
    expect(el?.getAttribute('doc-id')).toBe('d-riverbend');
    expect(el?.getAttribute('workspace-id')).toBe('w-1');
    expect(el?.getAttribute('identity-scope')).toBe('host');
    expect(load).toHaveBeenCalledWith(el);
  });

  it('points the widget at the canonical id when the page was opened by an alias', () => {
    const ydoc = new Y.Doc();
    ydoc.getMap('meta').set('docId', 'd-riverbend');
    const el = mountCommentButtons({
      doc: document,
      workspaceId: 'w-1',
      docId: 'riverbend-notes',
      ydoc,
      search: '',
      scope: new MountScope(),
      load: async () => undefined,
    });
    expect(el?.getAttribute('doc-id')).toBe('d-riverbend');
  });

  it('takes the widget off when the doc is torn down', () => {
    const { scope } = mount();
    scope.dispose();
    expect(document.querySelector(WIDGET_TAG)).toBeNull();
  });

  it('replaces the last doc’s widget rather than adding a second corner', () => {
    mount({ docId: 'd-riverbend' });
    mount({ docId: 'd-saltmarsh' });
    const all = [...document.querySelectorAll(WIDGET_TAG)];
    expect(all.map((e) => e.getAttribute('doc-id'))).toEqual(['d-saltmarsh']);
  });

  it('mounts nothing on a page opened as an embed', () => {
    const { el, load } = mount({ search: '?cw-frame=1&cw-embed=1' });
    expect(el).toBeNull();
    expect(load).not.toHaveBeenCalled();
    expect(document.querySelector(WIDGET_TAG)).toBeNull();
    expect(wantsCommentButtons('?cw-embed=1')).toBe(false);
    expect(wantsCommentButtons('?cw-embed=0')).toBe(true);
  });

  it('mounts nothing for a doc already navigated away from', () => {
    const scope = new MountScope();
    scope.dispose();
    const { el } = mount({ scope });
    expect(el).toBeNull();
    expect(document.querySelector(WIDGET_TAG)).toBeNull();
  });

  it('leaves the doc as it was when the widget chunk fails to load', async () => {
    const scope = new MountScope();
    const el = mountCommentButtons({
      doc: document,
      workspaceId: 'w-1',
      docId: 'd-riverbend',
      search: '',
      scope,
      load: () => Promise.reject(new Error('chunk')),
    });
    await Promise.resolve();
    expect(el?.isConnected).toBe(true);
  });

  it('copies the height of the widget’s own dock onto the page while the dock shows', async () => {
    const { el, scope } = mount();
    const root = document.documentElement;
    const reserved = () => root.style.getPropertyValue(WIDGET_DOCK_HEIGHT_VAR);
    const settle = () => new Promise((r) => setTimeout(r, 0));
    expect(reserved()).toBe('');
    // What widget-dock.ts writes as its bar appears, rewraps and goes.
    el?.style.setProperty('--cw-dock-h', '53px');
    await settle();
    expect(reserved()).toBe('53px');
    el?.style.setProperty('--cw-dock-h', '71px');
    await settle();
    expect(reserved()).toBe('71px');
    el?.style.setProperty('--cw-dock-h', '0px');
    await settle();
    expect(reserved()).toBe('');
    el?.style.setProperty('--cw-dock-h', '53px');
    await settle();
    scope.dispose();
    expect(reserved()).toBe('');
  });

  it('keeps the next doc’s dock height when the last doc is torn down after it mounts', async () => {
    const root = document.documentElement;
    const reserved = () => root.style.getPropertyValue(WIDGET_DOCK_HEIGHT_VAR);
    const settle = () => new Promise((r) => setTimeout(r, 0));
    const first = mount({ docId: 'd-riverbend' });
    first.el?.style.setProperty('--cw-dock-h', '53px');
    await settle();
    expect(reserved()).toBe('53px');
    // The page swaps docs: the next widget mounts, then the last scope goes.
    const next = mount({ docId: 'd-saltmarsh' });
    next.el?.style.setProperty('--cw-dock-h', '71px');
    await settle();
    first.el?.style.setProperty('--cw-dock-h', '40px');
    first.scope.dispose();
    await settle();
    expect(reserved()).toBe('71px');
    next.scope.dispose();
    expect(reserved()).toBe('');
  });
});
