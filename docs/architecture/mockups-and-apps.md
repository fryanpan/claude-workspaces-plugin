# Mockups, frames, whiteboards, presence and dev servers

The live surfaces that are not markdown: a bound mockup and its rounds, the sandboxed frame and its hostname, whiteboards, presence and follow, and attached dev servers.

> Moved out of [overview.md](overview.md) on 2026-11-24, when the overview was cut to a map. "The diagram" and "the picture" below mean the package diagram there.

**A bound mockup is a live surface, and it keeps its rounds.** A mockup's doc
holds no content of its own — its surface is somebody's HTML file — so the
`mockup-*.ts` modules are what make that file behave like an attachment.
`mockup-widget.ts` adds the comment widget on the way out and
`mockup-live.ts` adds the script that makes the page update itself, both at
serve time, so review scaffolding never has to live in a file a build step
writes or git tracks. `file-binding.ts` watches the source through the SAME
shared mtime sweep every bound `.md` uses — a mockup binding is watch-only,
never writes back, and touches no fragment — and hands each change up as a
`mockup.updated` frame on the doc's own channels. What that sweep calls a
change is one stamp, and `file-stamp.ts` is where it is read: the mtime in
NANOSECONDS plus the byte count, so a same-length write landing in the same
millisecond as the last one is still seen. A code file or a live diff member
is flat text, and when its file changes `flat-text-patch.ts` brings the doc's
`content` to the new bytes by rewriting only the lines that differ: a
whole-text replace would leave every comment anchor and every open editor's
collapsed diff stretches pointing at deleted text. An open page fetches the
round it names and swaps its content in place, keeping the reader's scroll and
letting the widget re-anchor its threads onto the new DOM, so a comment whose
element is gone becomes an outdated one rather than a lost one. The page-side half of that script is two modules in the widget package rather
than one: `mockup-live.ts` owns the swap, and `mockup-live-scripts.ts` owns
what re-inserting the round's own `<script>` elements does — including the
redeclaration a second round used to die on, which browsers report two
different ways. It joins no subsystem; it is the swap's other half, split for
size. `mockup-live-state.ts`, also in `mockup-live.js`, is what a mock keeps of
itself through a swap: it fires `cw-round-leaving` and `cw-round-arrived`,
hands the kept value to the new round as `window.cwRoundState`, and calls the
`DOMContentLoaded` and `load` listeners the new round adds, which a page that
does not reload never fires. Same subsystem, no route.
`mock-page-lift.ts`, also in `mockup-live.js`, moves the mock's own fixed
buttons along the bottom up by the review-item dock's height while an item is
docked, so the dock never covers them; the widget's own buttons already rise by
that height. It joins the same subsystem and changes no route.
`mockup-page-links.ts` reads the HTML at bind time for root-relative `<a
href>` and `<form action>` links, which resolve against the workspaces host
inside a mockup, and the bind answers with a warning naming them and the
board's app address when one exists. `attach_app` runs the same detector on
the app's root page, fetched once, and warns about links outside
`/workspaces/<ws>/apps/<doc>/`: a dev server started without that base path.

A lead on another machine has no file the server can read, so its mock is
sent as HTML (`routes/mockup-upload.ts`). The stored copy `mockup-capture.ts`
keeps is then the page itself, with no file behind it. Sending it again under
the same docId is what changes it: open pages hear `mockup.updated` as they do
for a file, and earlier rounds stay at `?v=<n>`. `attach_mockup` is called the
same way, with `sourceHtmlPath`; the relay reads the file beside the lead.
The stored mock does not move with a board to another server; the lead there
sends it again under the same docId, and its comments stay.

`mockup-capture.ts`
still keeps the single fallback copy that lets a link outlive its scratch
directory; `mockup-versions.ts` keeps the history beside it, so the page a
reviewer was looking at when he commented is still readable at `?v=<n>` after
the next round replaces it. Only a whole positive `v` names a round, and one
that does not exist is a 404; any other `v` is the mock's own state (a map
writes its view there on every pan) and gets the live page. Same link, every round — which is what a rebind
under an existing id has meant since it started destroying the page underneath
the comments.

