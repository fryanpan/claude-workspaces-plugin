/**
 * ── What each role may send on every kind of socket ──
 *
 * The HTTP half is `route-role-rules.ts`: whether a member may open the
 * socket at all is the rule of the GET its upgrade arrives on. This file is
 * the other half, what the member may SEND once it is open, in the same
 * vocabulary (`view`, `comment`, `edit`, `owner`).
 *
 * A socket kind no member can open (`recall`, the voice sockets) is `owner`:
 * its upgrade path is not share-visible, and its own route refuses a visitor.
 * `test/role-rules-complete.test.ts` fails when `SOCKET_KINDS`
 * (`socket-handlers.ts`) or a `MSG_*` kind in `yjs-protocol.ts` has no rule
 * here, and `test/role-rules-enforced.test.ts` sends each Yjs frame kind as
 * each role.
 */
import type { RoleNeed } from './route-role-rules.ts';
import type { SocketKind } from './socket-handlers.ts';

export interface SocketRule {
  /** What a frame from the client needs. Below it, the socket only listens. */
  readonly send: RoleNeed;
  /** Where the rule is enforced, for the reader. */
  readonly enforcedBy: string;
}

export const SOCKET_ROLE_RULES: Readonly<Record<SocketKind, SocketRule>> = {
  // A doc or board's Yjs socket. Per frame: `YJS_FRAME_RULES` below.
  yjs: { send: 'view', enforcedBy: 'YJS_FRAME_RULES, socket-write-gate.ts' },
  // A meeting's microphone: what is said is transcribed for agents.
  audio: { send: 'edit', enforcedBy: 'routes/upgrade-stream.ts: readOnly below edit' },
  // A frame sent to an attached app is a write to it.
  app: { send: 'edit', enforcedBy: 'routes/app-socket.ts: readOnly below edit' },
  // The vendor's transcript callback; its own token, no member reaches it.
  recall: { send: 'owner', enforcedBy: 'recall-callback gate' },
  // Voice feedback on a page: spoken words reach the page's agent as they are
  // said, before any comment holds them. A share or collab visitor is
  // refused; a widget-door token holder needs edit.
  voice: {
    send: 'edit',
    enforcedBy: 'routes/upgrade-stream.ts refuses visitors; WIDGET_DOOR_ROLE_RULES',
  },
  // Speaking to an agent. Trusted-local; the upgrade refuses a visitor.
  spoken: { send: 'owner', enforcedBy: 'routes/upgrade-stream.ts: refuses visitors' },
  'app-voice': { send: 'owner', enforcedBy: 'app-voice/gate.ts' },
  // An attached app's shared state: a write is an edit, and agents read it.
  // The upgrade sets `canWrite` from the token's role AND the member's level
  // as it is then; the relay refuses every write without it.
  'app-state': {
    send: 'edit',
    enforcedBy: 'app-state/gate.ts, routes/upgrade-stream.ts: canWrite; app-state/relay.ts',
  },
};

/**
 * The Yjs socket's frames, by the `MSG_*` kind in `yjs-protocol.ts` and, for
 * a sync frame, its step. A kind with no entry is dropped (`onMessage`'s
 * default branch), so an unknown frame refuses.
 *
 * `sync-step2` and `sync-update` need `edit`, held by the socket write gate
 * (`socket-write-gate.ts`, `dropsUnderEnforce`). A commenter writes no frame:
 * their comments go through the thread routes and are held until an editor
 * releases them (`held-threads.ts`).
 */
export const YJS_FRAME_RULES: Readonly<Record<string, RoleNeed>> = {
  // MSG_SYNC, step 1: the client asking what it is missing. A read.
  'sync-step1': 'view',
  'sync-step2': 'edit',
  'sync-update': 'edit',
  // MSG_AWARENESS: presence. The server stamps the name (`presence-identity.ts`).
  awareness: 'view',
  // MSG_PROBE: a liveness ping, answered with itself.
  probe: 'view',
  // MSG_RESET, MSG_ACCESS and MSG_FILE_CONFLICT are sent by the server only.
  // A client frame of such a kind is not one `onMessage` handles, so it is dropped.
  reset: 'owner',
  access: 'owner',
  'file-conflict': 'owner',
};

/** Which `YJS_FRAME_RULES` entries each `MSG_*` kind's frames are judged by. */
export const YJS_MSG_FRAMES: Readonly<Record<string, readonly string[]>> = {
  MSG_SYNC: ['sync-step1', 'sync-step2', 'sync-update'],
  MSG_AWARENESS: ['awareness'],
  MSG_PROBE: ['probe'],
  MSG_RESET: ['reset'],
  MSG_ACCESS: ['access'],
  MSG_FILE_CONFLICT: ['file-conflict'],
};
