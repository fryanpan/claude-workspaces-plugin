import type { ConnectionStatus, FeedbackClient } from '@claude-workspaces/core';
import * as encoding from 'lib0/encoding';
import * as Y from 'yjs';

/** A doc's client whose socket the test opens and feeds by hand. Closing it
 *  destroys the doc, as core's does. */
export function fakeDocClient(ydoc = new Y.Doc()) {
  let ws = new EventTarget();
  const status: Array<(s: ConnectionStatus) => void> = [];
  const client = {
    ydoc,
    get ws() {
      return ws;
    },
    onStatus(cb: (s: ConnectionStatus) => void) {
      status.push(cb);
      cb('connecting');
    },
    close: () => ydoc.destroy(),
  } as unknown as FeedbackClient;
  const receive = (kind: number, body: string) => {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, kind);
    encoding.writeVarString(enc, body);
    const data = encoding.toUint8Array(enc).slice().buffer;
    ws.dispatchEvent(new MessageEvent('message', { data }));
  };
  return {
    client,
    ydoc,
    /** Open a socket, in place of the last one if there was one. */
    connect() {
      ws = new EventTarget();
      for (const cb of status) cb('open');
    },
    receive,
    conflict: () => receive(5, '{"backup":true}'),
  };
}

export const notices = () => [...document.querySelectorAll<HTMLElement>('.file-conflict')];