**A served mock runs in a sandboxed frame, and speaks to the board through
the page around it.** A mock's scripts are somebody else's code, so the mock
is never served on the board's origin beside the reader's session.
`mockup-frame.ts` (server, beside the other `mockup-*.ts` modules) makes
`/workspaces/<ws>/mockups/<id>` answer a small host page. That page holds one
frame of the same address plus `?cw-frame=1`, whose response is sandboxed by
CSP. The frame fetches nothing from the board by itself, because an
opaque-origin frame's requests carry no Lax cookie and Access would redirect
them: the server writes the bridge, the widget, `mockup-live.js` and any
board script or stylesheet the mock names (`/widget/…`, `/app/…`) into the
frame's bytes, and voice feedback's script and each round's page come through
the host. Three new top-level modules in the widget package are
the two ends of that line, and each is a separately built asset rather than
part of `widget.iife.js`. `mock-bridge.ts` runs first in the frame and hands
the widget's board-bound fetch, WebSocket and EventSource calls to the host.
`mock-host.ts` is the host page's script: it builds the frame, and it makes a
call only when `mock-relay-policy.ts` (pure, tested alone) says it is this
mock's own. `mock-door.ts` (pure, tested alone) puts an app's frame back under
the host page's door when the app's own address took it outside.
`mock-host-liveness.ts` keeps the page live when the doc socket stops carrying
bytes with nothing telling the browser, as when a tablet sleeps. The host sends
the one-byte probe in core's `ws-probe.ts` every 20s and when the page wakes,
`yjs-protocol.ts` answers it, and a socket silent for 5s is closed to the
frame, whose widget reconnects and syncs what it missed. It runs only here: the
widget bundle has no bytes for it, so a page outside a frame has no such watch.
The host stamps every call it makes with `x-cw-via: mock-frame`, or
`cw-via=mock-frame` on a socket. The stamp travels as `via` on the
comment or answer it writes, and agents read it as "sent from inside the mock
page". Nothing else changes in the data flow: the calls are the same routes
and sockets, made from a different page. The rule and its limits are in
[security.md](security.md).

