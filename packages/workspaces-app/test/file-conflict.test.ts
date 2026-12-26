/**
 * The conflict frame on the page: who hears it, and the notice it puts up.
 * Where the notice sits, and that nothing moves, needs a browser:
 * `file-conflict-browser.test.ts`.
 */
import type { ConnectionStatus, FeedbackClient } from '@claude-workspaces/core';
import * as encoding from 'lib0/encoding';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { mountFileConflictNotice } from '../src/doc/file-conflict-notice.ts';
import { onFileConflict, trackFileConflicts } from '../src/file-conflict.ts';
import { showStaleNotice } from '../src/stale-client.ts';
import {
  TAG,
  drawn,
  file,
  hooks,
  on,
  settle,
  sourceOf,
  useSourcePages,
} from './mdx-component-source-pages.ts';

/** A doc's client whose socket the test opens and feeds by hand. */
function tracked(ydoc = new Y.Doc()) {
  let ws = new EventTarget();
  let status: (s: ConnectionStatus) => void = () => {};
  trackFileConflicts({
    ydoc,
    get ws() {
      return ws;
    },
    onStatus(cb: (s: ConnectionStatus) => void) {
      status = cb;
      cb('connecting');
    },
  } as unknown as FeedbackClient);
  const connect = () => {
    ws = new EventTarget();
    status('open');
  };
  connect();
  const receive = (kind: number, body: string) => {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, kind);
    encoding.writeVarString(enc, body);
    const data = encoding.toUint8Array(enc).slice().buffer;
    ws.dispatchEvent(new MessageEvent('message', { data }));
  };
  return { ydoc, connect, receive, conflict: () => receive(5, '{"backup":true}') };
}

const notices = () => [...document.querySelectorAll<HTMLElement>('.file-conflict')];

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('the conflict frame', () => {
  it('reaches a listener once, on this socket and the next, and no other frame does', () => {
    const page = tracked();
    const heard = vi.fn();
    const stop = onFileConflict(page.ydoc, heard);
    page.receive(4, '{"role":"edit"}');
    page.receive(5, 'not json');
    expect(heard).not.toHaveBeenCalled();
    page.conflict();
    expect(heard.mock.calls).toEqual([[{ backup: true }]]);
    page.connect();
    page.conflict();
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
    page.conflict();
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it('reaches the listener after one that throws', () => {
    const page = tracked();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const heard = vi.fn();
    onFileConflict(page.ydoc, () => {
      throw new Error('Saltmarsh');
    });
    onFileConflict(page.ydoc, heard);
    page.conflict();
    expect(heard).toHaveBeenCalledTimes(1);
  });
});

describe('the notice', () => {
  it('shows one at a time, says what happened to the file’s version, and is dismissed', () => {
    const page = tracked();
    mountFileConflictNotice(page.ydoc);
    expect(notices()).toHaveLength(0);
    page.conflict();
    page.conflict();
    expect(notices()).toHaveLength(1);
    expect(notices()[0]?.textContent).toContain('saved as a backup');
    page.receive(5, '{"backup":false}');
    expect(notices()).toHaveLength(1);
    expect(notices()[0]?.textContent).toContain('could not be saved');
    notices()[0]?.querySelector('button')?.click();
    expect(notices()).toHaveLength(0);
    page.conflict();
    expect(notices()).toHaveLength(1);
  });

  it('goes when the page leaves the doc', () => {
    const page = tracked();
    mountFileConflictNotice(page.ydoc);
    page.conflict();
    page.ydoc.destroy();
    expect(notices()).toHaveLength(0);
  });

  it('does not keep “New version available” from showing', () => {
    const page = tracked();
    mountFileConflictNotice(page.ydoc);
    page.conflict();
    showStaleNotice(document, () => {});
    showStaleNotice(document, () => {});
    expect(document.querySelectorAll('.stale-client:not(.file-conflict)')).toHaveLength(1);
  });
});

describe('a component’s source', () => {
  useSourcePages();

  it('hears each conflict once, until it stops or its mount ends', async () => {
    const heard: string[] = [];
    hooks.onMount = (m) => {
      if (m.page === 'mine') m.source?.onFileConflict((c) => heard.push(`${m.hash} ${c.backup}`));
      return undefined;
    };
    const { mine } = await drawn();
    const page = tracked(mine);
    const stop = sourceOf('mine').onFileConflict(() => heard.push('second'));
    page.conflict();
    expect(heard).toEqual(['a true', 'second']);
    stop();
    page.conflict();
    expect(heard).toEqual(['a true', 'second', 'a true']);
    // A new build mounts in its place: only the mount on show hears.
    const old = sourceOf('mine');
    file(mine, TAG, 'b');
    await settle(() => on('mine').at(-1)?.hash === 'b');
    page.conflict();
    expect(heard.slice(3)).toEqual(['b true']);
    old.onFileConflict(() => heard.push('late'));
    page.conflict();
    expect(heard.slice(4)).toEqual(['b true']);
  });
});
