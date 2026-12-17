# App state

An attached app can be multiplayer with one script tag. Every viewer sees
the same shared state, each viewer keeps a view of their own, a viewer can
follow another's view, and an agent whose member may edit the board changes
the shared state live.

```html
<script src="/widget/app-state.js"></script>
<script>
  const app = await cwApp.connect();
  app.on('state', (s) => drawLayers(s.layers ?? []));
  app.on('show', (view) => map.jumpTo(view));
  map.on('moveend', (e) =>
    app.setView({ center: map.getCenter(), zoom: map.getZoom() }, { user: !!e.originalEvent }));
  await app.push('layers', 'saltmarsh-ferries');
</script>
```

The design is the approved design doc on the task's board. Its three decisions:

1. Any agent whose member has edit access may write the shared state.
2. A share visitor gets live state, presence and follow, and cannot write.
3. The app's large data stays in the app's own files. Shared state holds
   only what people change, under the component state cap of 256 KB.

## Two halves: shared state and a view

| | Shared state | A view |
| --- | --- | --- |
| What | The app's data and how it works: a data layer added, a note pin | How one viewer sees it: pan, zoom, which layers show, a selection, an open popup |
| Whose | The doc's, one copy for everyone | One viewer's |
| Where it lives | The doc's Y.Doc, `componentStateMap(ydoc, 'app')` | That person's presence spot (`PresenceSpot.view`) |
| How it travels | `WS …/docs/<doc>/app-state?token=` | The host page's presence room |
| Who writes it | An editing viewer, or an agent whose member edits | The viewer, through their own host page |

A view never enters the doc, so one viewer's pan or layer toggle never moves
another's map unless that person follows them, and nothing about where people
look is kept once they leave. The app decides what its view holds; a map puts
its visible layers there, so a follower sees the leader's toggles too.

## Shared state: the socket

1. **The server writes a token into the frame.** When it serves an app's
   frame (`routes/apps.ts`) and the page names `/widget/app-state.js`, it
   writes `<script type="application/json" data-cw-app-state>` into the head
   (`app-state/seed.ts`): the socket's path, a token, its expiry, and the
   viewer it names. The host page holds none of it.
2. **The token names one doc, one board, one viewer and a role.** The format
   is `as1.<ws>.<doc>.<viewer>.<role>.<exp>`, signed through
   `auth/signed-token.ts` under its own key domain (`app-state/token.ts`). It
   lives 10 minutes; an open socket is sent a fresh one every 4.