**The host page's script is in its HTML, and the report splits the frame's
time.** The host page carries `mock-host.js` inline in its head, so the frame's
request leaves as soon as the frame element is parsed and not one round trip
later. The script lays the page out before the frame loads, because a mock's
first script would otherwise read a window width of 0 while the host's
stylesheets are still on their way. `mockup-frame-scripts.ts` writes the scripts into the frame, with a
stamp before the widget's script and one at its end. The mock's load report
carries them as `msToWidgetStart` and `msToWidgetEnd`, beside `msToFrameStart`
and `msToFrameLoad`. A slow-load alarm for a mock adds `msWidget` (between the
two stamps) and `msMockOwn` (the rest of the time from the frame's start to its
content: the mock's markup, scripts and styles).

**What the mock's load report says** (`mock-host-report.ts`). `msToContent` is
when the mock's page is parsed, inline pictures included; `msToFrameParsed` is
the same moment under a name that says what it measures. `msBeforeClock`
is the time from the tap to the start of the page's clock, which none of the
other stamps hold. Safari starts the clock of a page with a window of its own
late, so on the frame hostname about 350 ms went unreported.

**The frame may ask for the microphone and the viewer's location.** Its
`allow` attribute is `microphone; geolocation`, so a map app's "my location"
button reaches the browser, which still asks each viewer, member or share
visitor, before it shares anything. The server sends no `Permissions-Policy`
header, so the attribute is the whole chain. Geolocation works in the opaque
frame and on the frame hostname; the microphone only on the frame hostname
(`app-voice.md`). Geolocation also needs a secure context: a board opened
over plain http on a LAN or tailnet address gets no position whatever `allow`
says. A doc's app preview pane and a board embed are other frames
(`doc-preview.ts`, `board-embed-frames.ts`) and do not allow it. Both are measured in headless Chrome by
`mock-geolocation.test.ts` and `mock-mic.test.ts` (widget).

**The frame can live on its project's own frame hostname.** `frame-host.ts`
(server, top level, beside `mockup-frame.ts`) is off unless `CW_FRAME_ORIGIN`
names the project's frame hostname, `<project>.<frame domain>`, on a domain
that is not the board's. Set, a host page on one of the board hostnames
(`CW_FRAME_BOARD_HOSTS`, default the operator's proxied hostnames) points its
frame at the same path on that hostname, and the frame gets a real origin on
another site: storage of its own, and no way to read or set the board's
cookies. The host page writes a frame ticket into the frame's address
(`frame-ticket.ts`), which the frame hostname trades for a partitioned cookie,
because Safari sends a frame on another site no Access cookie. The ticket and
the cookie are two signed formats, so a cookie cannot be redeemed for another
one, and the cookie ends twelve hours after its ticket was minted. A mock's
host page that saw a frame start with a ticket asks for the next one on that
board at its plain address (`mock-frame-address.ts`, widget), which saves the
redirect and lets an unchanged mock answer 304. That address says what the
page's ticket would grant (`cw-fg`, voice or read), and the frame hostname
answers it only to a cookie granting exactly that, so a cookie an app door
left never serves a mock's page that grants something else. A refused frame is
asked for again with the ticket. `mock-bridge.ts` takes `cw-fg` off the address
before the mock's scripts run; only the page's navigation timing entry still
names it. An app door always takes the ticket.
A share or collaboration visitor's page keeps the opaque frame. Request admission checks
the frame hostname before any other kind, and answers there only a mock's
frame, an app door's paths and the widget's public scripts, each only as the
fetch type it is loaded as, and an app's files only to a page on the same
frame hostname; everything else is a 404 before a route runs. The board
router sends `<project>.<frame domain>` to that project's server. The
bridge learns the host page's origin from the frame's seed and relays every
call by path, so the host still resolves it against the board's hostname.

A host page whose frame is on the frame hostname gets a window of its own
(`ownWindowHeaders`, `Cross-Origin-Opener-Policy: same-origin`), and so does
the small-screen view that can hold one. A new-tab link from a frame
there opens an ordinary tab, outside the sandbox, because a browser will not
show such a page in a sandboxed tab; one from an opaque frame stays sandboxed. `window.open` inside the frame opens its tab
and returns null. The sign-in popup (`/widget-auth`) never has the header: it
answers the page that opened it. Tests: `host-window-browser.test.ts` (widget)
and `host-window.test.ts` (server).

**An app's page can frame another page of the same app.** The server writes a
signed nested token into each app page it frames (`nested-frame-token.ts`),
and the bridge adds it to the address of any iframe that stays inside the
app's door (`packages/widget/src/mock-nest.ts`), whether the markup or a
script made it. `app-frame.ts` answers a frame request that carries the token
with a policy its parent may hold. The token names one app, so an app cannot
frame another. The nested page has no comment widget and no voice; its parent
passes its dev-server reads on. [security.md](security.md) has the rules.

**A whiteboard is a doc whose content is a drawing.** Its type is
`whiteboard`, and its `.ydoc` holds one Y.Map of Excalidraw elements keyed by
element id, with no bound file. Every write replaces a whole element, and the
copy with the higher `version` wins, then the lower `versionNonce`
(`incomingWins` in core's `whiteboard-scene.ts`). That is Excalidraw's own
reconcile rule, so the server, every page and every agent converge on the same
scene. A delete is a newer copy with `isDeleted` set, never a removed key.
A page writes after its gesture ends and after its socket returns, so an agent's
`replace` raises every version it writes by `REPLACE_VERSION_STEP`, past any copy
an open tab still holds, and the board ends as the replace left it. Yjs settles
two concurrent writes by client id, not by version, so the server puts back a
copy the rule says should have won (`keepWinningCopies`, `whiteboard/scene.ts`).
`/workspaces/<ws>/whiteboards/<id>` serves `whiteboard/page-shell.ts`, and the
page is its own bundle, `whiteboard.js`. It is the one place the app runs real
React, because Excalidraw needs it; React and Excalidraw load behind one
`import()` so the header and socket come up first. The page wears the doc
page's `#topbar`, draws the mock page's nav (`board-host-nav.ts`, which both
shells render because neither has the board's bundle, and a share visitor gets
on neither) and mounts the same `lead-chat-mount.ts`, so a voice chat carries
onto it as onto any page of the board. The agent button sits in
Excalidraw's foot row, and the docked chat takes width from the canvas down to
what its desktop layout needs (`data-lc-page-min`, read by `lead-chat-dock.ts`)
(`whiteboard.css`). The page writes to the
scene only when no gesture is in progress, so a half-drawn stroke never
reaches anyone. It holds back a remote copy of an element the person is still
drawing, and every remote change while they move a selection, until they let go
(`whiteboard/scene-sync.ts` in the app). Agents draw through `POST …/docs/<id>/whiteboard`
(`routes/whiteboard-routes.ts`), which turns boxes, ellipses, arrows and text
into elements (`whiteboard/elements.ts` on the server) and can set the one
spot the agent points at. That pointer lives in the server's awareness state
under `agentPointers`, keyed by agent, because the server holds one awareness
state per doc. A burst of strokes from one actor becomes one
`whiteboard.changed` frame once that actor has been still for
`whiteboardSettleMs` (`whiteboard/scene-events.ts`), and the MCP child drops a
frame its own agent caused (`self-authored.ts`). Comments on a whiteboard are
not wired yet.

**Presence is one room per workspace, and following leads across its
pages.** The rule is in [decisions](../product/decisions.md) (2026-10-15,
narrowed 2026-11-04): a person is one spot, the place they are; an agent is
only where it directs its followers, never where it is working. The room is
the board doc's own awareness, `ws:<id>`. The board page holds it with its full
socket; a doc page and a whiteboard page join it with `?presence=1`, a socket
that the server syncs against an empty doc, so awareness flows both ways
and none of the board's megabyte does. Each page announces `user` and its
person's `spot` (core's `workspace-presence.ts`), but the server sets the
name: `presence-identity.ts` decides at the upgrade who the socket is (the
proven person; the owner for a writable loopback socket that proved nobody;
otherwise a guest whose `guest-` id is hashed from the page's own browser id,
so it matches the guest's comments), and `yjs-protocol.ts` writes that over
`user` in every state the socket sends. It strips the fields only the server
writes, and drops any entry for the server's own client id or for one another
socket holds, unless that state is gone or the new socket is the same person
(a reconnect). The server announces no
`user`; its own state carries `agentSpots`, one entry per agent, written by
`agent-spots.ts` when an agent calls `point_at` (`routes/workspace-point.ts`:
a board page, a panel, a thread, the review queue, the workspaces list, or a
thread, block, phrase or scroll in a doc, mock, app, diff or folder file), a
whiteboard `point` is set, or the planning voice moves its cursor
(`agentFocus`, through `voicePointer` in `spoken-reply/interview-docs.ts`), and
never by a comment or an edit. A `point_at` or `person/show` at an app
address is first asked of the app's own server, and refused (422
`directory-listing`) when that server answers with its list of a folder's
files (`app-page-check.ts`, beside `app-proxy.ts`). A static server over a
site's source folder answers a folder with no `index.html` that way, and
following the agent there took the owner off the doc they were reading and onto a list of
`page.mdx` files. The voice holds no event stream, so its entry is drawn while
its cursor is on a doc rather than while a stream is open. In the app, `presence/` holds
the shared half: `follow-model.ts` resolves a chip's key to a spot,
`follower.ts` takes the view there (scrolls on the same page, opens another,
keeps the follow in `sessionStorage` across the load, ends on the reader's own
input), `page-presence.ts` draws the board's presence circles on a doc or
whiteboard page, and `doc-spot.ts` reads and shows a block or thread in the
markdown editor. The other surfaces plug into the same slot
(`doc-spot-slot.ts`): `flat-doc-spot.ts` serves code, diffs and redlines, which
have no blocks, so a spot there is a scroll, a phrase or a thread, and
`page-scroll.ts` finds what scrolls a page that has no block to name.
`mock-presence.ts` does this for a mock's or an app's host page, through
`mock-where.ts` in the widget, the half inside the sandboxed frame. An app
that loads `/widget/app-state.js` adds a view of its own to that spot, and
shared state over its own socket ([app-state.md](app-state.md)). A share visitor's host page has no lead chat, so it joins through
`presence-page.ts` (`presence.js`) instead. The review
queue and the workspaces list belong to no board, so
`carried-follow.ts` checks `sessionStorage` for a follow arriving at that
address, and only then loads the room (`off-board-presence.ts`). The board's own
follow is the same follower. Each page also announces `following` (whom it
follows) and `leads`: a follow goes to the newest of a person's tabs that
leads, so a tab they open while followed elsewhere starts not leading and,
once its room syncs, offers "Bring them here" (`bring-along.ts`; a browser's
tabs find each other through a list of client ids in `localStorage`, because
the server writes the proven name over the one a page announces).

**An agent can hear where the owner is and move the one tab they are
attending to.** Each page also announces `attending` (visible and focused,
`presence/attention.ts`). `person-presence.ts` on the server reads the room:
the owner's tab is the attended one most recently seen, counted only from a
socket whose upgrade proved the owner (`personProof` in
`routes/upgrade-stream.ts`), or one that proved nobody and announces an owner
id; a share visitor's never counts. An agent that called `watch_person` gets a
transient `person.landed` frame when that tab lands on another page, after a
300ms settle so the page has said what is in view (`describeLanding` names the
doc, diff, mock, task or goal; `mcp/src/person-line.ts` renders it).
`show_person` writes a `personDirective` into the server's awareness state
naming that tab's client id; only that page obeys (`directiveFor` in
`follower.ts`), carrying the spot across a page load in `sessionStorage`. A
landing that follows an agent's own show carries it as `actor`, so its MCP
child drops it. A show also points the agent there (`agentSpots.pointOn`):
an agent's presence is where it directs its followers, and without that a tab
following the agent was shown the place and then taken straight back to the
agent's last point by its own follow. Both routes are
`routes/workspace-point.ts`, token-gated; the
wall between boards is the room itself. A walled lead reaches both on its own
board by its board token (`middleware/lead-scope.ts`), so a lead asked by
voice to open a doc, task or mock can do it; `point` stays closed to it.

**An attached dev server is served like a mock, from the board's own
address.** An agent runs a site's dev server on a loopback port and binds it
with the `attach_app` MCP verb, which posts to `/workspaces/<ws>/apps`. That
makes a doc of type `app` whose `sourceUrl` is the origin, filed on the board.
`routes/apps.ts` then answers `/workspaces/<ws>/apps/<id>/<path>` by fetching
`<origin>/<path>`. A document gets the mock's host page and sandboxed frame,
with the widget and bridge written into the frame. Everything else is relayed
as a stream, so the dev server's reload event stream reaches the page, and the
bridge relays the page's own fetches and event streams under the app's prefix
(`mock-relay-policy.ts`). `app-proxy.ts` is the pure half: the loopback rule,
the path check and which headers cross. A websocket under the prefix is the
dev server's own reload channel: `routes/app-socket.ts` admits it from
`routes/upgrade-stream.ts`, and `app-socket-link.ts` holds the socket to the dev
server and relays frames and close codes between the two. The bridge in the
frame hands the page's `WebSocket` to the host page, so the socket opens on the
board's origin with the reader's cookie. Nothing inside the page is rewritten,
so the site builds its links under the prefix. The page's query reaches the dev
server byte for byte minus the frame flag, and the host page hands its
fragment to the frame. Every answer at an app's address carries
`Cloudflare-CDN-Cache-Control: no-store`, stamped last in `routes/hono-app.ts`,
so the edge keeps no copy of an app's files, whatever the dev server said. What this does not carry
behind a sign-in is in [security.md](security.md).

**An open app page shows its file's new version by itself.** The dev server
may say nothing when a file changes; Python's `http.server` does not. So while
a reader has a page open, this server reads that page over loopback about every
400ms and sends its version to the page, and the page reloads its own frame
when that differs from the version it was served. `app-page-live/` is the
server half and `packages/widget/src/app-live/` the page half, built as
`app-live.js` and written into an app's page alone.

- **The stream** is the page's own address with `cw-watch=1`, so it passes the
  same gate, board scope and `upstreamUrl` check as the page, and the dev
  server never sees the parameter. It carries `app.page` frames holding
  digests only, goes to pages and never to an agent, and is closed while the tab is
  hidden.
- **One loop per page**, however many readers, stopped when the last one
  leaves. At most 48 pages, 12 of one app and 6 of those by one share or
  member; 1.5s and 1 MB per request; the next
  check starts after the last has ended, and a slow or failing app is asked
  less often, up to every 5s. A failed check changes nothing and is no outage.
  A reader who joins is told by the next check, never from the last one.
- **A check** is a HEAD while the app gives an `ETag` or a `Last-Modified`
  older than two seconds, and otherwise a GET whose text is hashed
  (`page-stamp.ts`). A new version is believed after a second equal reading
  (`steady-stamp.ts`). A page that differs on every request never gives one,
  so it is never reloaded, and after three differing pairs in a minute it is
  not read again until its readers have left.
- **Files:** the first six scripts and stylesheets the page's own tags name
  under the app's prefix count as part of it. Data files, images, modules that
  a module imports and stylesheets that a stylesheet imports do not, nor does
  a page framed inside another page of the app or embedded in a doc. The page
  takes the first reading of each as what it got, so a file saved between its
  own load and that reading, under a second, is not noticed. A file whose dev
  server names no cache rule goes out `no-cache`, so a reload fetches it again.
- **A page with its own connection is left alone.** When it opens a websocket
  or an event stream under the app's prefix, as Vite's client does, the bridge
  notes it (`own-link.ts`) and `app-live.js` stops listening. What the
  connection is for cannot be told, so one that only carries data counts too.
- **The reload** keeps the address, the scroll and the open comment panel, in
  `window.name` (`kept-place.ts`). It is a reload and not the swap a mock gets,
  because a browser runs a module once per document. What the page's script
  held in memory is lost. The scroll is held until the page has loaded and
  stayed put, since a script that adds a line higher up moves it.
- **A reader in the middle of something is asked.** With a comment being
  placed or written, an edit open, the app's own voice in use, a field they
  changed, the focus in a frame inside the page, or a page that objects to
  being left, or after ten reloads in a minute, the page shows one line at the
  top left, "This page changed.", with a Reload button. A page still there 5s
  after it was told to go shows the line again and goes on listening.

**A slow app request says whose time it was.** The log's `[timing]` line for a
proxied request ends with the wait on the app's own server
(`app-upstream-timing.ts`): `8005ms status=200 bytes=13133 app=7990ms (headers
and body)`. The total minus `app=` is this server's share, plus
the reader's upload on a save. `(headers)` means
the body was streamed, or there was none, so it is in neither number;
`(no answer)` means the app never replied, or the reader left first.

**A dev server that stops answering is news for whoever can start it.** When
the proxy's fetch throws, the reader gets a waiting page as a 503, not a 502:
Cloudflare replaces an origin 502 with its own "Bad gateway" page, which is
what the owner read on 24 September while this server was up. The page
(`app-waiting-page.ts`, an HTML renderer beside `shells.ts`) names who was
asked and when, polls its own address with HEAD, and opens the app when that
stops answering with the `x-cw-app-down` mark. After two minutes it offers
"Ask again", a `POST` to the bare `apps/<id>` address that sends a second
notice marked `askedAgain`, at most once per two minutes.
`app-outage.ts` (beside `app-proxy.ts` in the doc-store group) turns the first
failure into one addressed `workspace.app_unreachable` frame on the board
stream and one `[apps]` log line, and stays quiet until a request the app
answers re-arms it. The frame goes to the agent the attach recorded as
`producedBy.agentId`, else the board's lead; `app-unreachable-line.ts` in
`mcp` words it, beside the other line modules.
