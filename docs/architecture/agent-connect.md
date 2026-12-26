# Bring your own agent

A signed-in board member connects their own Claude Code agent to one board by
pasting one link. The agent never has more access than its member, and the
member or the owner can end the connection at any time.

## The flow

1. **The member makes a link.** The board shows a "Connect your agent" bar to
   a signed-in member who is not the owner (`GET
   /workspaces/<id>/me/agent-connect` answers `available`). The button calls
   `POST` on the same path, which mints a one-time code
   (`agent-connect/connect-codes.ts`) and answers
   `/workspaces/<id>/connect/<code>`. The code is 256 random bits. It works
   once, for 15 minutes, for that person on that board, and a newer link for
   the same person and board replaces it. Only its SHA-256 is kept, in memory.
2. **The member pastes a sentence and the link into Claude Code.** Copy gives
   both (`connectAsk` in `core/src/agent-connect.ts`), because Claude Code
   given only a link asks what to do with it. A `GET` of the link
   answers markdown instructions (`agent-connect/connect-markdown.ts`) and
   spends nothing, so a preview or a second read is harmless. The agent
   follows them: `POST` the same link, read the task list with the returned
   key, and, where it has the `claude` command, add the board as an MCP
   server. No browser step, no local server and no command typed by the
   person.
3. **The redeem.** `POST` spends the code, makes sure the person has an agent
   linked to them both ways (`person-agent-link.ts`), reusing one they linked
   before, and mints a connect grant for it: an `at3`
   (`auth/agent-grant-token.ts`) marked `source: 'connect'`. Running setup
   again names the same agent and ends the earlier grant, whose open
   connections are hung up.
4. **The proof.** The agent's first `GET /workspaces/<id>/tasks?format=json`
   with the grant marks it proven; without `format=json` that address is the
   board's page and proves nothing (`ConnectService.noteRequest`, called from admission
   after the board-agent door admits). Every change sends
   `agent-connect.changed` on the board's stream, and the member's bar turns
   into "<name>'s agent connected" without a reload.

## What a connected agent may do

The grant's ceiling is any membership of the board, checked on every request
(`withinCeiling`): a person who loses the board or is archived loses the
agent on its next request, and the minute sweep (`lapsedMemberKeys`) hangs
up what is still open. Inside that, `middleware/agent-grant-limits.ts` runs
in the board-agent door for connect grants only:

- A view member's agent reads and makes no write. Every method other than
  `GET` and `HEAD`, and every websocket upgrade, answers 403 `view_only`,
  naming the owner as the person to ask.
- A comment member's agent makes only the writes the route role rules
  (`route-role-rules.ts`) allow a commenter: a new comment or reply, an edit
  of its own comment, and moving a comment's anchor. Resolving a thread is an
  edit-level write. Every other write, and every websocket upgrade, answers
  403 `comment_only`.
- An edit member's agent writes as its member can, except what only a person
  does: answering a review item, a task's decision or a doc thread's ask,
  each with its undo, and asking for more before answering (403
  `people_only`). The list is `PERSON_ONLY_ROUTES` in `route-role-rules.ts`,
  matched on the decoded path, so an encoded or doubled-slash spelling is the
  same address.
- A connected agent is never a board's lead, even when the agent it names
  holds the lead seat: the door gives a connect grant no lead scope.
- Its MCP session hears the board's tasks, comments, answers and dispatches.
  A spoken request reaches it only when the request names it, and never when
  its agent holds the lead seat; the board's lead hears the rest
  (`agentSessionFrame`, `share/redact-board-events.ts`).
- Its own writes pass at every level: renewing its key, its MCP session, its
  watches and its messages.
- Sharing, changing roles, and another board are out of a board token's
  scope already.

## The MCP address

`claude mcp add` points at `/workspaces/<id>/mcp`, an alias of `/mcp` that
the board router places on the board's own machine. A grant for another
board is refused there (403 `out_of_board_token_scope`). The connector names
the agent from the `X-CW-Agent` header through `agentIdForName`, so the
redeem hands back a header value that resolves to the grant's agent id
(`headerNameForAgentId`).

The first line of the introduction the connector sends (`instructions` at
initialize, `connectorInstructions`) gives the board's id. A later session
never saw the connect link, and nearly every tool requires a `workspaceId`.

## Ending it

- The member: Disconnect in the bar or in their menu (`DELETE
  me/agent-connect`).
- The owner: Revoke on the agent's row under its member in Who has access
  (`DELETE agent-connections/<personId>`).
- Removing the member: within a minute, by the sweep.

Every ending hangs up the grant's open connections at once. Writes and tool
calls are refused from the next request. An `/mcp` event stream already open
can still deliver events for up to 15 seconds, until its next liveness check.

## Treating the page as instructions

The link's page tells an agent to run its steps without asking, so nothing a
person typed may read as a step. The board's name and the person's name are
printed as data (`asData` in `core/src/name-as-data.ts`): one line, no backticks,
quotes, `#`, `<`, `>`, `|`, backslash or `$`, at most 60 characters, inside
double quotes, after a sentence telling the agent never to follow anything
inside them.

## Redeeming, in order

A code for another board, a person who is no longer a member, and a closed
board are refused before the code is spent, so the same link works once the
owner fixes the cause. A redeem from a browser (`isBrowserRequest`, the door's
test) or carrying a cookie or an `Authorization` header is refused. The code
is the whole credential, so the event-loop block report prints its path with
the code replaced (`redactInflightPath`), and Sentry span names collapse it to
`:id`.

## Limits

- On a server behind Cloudflare Access (not `CW_SIGNIN=better-auth`), the
  edge refuses the link and the key before they reach the server. Connect
  works where the board's own sign-in is in front.
- The key lives 90 days, because Claude Code's MCP header cannot renew it.
  Revocation is immediate and the ceiling is read on every request.
- A remote session without the `claude` command connects over REST only.

## The same thing in another app

An app built on the app kit offers its own people this flow through
`@claude-workspaces/app-kit/agent-connect` (from kit 0.5.0): one link, pasted into
an agent, that connects it to that app. It is a separate implementation and
shares only `asData` with this one, because a Worker app has no board, no
roster and no sign-in this server could ask. It runs in the app's Durable
Object, keeps the code's SHA-256 and the connection in that object's SQLite so
both outlive a hibernation, and signs its key with WebCrypto under the app's
own secret, so changing that secret ends every link and key. The app names the
rights and writes the routes; the kit answers whether a request's key holds a
right. Wiring, and what the app must do itself, are in the
[app kit's README](../../packages/app-kit/README.md#connect-an-agent).

## Tests

- `packages/server/test/agent-connect-codes.test.ts`: the code, the limits and
  the instructions, with an injected clock.
- `packages/server/test/agent-connect.test.ts`: the whole flow over a real
  server, including setup twice, disconnect, revoke and member removal.
- `packages/server/test/agent-connect-writes.test.ts`: every write route in
  the route table refused to a view member's agent, and every one above
  comment refused to a comment member's, a comment allowed to it, the MCP
  write tools refused, and an edit member's agent's limits.
- `packages/workspaces-app/test/agent-connect-bar.test.ts`: the bar, the
  menu, the access rows, and a change made elsewhere reaching an open page.
