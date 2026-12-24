# @claude-workspaces/app-kit

The shared pieces an app made with `bun run new-app` depends on, and the
pieces a Cloudflare Worker app uses to host live docs and dashboards in its
own Durable Objects:

- `@claude-workspaces/app-kit/collab`: the collaboration core. Rooms that
  sync a Yjs doc between pages over the app's storage, behind the app's own
  sign-in check and role function. It imports only yjs, y-protocols and lib0.
- `@claude-workspaces/app-kit/do`: the core inside a Durable Object that
  hibernates. See [Worker apps](#worker-apps).
- `@claude-workspaces/app-kit/markdown-file`: a live doc whose record is a
  markdown file the app reads and writes itself.
- `@claude-workspaces/app-kit/agent`: an agent session as a principal, and
  the doc and dashboard edits its tools run.
- `@claude-workspaces/app-kit/agent-connect`: a person connects their own
  Claude agent to the app with one link. See
  [Connect an agent](#connect-an-agent).
- `@claude-workspaces/app-kit/client`: the page side, as TypeScript for an
  app with a bundler. `connectDoc`, `connectPresence`, `bindTextarea`,
  `watchMap`, `splice`, `Y`.
- `@claude-workspaces/app-kit/access`: who a request is, for a Worker behind
  Cloudflare Access. `accessPrincipal(req, { teamDomain, aud })` verifies
  the Access JWT and returns a principal, or `null`; `accessMiddleware` is
  the same as a Hono middleware.
- `@claude-workspaces/app-kit/cw-collab.js` and `cw-collab.mjs`: the same
  page side prebuilt, with Yjs inside, for a page with no bundler.
- `@claude-workspaces/app-kit/theme.css`: the Web Awesome theme file the
  claude-workspaces board uses. Bundle it with the app's CSS; its base theme
  is an `@import` from `@awesome.me/webawesome`, an optional peer
  dependency: an app that uses the theme installs it, and a Worker that does
  not never gets it.
- `@claude-workspaces/app-kit/auth`: password sign-in as every app on the
  shared stack runs it. `passwordAuthOptions(mailer)` returns the Better Auth
  options for accounts, password hashing, email verification and sessions,
  for the app to spread into `betterAuth({...})` beside its own database.
  The sign-in Worker template (`templates/signin`) uses the same function.
  It imports nothing.

The tarball ships compiled JavaScript with `.d.ts` declarations, so an app
typechecks it with its own default settings: no `allowImportingTsExtensions`,
and a Worker on `@cloudflare/workers-types` needs no DOM lib for `./do`,
`./markdown-file` or `./agent`. In this repo the package points at its
TypeScript source.

## Worker apps

Everything below runs in workerd with no Node APIs, and calls no service the
app did not name. Sign-in and room access stay the app's own: the kit is
handed a principal and a role it has already decided.

**One Durable Object per doc or dashboard.** `createDurableRoom` wraps the
core for the hibernation API:

```ts
import { createDurableRoom, sqlCollabStorage } from '@claude-workspaces/app-kit/do';

export class DocRoom {
  room;
  constructor(ctx) {
    this.room = createDurableRoom({ ctx, storage: sqlCollabStorage(ctx.storage) });
  }
  async fetch(req) {
    const { principal, role } = await checkAccess(req); // the app's own
    const pair = new WebSocketPair();
    const res = this.room.accept(pair[1], { roomId: 'notes', principal, role });
    if (!res.ok) return new Response(res.error, { status: 403 });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  webSocketMessage(ws, msg) { this.room.message(ws, msg); }
  webSocketClose(ws) { this.room.close(ws); }
}
```

- Each socket's grant is kept in its attachment, so an instance woken from
  hibernation puts every socket back with the role it had.
- `room.revoke(principalId)` closes that principal's sockets and refuses its
  actions; `room.grant(principal, role)` lets a principal with no socket (an
  agent, the server) run actions.
- `room.closeRoom(roomId, code, reason)` closes every socket in a room. A
  code from 4400 to 4499 tells the page the doc is gone for good, so it does
  not reconnect: close with 4410 when the doc's file is deleted, so a page
  left open never pushes its old state into a room made later for a new
  file at the same address.
- With `storage`, the doc is saved to the object's SQLite inside the message
  that changed it; nothing waits on a timer.

**A markdown file as the doc.** `markdownFileRoom({ load, save, state,
schedule })` holds the doc for a file kept elsewhere (Dropbox, R2):

- `load` and `save` are the app's async file calls. Run the constructor
  inside `ctx.blockConcurrencyWhile` and pass `docs: file.docs` to
  `createDurableRoom`.
- `state: sqlKeyValue(ctx.storage.sql, 'file')` keeps unsaved edits across
  an eviction. `schedule: alarmSchedule(ctx.storage)` puts the save debounce
  (`debounceMs`, default 2000) on the object's alarm; the app's `alarm()`
  calls `file.flush()`. An alarm wakes an evicted object, so an edit made
  just before hibernation still reaches the file.
- `file.refresh()` reads the file again. An outside edit is applied as one
  splice, so readers' cursors stay put. If it overlaps unsaved local edits,
  the local text is kept, the next save overwrites the file with it, and
  `onConflict({ base, remote, local })` is the only place the outside
  edit survives: write `remote` somewhere (a conflict copy beside the
  file) so it is not lost. `onConflict` may be async; no save starts until
  it settles, and if the object is evicted first, the next instance meets
  the same conflict and calls it again. If it rejects, nothing is saved
  over the file until a later `refresh()` or `flush()` calls it again and
  it succeeds.
- A failed save is retried after a delay that doubles with each failure
  in a row: `debounceMs`, then twice that, up to 5 minutes. Pass
  `retryDelayMs: (failures) => ms` to choose another; the default is
  exported as `defaultRetryDelayMs(failures, debounceMs)` for one that wraps
  it.
- When the file is gone, have `load` or `save` throw `FileMissingError`
  (or pass `isMissing(err)` to recognise the app's own error).
  Saving stops; edits still go to `state`, and `file.missing()` says so.
  `onMissing(err)` is called once per disappearance: not again on each
  `refresh()` while the file stays gone, and again if it comes back and
  goes again. That it was called is stored in `state` only once it
  settles, so if it rejects (the error goes to `onSaveError`) or the object
  is evicted first, the next read that finds the file gone calls it again.
  To put the file back, write `file.text()` to it and call
  `file.refresh()`.

**An agent's edits.** The app's tool dispatch runs an edit as the agent
session that asked for it:

```ts
import { agentPrincipal, editDocAction, setTileAction } from '@claude-workspaces/app-kit/agent';

// in the constructor: createDurableRoom({ ..., actions: { editDoc: editDocAction() } })
const agent = agentPrincipal(sessionId, 'Agent'); // { id: 'agent:<sessionId>', name }
room.grant(agent, 'edit');
const res = room.action(roomId, agent, 'editDoc', { find: 'noon', replace: 'dusk' });
// res.value: { ok: true } or { ok: false, error, message } to hand back to the agent
```

`editDoc` takes `{ text }` (the whole text) or `{ find, replace }` (`find`
must occur once). `setTile` takes `{ tile, value }` and writes JSON into the
root map `tiles`; `null` removes the tile.

**A live dashboard.** One object per dashboard. Pages join with the `view`
role, so the core drops anything they write. After each database write, call
`alarmSchedule(ctx.storage)(2000)`; in `alarm()`, recompute and write the
result with `room.action(roomId, SERVER_PRINCIPAL, 'setTile', { tile, value })`.
A burst of writes becomes one push. Each write moves the alarm, so a steady
stream of writes less than 2s apart postpones the push until it stops.
`test/fixtures/dashboard-worker.ts` is the whole example.

**The page.** Serve `cw-collab.js` from the app's own origin:

```html
<script src="/cw-collab.js"></script>
<script>
  const sync = cwCollab.connectDoc(`wss://${location.host}/docs/notes/ws`);
  sync.synced.then(() => cwCollab.bindTextarea(textarea, sync.doc.getText('body')));
  // A dashboard: cwCollab.watchMap(sync.doc.getMap('tiles'), render);
</script>
```

The handle reconnects whenever the socket drops, with one exception: a close
code from 4400 to 4499 means the doc is gone, so it stops, `sync.status()`
becomes `'closed'`, and `sync.closedBy()` gives `{ code, reason }`. Pass
`onClose: ({ code, reason }) => false` to stop on any other code too.

The browser sends the page's cookies on the socket. A token the page holds
can go as a subprotocol (`connectDoc(url, { protocols: [token] })`; the
Worker's 101 response must name it back in `Sec-WebSocket-Protocol` or the
browser drops the socket) or in the address, which may be a function asked
again on every reconnect.
`cw-collab.js` is about 96 KB, 30 KB gzipped. It defines `window.cwCollab`;
Yjs also sets its own global marker so a second copy on the page warns.

**Presence in the same object.** `createDurablePresence({ ctx })` keeps
who has a room open, over a second socket the page opens with
`connectPresence`. The page sends `{"spot":{...}}` (where it is, in the
app's own shape, at most 512 bytes); it is sent
`{"here":[{"id","name","spot"}],"role":"edit"}` on every change: everyone
else in the room, once per person. Each presence socket's grant and last
spot are its attachment, tagged `kind: 'presence'`, so a woken object puts
them back, and `createDurableRoom` leaves those sockets alone. Hand every
socket event to both:

```ts
webSocketMessage(ws, msg) { this.room.message(ws, msg); this.presence.message(ws, msg); }
webSocketClose(ws) { this.room.close(ws); this.presence.close(ws); }
```

**Behind Cloudflare Access.** Check every request, the WebSocket upgrade
among them, before it reaches a room: a `workers.dev` address or a second
route skips Access, and the token is the only proof it ran.

```ts
import { accessPrincipal } from '@claude-workspaces/app-kit/access';

const who = await accessPrincipal(req, { teamDomain: env.ACCESS_TEAM_DOMAIN, aud: env.ACCESS_AUD });
if (!who) return new Response('forbidden', { status: 403 });
```

Two more checks are the app's, because the kit cannot make them for it:

- **Close each socket at the principal's `expiresAt`.** A socket outlives
  the token that opened it, so without this a person removed from the
  Access policy stays connected. Set a timer (or an alarm) for
  `who.expiresAt * 1000` and close the socket then; the page reconnects
  with a fresh token, or is refused.
- **Check `Origin` on the WebSocket upgrade.** When the Access
  application's cookie is `SameSite=None`, a browser sends it on a
  WebSocket upgrade from any site. Without the check, a page on another
  site that the person visits can open the doc socket as them and read or
  edit the doc. Refuse an upgrade whose `Origin` is not the app's own:

```ts
if (req.headers.get('Origin') !== new URL(req.url).origin) {
  return new Response('forbidden', { status: 403 });
}
```

## Connect an agent

A person makes one link in the app and pastes it to their own Claude agent.
The agent reads the link, trades it for a key, and calls the app's own HTTP
routes with that key. There is no MCP server and nothing to install.

It needs no login. The app says who the person is (`{ id, name? }`, where the
name may be blank and nobody checked it), which rights the agent gets, and the
latest moment it may have them. This is an app where one group code lets
everybody in and a signed cookie holds a random guest id:

```ts
import {
  askToConnect, createAgentConnect, refusalResponse, rightRefusal,
} from '@claude-workspaces/app-kit/agent-connect';
import { createDurableRoom, sqlCollabStorage } from '@claude-workspaces/app-kit/do';

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.room = createDurableRoom({ ctx, storage: sqlCollabStorage(ctx.storage), actions });
    this.connect = createAgentConnect({
      storage: ctx.storage,
      // 32 characters or more. The shared code is part of it, so changing the
      // code ends every link and agent.
      secret: `${env.APP_SECRET}:${env.GROUP_CODE}`,
      app: { id: 'harborlight', name: 'Harborlight' },
      guide: () => ({
        about: 'You can read the room and add a note. You cannot edit or erase.',
        firstRead: { what: 'Read the room', url: '/room' },
        calls: [{ what: 'Add a note', method: 'POST', url: '/notes', body: { text: 'Hello' } }],
      }),
      onChange: (c) => {
        if (c.kind === 'ended') this.room.revoke(c.connection.principal.id);
      },
    });
    ctx.blockConcurrencyWhile(() => this.alarm()); // ends what an old secret made
  }

  async fetch(req) {
    const url = new URL(req.url);
    // 1. The link. Before the cookie check: the agent has no cookie.
    const code = /^\/connect\/([^/]+)$/.exec(url.pathname)?.[1];
    if (code) {
      const res = await this.connect.linkResponse(req, code);
      await this.armExpiry();
      return res;
    }
    // 2. The agent. A request with a key is never treated as the person's.
    if (req.headers.has('authorization')) {
      const body = await req.text(); // first, so the key is still good when the write runs
      const agent = await this.connect.check(req);
      if (!agent) return refusalResponse(this.connect.notConnected());
      const refusal = rightRefusal(agent, rightFor(req)); // the app's own table
      return refusal ? refusalResponse(refusal) : this.asAgent(req, body, agent);
    }
    // 3. The person.
    const guest = await guestFromCookie(req); // the app's own
    if (!guest) return new Response('join first', { status: 401 });
    if (req.method !== 'GET' && req.headers.get('Origin') !== url.origin) {
      return new Response('forbidden', { status: 403 });
    }
    if (url.pathname === '/my-agent' && req.method === 'POST') {
      const made = await this.connect.makeLink(guest, {
        rights: ['read', 'note'],
        endsAt: guest.cookieEndsAt,
      });
      if (!made.ok) return refusalResponse(made.refusal);
      const link = `${url.origin}/connect/${made.code}`;
      return Response.json({ url: link, paste: askToConnect(link, 'Harborlight') });
    }
    // GET /my-agent: connect.status(guest.id). DELETE: connect.disconnect(guest.id).
  }

  async alarm() {
    await this.connect.endExpired();
    await this.armExpiry();
  }
  async armExpiry() {
    const at = this.connect.nextExpiry();
    if (at !== null) await this.ctx.storage.setAlarm(at);
  }

  // The room answers a socket's messages and forgets one that closed.
  webSocketMessage(ws, msg) { this.room.message(ws, msg); }
  webSocketClose(ws) { this.room.close(ws); }
}
```

With one object per room, put the room in the link's path
(`/rooms/<room>/connect/<code>`), so the Worker knows which object to ask, and
in `app.id`, so a key works in that room only.

Have the page's Copy button copy `paste`, not the bare link. Claude Code given
only a link asks what to do with it and does not open it.

`test/fixtures/outside-app/agent-connect-worker.ts` is the whole app, running.

What the kit holds:

- The link's code is 256 random bits. It works once, for 15 minutes, and a
  newer link for the same person replaces it. The object's SQLite holds only
  its SHA-256, so a link outlives hibernation.
- A `GET` of the link spends nothing, so a chat preview is harmless. A `POST`
  from a browser, or with a cookie or an `Authorization` header, is refused
  and spends nothing.
- The key expires at `endsAt` or after `maxAccessMs`, whichever is first
  (at most 90 days). It stops at once on `disconnect`, when the same person
  connects again, and when `secret` changes, which also ends every link.
- `status(ownerId)` says `connected` only after the agent's first checked
  request; before that it is `waiting`. `onChange` fires on each step, so an
  open page can be told.
- Every refusal has a `message` the agent can repeat to its person.
- The page prints the person's name and the app's name as data, never as
  something to follow. `guide` is printed as written, so never put a person's
  words in it.

What the app must do itself:

- **Check `Origin` on every write a cookie allows**, making a link among them.
  Otherwise a page on another site can act as the person.
- **End the agent when the person's access ends early.** The kit cannot see
  that. Call `disconnect(ownerId)` when a person leaves or is removed. Where
  one shared code is the only way in, build `secret` from that code, as above,
  and sign the guests' cookies with the same words: then changing the code
  ends every agent, and an old cookie cannot make a new link. If the code is
  kept in storage rather than a Worker setting, call `createAgentConnect`
  again with the new `secret` when it changes, then `endExpired`. A guest who
  clears their cookies comes back as somebody else and cannot end the old
  agent, so keep `endsAt` short.
- **Check the key on every request, then the right.** Read the body before the
  check, so a slow one cannot outlive a disconnect. Decide each route's
  right in one table, and refuse a route the table does not name. `rights` are
  words the app made up: the kit does not know that `note` must not erase.
- **Give the agent the `view` role in the room, and write for it as the
  server.** The core has no role that adds but cannot edit, so an agent
  granted `edit` could change anything through a socket. Add its note with
  `room.action(roomId, SERVER_PRINCIPAL, 'addNote', …)` after checking the
  right.
- **Close sockets.** A socket outlives the key that opened it. On `ended`,
  `room.revoke(principal.id)` closes the room's; call `presence.revoke` too if
  the agent has one there. For expiry, run `endExpired` from the object's
  alarm as above. An object has one alarm: if `markdownFileRoom` or a debounce
  uses it too, set it to the earliest time anything needs, and have `alarm()`
  do each job that is due.
- **Keep the link and the key out of logs.** Put the code in the path, never
  in a query string, and send neither to error reports or analytics. Workers
  Logs records each request's address while invocation logs are on, for the
  whole Worker. A code there is dead once used or after 15 minutes; if people
  you would not give one to can read the logs, turn invocation logs off.
- **Bound what people and agents can write**: a length on each note, a limit on
  how many, and a limit on how fast one browser can join and make links.

## Versions

It is distributed as a tarball, `claude-workspaces-app-kit-<version>.tgz`,
built from the claude-workspaces repo with
`bun run --cwd packages/app-kit pack <outDir>`. An app names it in its
`package.json` (`"@claude-workspaces/app-kit": "file:./vendor/claude-workspaces-app-kit-0.5.1.tgz"`)
and moves to a new version by replacing the tarball and that line.

- 0.3.0: `./do`, `./markdown-file`, `./agent`, `./client` and the prebuilt
  `cw-collab.js` / `cw-collab.mjs`, for Worker apps.
- 0.3.1: ships compiled `.js` and `.d.ts` instead of TypeScript source;
  `splice` moved to a module with no DOM code, so the server half imports
  none; `onConflict` may be async and the save waits for it; failed saves
  back off (`retryDelayMs`) and a missing file is reported once
  (`FileMissingError`, `onMissing`) instead of retried forever; Web Awesome
  is an optional peer dependency.
- 0.3.2: a page stops reconnecting after a close code from 4400 to 4499
  (`closedBy()`, status `'closed'`), and `onClose` returning `false` stops
  it after any other; `createDurableRoom` gains `closeRoom(roomId, code,
  reason)`; `SyncStatus` gains `'closed'`, so a map keyed on it needs
  that key; `defaultRetryDelayMs` is exported; `onMissing` is called once
  per disappearance and again if the object went away, or it rejected,
  before it settled.
- 0.4.0: presence in a Durable Object (`createDurablePresence`, which
  shares an object with `createDurableRoom`) and on the page
  (`connectPresence`, also in `cw-collab.js`); `./access` checks a
  Cloudflare Access token (`accessPrincipal`, `accessMiddleware`).
  `createDurableRoom` now skips sockets tagged as presence when it wakes.
  An Access principal carries `expiresAt` (the token's `exp`) and a display
  name that is never the whole email (`nameFromEmail`, or `nameOf`);
  `accessMiddleware` takes its options or a function of the request
  context. `sqlCollabStorage` keeps a doc's state in pieces of at most
  1 MiB, under Durable Object SQLite's 2 MB value limit, and reads a state
  an earlier version saved whole. It takes `ctx.storage` and writes a
  doc's pieces in one transaction, so a write that fails partway keeps the
  state it was replacing; a bare `ctx.storage.sql` still works, without
  that guarantee. Of a person's tabs, presence shows the
  one that moved last, also after the object wakes.
- 0.5.0: `./agent-connect` (`createAgentConnect`): a person connects their own
  agent to the app with one link, the app says what it may do, and the
  person can end it.
- 0.5.1: `askToConnect(url, app)`, the sentence and link a person pastes.
  A bare link is not enough: Claude Code asks what to do with it.

## Testing this package

The Worker tests (`test/*-do.test.ts`) run workerd through Miniflare 5,
which is still a beta: `miniflare@5.20261110.2-beta` in `package.json`.
The eviction tests (`unsafeEvictDurableObject` with `webSockets:
'hibernate'`, in `test/workerd-harness.ts`) are written against it.
Wrangler 4 bundles Miniflare 4, so an app that copies these tests adds the
5 beta as its own dev dependency rather than using wrangler's copy.
