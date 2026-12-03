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
2. **The member pastes the link into Claude Code.** A `GET` of the link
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
4. **The proof.** The agent's first `GET /workspaces/<id>/tasks` with the
   grant marks it proven (`ConnectService.noteRequest`, called from admission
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
  (`route-role-rules.ts`) allow a commenter: a comment, a reply, a resolve.
  Every other write, and every websocket upgrade, answers 403
  `comment_only`.
- An edit member's agent writes as its member can, except the answers only a
  person gives: a review item's or a task's decision, and a doc thread's
  answer, each with its undo (403 `people_only`).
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

## Ending it

- The member: Disconnect in the bar or in their menu (`DELETE
  me/agent-connect`).
- The owner: Revoke on the agent's row under its member in Who has access
  (`DELETE agent-connections/<personId>`).
- Removing the member: within a minute, by the sweep.

Every ending hangs up the grant's open connections at once.

## Limits

- On a server behind Cloudflare Access (not `CW_SIGNIN=better-auth`), the
  edge refuses the link and the key before they reach the server. Connect
  works where the board's own sign-in is in front.
- The key lives 90 days, because Claude Code's MCP header cannot renew it.
  Revocation is immediate and the ceiling is read on every request.
- A remote session without the `claude` command connects over REST only.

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