3. **The role is decided at the serve and again at the upgrade.**
   `appStateViewerRole` (`app-state/gate.ts`) gives `edit` to the trusted
   local reader (unless sign-in is required and the page proved nobody) and to
   a board member whose role may edit docs, a share-link member with the edit
   role included. On a board whose roles mode is report-only a commenter or
   viewer edits doc text, and app state too (`appStateBelowEdit`, the same
   rule the serve's `refuseBelow` applies). Everybody else gets `view`. The upgrade (`routes/upgrade-stream.ts`) decides it
   again against the membership as it stands, and a socket writes only when
   both say `edit`. The relay reads the membership again before every write
   and every token refresh (`stillMayWrite`), so a member demoted, or a
   commenter whose board switched to enforce, while the socket is open has
   the next write refused `read_only`, is sent `ready` with
   `canWrite: false`, and is minted only `view` tokens from then on.
4. **The upgrade refuses** a request with no token (401), a token for
   another doc or board (401), and a page on another site (403,
   `refuseAppState`). A sandboxed frame's socket goes through its host page
   (`mock-relay-policy.ts` allows `…/docs/<this doc>/app-state` and no other).
5. **On the frame hostname the frame ticket carries the editor.** A frame
   served on the separate frame hostname brings the frame cookie, not the
   board's session, so on its own it proves nobody. When the host page's
   request proved an editor, the frame ticket it mints carries an `a` field
   with that person's id and name (`frame-ticket.ts`, the same ticket that
   carries app voice's `v`), and the frame's serve reads it as the viewer
   (`appStateFrameGrant`). A ticket without the field gets `view`.

The wire is `packages/core/src/app-state.ts`. The page sends `set`, `push`
and `delete` with a path and an id; the server answers `ok` or `error`
(`read_only`, `bad_message`, `refused`). On open it sends `ready` with the
state and whether this socket writes; after every change by anyone it sends
the whole state (`app-state/relay.ts`, one Yjs observer per doc). A message over 300 K characters is refused
unread, since no write can be that large.

## Agents

An agent reads and writes the same state through the component state tools,
`get_component_state` and `set_component_state` with component id `app`
(`routes/doc-component-agent.ts`). Every open socket gets the change at once.
A board agent's token may call these two verbs (`board-doc-edit-scope.ts`),
and its grant limits apply first: a view-only or comment-only agent is
refused with 403 before the route runs. This is decision 1: there is no
per-app writer list.

## A view, and following one

The host page is the frame's way into presence (`presence/mock-presence.ts`):

- `{cw:'app-view', view, user?}` from the frame goes into this person's
  spot. A view is any JSON value up to 2 KB (`parseAppView`); a larger one is
  dropped. Input inside the frame never reaches the host window, so only a
  view marked `user` (a move the viewer made) ends a follow. The client marks
  it when the app says so, and otherwise unless the view was set while a
  `show` ran or equals the view last shown: a map whose `moveend` fires after
  it showed a leader's view does not end the follow.
- A view shown before the app listened (the follower's host page posts it
  on the frame's load, before the socket is ready) is kept as `app.shown`
  and handed to the first `show` listener.
- A frame load clears the view from this person's spot, since the new page
  may not be the app.
- `{cw:'app-follow', key}` starts or stops a follow of the person with that
  presence key.
- A follower's host page is shown the leader's spot like any other; a spot
  with a view goes to the frame as `{cw:'at', view}`, which the client raises
  as `show`. `spotKey` includes the view, so a leader's pan is a new spot.
- `{cw:'app-people', people}` tells the frame who else is on this app (key,
  name, and whether this viewer follows them; no views), whenever that
  changes. It goes only to a frame that said `app-ready` since it last
  loaded, because it is posted to any origin and a frame may have navigated
  to an outside page. That stops a page that does not ask; a page that posts
  `app-ready` itself is told the names. The host page asks with `app-host`
  when it starts and on each frame load; the client answers with
  `app-ready` and its last view, and says `app-ready` on connect. On
  `app-ready` the host page posts a leader's view again, for an app that
  connected after the frame loaded.

A share visitor's host page loads no lead chat, so it joins presence through
its own small entry, `presence.js` (`src/presence-page.ts`). A visitor with
the view role sees the others, follows them and is seen, and cannot write.

## Open

- **Known limits.** A write is attributed to the viewer the token names,
  not checked against the cookie that opened the socket (it needs a leaked
  token). The 20-writes-a-second limit is per component, shared by every
  writer, and each write sends the whole state to every socket. A frame
  cookie names the first owner cookie that carries `a`, which may be an
  older person; the upgrade still judges the role. A refreshed token never
  rises above the role the socket opened with, so a member promoted
  mid-session writes only after the frame reloads.
- **No mounted helper.** The design's `mountLive` (bind DOM controls to
  state paths) is not built; an app calls `set` and listens for `state`.

## Where it lives

| What | File |
| --- | --- |
| Wire format, pure | `packages/core/src/app-state.ts` |
| Token | `packages/server/src/app-state/token.ts` |
| Who gets `edit`, and the upgrade's refusals | `packages/server/src/app-state/gate.ts` |
| Writing it into the frame | `packages/server/src/app-state/seed.ts` |
| One relay per doc: writes, fan-out, token refresh | `packages/server/src/app-state/relay.ts` |
| Views, follow and people on the host page | `packages/workspaces-app/src/presence/mock-presence.ts` |
| Client | `packages/widget/src/app-state/` |

## Tests

- `packages/server/test/app-state-socket.test.ts`: a real server and a
  fixture app. Two sockets share writes; a `view` socket is refused; an edit
  agent's write reaches an open socket, and view and comment agents get 403;
  the upgrade's refusals.
- `packages/server/test/app-state-relay.test.ts`: the relay with a fake
  doc lookup: fan-out per doc, a read-only write, the move onto a new Y.Doc
  after an eviction, the token refresh, a demotion seen at a write and at a
  refresh, the GONE close; and the seed.
- `packages/server/test/app-state-token.test.ts`: the token's fields and
  refusals, and the role a frame grant gives.
- `packages/server/test/app-state-frame-host.test.ts`: on a server that
  requires sign-in, a signed-in editor's frame on the frame hostname gets
  `edit` and writes through the relayed socket; a frame served to nobody, and
  a ticket without the grant, get `view`; an editor's edit token on a socket
  that proves nobody only reads.
- `packages/server/test/app-state-visitor-socket.test.ts`: a share
  visitor's edit token writes only as far as their membership does at the
  upgrade: a commenter reads on a board that enforces roles and writes on a
  report-only one. An open socket stops writing when its member is demoted
  in the store, or when the owner switches the board to enforce.
- `packages/server/test/frame-ticket.test.ts`: the `a` field round-trips and
  a field added to a signed ticket is refused.
- `packages/widget/test/app-state-client.test.ts`: the client against a
  scripted socket and host page.
- `packages/workspaces-app/test/app-view-presence.test.ts`: a view in a
  spot, and the host page's half of follow and people.
- `packages/workspaces-app/test/app-multiplayer-browser.test.ts`: Riverbend and
  Bob in two headless browsers on one app. Each keeps their own view, shared
  state from each and from the agent reaches both, Bob follows Riverbend's view
  within 1s, and Bob's own move ends the follow.
- `packages/workspaces-app/test/app-share-visitor-browser.test.ts`: a
  view-role share visitor on the share host appears in the owner's presence
  with their view, is refused a write, keeps their own layers, and follows the
  owner.
