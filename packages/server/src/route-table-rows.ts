/**
 * ── The rows of the route table ──
 *
 * The data half of `route-table.ts`, kept apart from the types and the
 * renderer for one reason: this file grows every time the server gains an
 * address, and the machinery around it does not. Read `route-table.ts` first
 * — it says what a row claims, why the gate is a checked claim rather than a
 * comment, and why mounting the table changes no dispatch.
 *
 * ORDER HERE IS NOT DISPATCH ORDER. Rows are grouped by the module that
 * answers them so a reader can follow one family; the chain in `server.ts`
 * decides which family sees a request, and `route-table.ts` lists the eight
 * adjacencies where that order is behaviour.
 *
 * SOME ROWS ARE DISPATCH. For the modules registered on their rows
 * (`routes/row-dispatch.ts`), a row here is the pattern the router matches
 * and the key the module's handler map is looked up by: a new path needs its
 * row here and its entry in that map, and the module fails to load until the
 * two agree.
 *
 * ADDING A ROUTE: add its row to its family below, then `bun run routes:table`,
 * which also regenerates the span-name templates in core's `route-templates.ts`.
 */

import { type RouteEntry, type RouteGate, exampleFor, gated } from './route-table.ts';

/**
 * One row: the gate, the pattern, the methods it answers, and — only for an
 * `open` gate — why reading it is free.
 *
 * A tuple rather than an object because there are nearly two hundred of them
 * and a reader is scanning columns, not fields. The module is bound once per
 * family below, and the example path is derived from the pattern rather than
 * written out, so a row cannot name an address the server does not have.
 */
type Row = readonly [gate: RouteGate, pattern: string, methods: string, reason?: string];

function family(module: string, rows: readonly Row[]): RouteEntry[] {
  return rows.map(([gate, pattern, methods, reason]) =>
    gated(gate, {
      pattern,
      methods: methods.split(' '),
      module,
      example: exampleFor(pattern),
      ...(reason ? { reason } : {}),
    }),
  );
}

const ANY_METHOD = 'GET POST PUT DELETE';

/**
 * The `/api/<family>` words a pre-cutover client still calls, answered 410 by
 * `routes/stale-client.ts` — the same set that module holds, spelled here
 * because the table is about addresses and that one is about a verdict.
 */
const PRE_CUTOVER_FAMILIES = [
  'workspaces',
  'docs',
  'tasks',
  'goals',
  'refs',
  'reviews',
  'review-items',
  'dispatches',
  'diffs',
  'agent-notes',
  'chat-audit',
] as const;

/**
 * The wrong-prefix families the stale-client answer does NOT already claim.
 * These reach `routes/wrong-prefix.ts` and are told the address without the
 * prefix; the four it shares with the set above never get that far.
 */
const WRONG_PREFIX_ONLY_FAMILIES = ['threads', 'attachments', 'next'] as const;

/** Every front-door path pattern this server answers. */
export const ROUTE_TABLE: readonly RouteEntry[] = [
  // Answered ABOVE the host guard, so both rows have to say why that is safe.
  ...family('server.ts', [
    [
      'open',
      '*',
      'OPTIONS',
      'CORS preflight, answered with a bare 204 before the guard runs. It carries no body, and no `Access-Control-Allow-*` unless the origin is allowed, so it discloses only that a server is here.',
    ],
    [
      'open',
      '*',
      'GET HEAD POST PUT DELETE',
      'A path segment that is not valid percent-encoding is answered 400 `bad-path` at the top of the front door, above every gate. The answer depends only on the caller’s own typo — see `path-params.ts`.',
    ],
  ]),

  // The vendor callback host: three addresses and nothing else, each carrying
  // its own credential.
  ...family('routes/upgrade-stream.ts', [
    ['recall-callback', '/recall/:token', 'GET'],
    ['loopback-only', '/events/agent/:agentId', 'GET'],
    ['share-scope', '/workspaces/:ws/events:stream', 'GET'],
    ['share-scope', '/workspaces/:ws/docs/:docId/events:stream', 'GET'],
    ['share-scope', '/workspaces/:ws/me/events:stream', 'GET'],
    ['share-scope', '/workspaces/:ws/docs/:docId/audio', 'GET'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/voice', 'GET'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/app-voice', 'GET'],
    ['share-scope', '/workspaces/:ws/docs/:docId/app-state', 'GET'],
    ['trusted-local', '/workspaces/:ws/voice/converse', 'GET'],
    ['share-scope', '/workspaces/:ws/docs/:docId/y', 'GET'],
    ['collab-scope', '/workspaces/:ws/y', 'GET'],
  ]),
  ...family('routes/recall-webhook.ts', [['recall-callback', '/recall/status', 'POST']]),
  // Bryan's Home on another machine pulling one board's review items: above
  // the host guard, carrying its own gate (loopback, or one service token).
  ...family('routes/home-feed.ts', [
    ['home-feed', '/workspaces/:ws/home-feed', 'GET'],
    ['home-feed', '/workspaces/:ws/home-feed/events:stream', 'GET'],
    ['home-feed', '/workspaces/:ws/home-feed/escalation-ack', 'POST'],
  ]),
  // The owner's answer from that Home. The caller check is not the proof:
  // the handler also needs the owner's signature, and answers 404 unset.
  ...family('routes/home-answer.ts', [['home-feed', '/workspaces/:ws/home-feed/answer', 'POST']]),
  // A board pushed from the Mac onto a project machine: above the host guard,
  // its own gate, and claimed only where CW_BOARD_IMPORT_DIR is set.
  ...family('routes/board-import.ts', [
    ['board-import', '/api/board-import/:ws', 'GET PUT'],
    ['board-import', '/api/board-import/:ws/print', 'POST'],
  ]),
  // GitHub events for a board that holds no GitHub token: the key and the
  // list are set on this machine; the Mac's relay reads the list and pushes.
  ...family('routes/github-hub.ts', [
    ['loopback-only', '/api/github-push-keys', 'POST'],
    ['loopback-only', '/workspaces/:ws/github-subscriptions', 'GET PUT'],
    ['github-push', '/workspaces/:ws/github/subscriptions', 'GET'],
    ['github-push', '/workspaces/:ws/github/events', 'POST'],
  ]),
  // The Mac's git relay: it takes a board's push and fetch jobs, does them
  // with a GitHub login this server never holds, and answers.
  ...family('routes/git-proxy-link.ts', [
    ['git-proxy', '/workspaces/:ws/git-proxy/next', 'GET'],
    ['git-proxy', '/workspaces/:ws/git-proxy/jobs/:id/bundle', 'GET POST'],
    ['git-proxy', '/workspaces/:ws/git-proxy/jobs/:id/result', 'POST'],
  ]),
  // ElevenLabs' agent asking for setup 4's reply: the callback host's third
  // address, armed only while setup 4 is configured; its own bearer secret.
  ...family('routes/voice-agent-llm.ts', [
    ['recall-callback', '/voice-agent/v1/chat/completions', 'POST'],
  ]),

  ...family('routes/auth-share.ts', [
    ['trusted-local', '/widget-auth', 'GET'],
    ['trusted-local', '/api/auth/widget-token', 'POST'],
    ['trusted-local', '/api/auth/widget-session', 'GET'],
    ['trusted-local', '/api/auth/start', 'POST'],
    ['trusted-local', '/api/auth/verify', 'POST'],
    ['share-scope', '/api/auth/session', 'GET'],
    ['trusted-local', '/api/auth/logout', 'POST'],
    ['trusted-local', '/api/auth/reauth', 'GET'],
    [
      'share-scope',
      '/api/auth/profile',
      'POST',
      'A share member may only name their own lead agent, one attached to a board their membership admits; any other field is refused whole (`routes/person-profile.ts`).',
    ],
    ['trusted-local', '/api/share', 'GET'],
    ['trusted-local', '/api/share/enabled', 'POST'],
    ['trusted-local', '/api/share/doc', 'POST'],
    ['trusted-local', '/api/share/link', 'POST'],
    ['trusted-local', '/api/share/workspace', 'POST'],
    ['trusted-local', '/api/share/member/remove', 'POST'],
    ['trusted-local', '/api/share/:shareId/ttl', 'POST'],
    ['trusted-local', '/api/share/:shareId', 'DELETE'],
    ['trusted-local', '/share/:slug', 'GET'],
    ['trusted-local', '/s/:slug', 'GET'],
  ]),

  ...family('routes/board-lock.ts', [['loopback-only', '/api/share/lock', 'POST']]),

  ...family('routes/ops.ts', [
    ['trusted-local', '/api/metrics', 'GET'],
    ['trusted-local', '/api/home-remotes', 'GET'],
    ['trusted-local', '/api/summaries/backfill', 'POST'],
    ['trusted-local', '/api/webhooks/log', 'GET POST'],
    ['trusted-local', '/api/plugin/refresh', 'GET'],
    [
      'trusted-local',
      '/api/plugin/refresh',
      'POST',
      'Refuses `cf-ray` and a browser, and checks no peer address: a refresh rewrites a version-keyed cache and interrupts nobody.',
    ],
    ['trusted-local', '/api/push/key', 'GET'],
    ['trusted-local', '/api/push/subscriptions', 'POST DELETE'],
    ['trusted-local', '/api/deploy', 'GET'],
    ['loopback-only', '/api/deploy', 'POST'],
    ['loopback-only', '/api/sentry', 'GET POST'],
    ['loopback-only', '/api/signin/owner', 'GET'],
  ]),

  ...family('routes/prompts.ts', [
    ['trusted-local', '/api/prompts', 'GET'],
    ['trusted-local', '/api/prompts/events:stream', 'GET'],
    ['trusted-local', '/api/prompts/:id', 'GET PUT'],
  ]),
  // Gated like the `/` it refreshes.
  ...family('routes/landing-stream.ts', [['trusted-local', '/landing/events:stream', 'GET']]),
  // Every board's agents' answer times: this machine's fact, read on it.
  ...family('routes/voice-latency.ts', [['loopback-only', '/api/voice/latency', 'GET']]),
  // The rank checks its peer address and token (`authorizeAgentCaller`), then
  // that the caller is the plan board's lead, or the lead of the item's board.
  ...family('routes/review-queue.ts', [
    ['trusted-local', '/api/review-queue', 'GET'],
    ['loopback-only', '/api/review-queue/rank', 'POST'],
    ['trusted-local', '/api/review-wait', 'GET'],
    ['trusted-local', '/api/review-size', 'GET PUT'],
    ['trusted-local', '/review', 'GET'],
  ]),
  // One item another server holds. The answer also needs the owner's proof
  // (`ownerProof`), checked in the handler.
  ...family('routes/home-remote-items.ts', [
    ['trusted-local', '/api/home-remote-item', 'GET'],
    ['trusted-local', '/api/home-remote-item/answer', 'POST'],
  ]),
  // The owner's alone: a share visitor and a proven non-owner are refused,
  // and a browser that proved nobody is sent to sign in where sign-in is on.
  ...family('routes/voice-page.ts', [
    ['trusted-local', '/voice', 'GET'],
    ['trusted-local', '/api/voice/agents', 'GET'],
    ['trusted-local', '/api/voice/events:stream', 'GET'],
  ]),
  // The owner's access page: every board's audience and the access cards
  // waiting for him. A share visitor is refused; through the tunnel only on a
  // proof naming the owner, and the reads only same-origin.
  ...family('routes/access.ts', [
    ['trusted-local', '/access', 'GET'],
    ['trusted-local', '/access/:section', 'GET'],
    ['trusted-local', '/api/access', 'GET'],
    ['trusted-local', '/api/access/events:stream', 'GET'],
    // While sharing is off, the one page the owner's hostname still serves.
    ['trusted-local', '/sharing-off', 'GET'],
  ]),
  // The voice conversation API. `/v1/` takes a voice API bearer and nothing
  // else, checked in the handler. The token routes are the owner's: through
  // the tunnel only on a proof naming the owner; a browser's POST same-origin.
  ...family('routes/voice-api.ts', [
    ['trusted-local', '/v1/models', 'GET'],
    ['trusted-local', '/v1/chat/completions', 'POST'],
    ['trusted-local', '/api/voice/tokens', 'GET'],
    ['trusted-local', '/api/voice/tokens', 'POST'],
    ['trusted-local', '/api/voice/tokens/:id/revoke', 'POST'],
  ]),

  // The coach session's moment and the coverage report are refused through
  // the edge, from off this machine and from a page
  // (`refuseNonLocalAgentCaller`); neither carries a token. The page routes are trusted-local and then refuse every caller but
  // the owner's own signed-in pages.
  ...family('routes/coach.ts', [
    ['loopback-only', '/coach/moments', 'POST'],
    ['loopback-only', '/coach/coverage', 'GET'],
    ['trusted-local', '/coach/setup', 'POST'],
    ['trusted-local', '/coach/review', 'POST'],
    ['trusted-local', '/coach/prefs', 'POST'],
    ['trusted-local', '/coach/boards', 'POST'],
    ['trusted-local', '/coach/here', 'POST'],
    ['trusted-local', '/coach/stream', 'GET'],
    ['trusted-local', '/coach/moments/:id/answer', 'POST'],
  ]),
  // The post is the listed posters' and the read-back the reader's alone;
  // both check their peer address and token (`authorizeAgentCaller`). The
  // body read and the taps are trusted-local and
  // then refuse every caller but the owner's own signed-in front page.
  ...family('routes/inbox.ts', [
    ['loopback-only', '/inbox/rows', 'GET'],
    ['loopback-only', '/inbox/rows', 'POST'],
    ['trusted-local', '/inbox/rows/:id/body', 'GET'],
    ['trusted-local', '/inbox/rows/:id/state', 'POST'],
    ['trusted-local', '/inbox/rows/:id/reply', 'POST'],
  ]),

  // The broker: an agent's call is loopback-only with its own token, and so
  // is the policy read; the policy write refuses every caller but the
  // owner's own signed-in page.
  ...family('routes/broker.ts', [
    ['loopback-only', '/broker/call', 'POST'],
    ['loopback-only', '/broker/policies', 'GET'],
    ['trusted-local', '/broker/policies/:verb', 'PUT'],
  ]),
  // The broker's owner page: the owner's own signed-in page reads and starts
  // the Google sign-in; the callback needs the owner's proof and the one-use
  // state the start handed out.
  ...family('routes/broker-owner.ts', [
    ['trusted-local', '/broker', 'GET'],
    ['trusted-local', '/broker/status', 'GET'],
    ['trusted-local', '/broker/events:stream', 'GET'],
    ['trusted-local', '/broker/google/start', 'POST'],
    ['trusted-local', '/broker/google/callback', 'GET'],
  ]),

  // Home's and the review page's load reports take those pages' own gate; the
  // slowest-load read is the daily health check's, on the box.
  ...family('routes/load-reports.ts', [
    ['trusted-local', '/api/load-reports', 'POST'],
    ['loopback-only', '/api/load-reports/slowest', 'GET'],
  ]),

  ...family('routes/mcp-connector.ts', [
    [
      'loopback-only',
      '/mcp',
      'GET POST DELETE',
      "Also served to a board agent token (`at2`): a session as the token's own agent, held to its one board (`middleware/board-agent-door.ts`).",
    ],
    [
      'loopback-only',
      '/workspaces/:ws/mcp',
      'GET POST DELETE',
      "The same connector under a board's own address, so the board router places it on the board's machine. A board agent token reaches it for its own board only (`middleware/board-agent-door.ts`); every other caller is answered as `/mcp` answers it.",
    ],
  ]),

  ...family('routes/agent-identity.ts', [
    ['loopback-only', '/api/agents/:agentId/token', 'GET'],
    ['loopback-only', '/api/agent-token', 'GET'],
    [
      'loopback-only',
      '/api/agents/:agentId/watches',
      'GET POST',
      'Also served to a board agent token (`at2`) for its own agent id, cut to its one board (`middleware/board-agent-door.ts`).',
    ],
    ['loopback-only', '/api/agents/:agentId/merge', 'POST'],
    [
      'loopback-only',
      '/api/agents/:agentId/person',
      'POST',
      'Also served to a board agent token (`at2`) for its own agent id (`middleware/board-agent-door.ts`).',
    ],
  ]),
  // A person's private conversation with their own lead agent. The person's
  // side needs a person proof and refuses every token; the agent's reply is
  // its own `at1` or `at2`, and only to the person linked to it.
  ...family('routes/private-messages.ts', [
    [
      'share-scope',
      '/api/me/messages',
      'GET POST',
      "A share member reaches their own conversation: the path names no one, and whose it is comes from the request's person proof alone (`routes/private-messages.ts`).",
    ],
    [
      'loopback-only',
      '/api/agents/:agentId/messages/:personId',
      'POST',
      'Also served to a board agent token (`at2`) for its own agent id (`middleware/board-agent-door.ts`).',
    ],
  ]),
  // Mint, list and revoke `at2`: refused through the edge, from off this
  // machine, from a page, and to every visitor, `at2` holders included.
  // Refresh is the holder's own, and needs the live token it renews.
  ...family('routes/board-tokens.ts', [
    ['loopback-only', '/api/board-tokens', 'GET POST'],
    ['loopback-only', '/api/board-tokens/:id/revoke', 'POST'],
    [
      'trusted-local',
      '/api/board-tokens/refresh',
      'POST',
      'Answers only a live `at2` the board-token door admitted, with a fresh value for that same record (`middleware/board-agent-door.ts`).',
    ],
  ]),
  // The folders a board's walled lead can write: set from this machine, never by
  // the lead it bounds.
  ...family('routes/board-socket-roots.ts', [
    ['loopback-only', '/api/board-sockets/:ws/roots', 'GET PUT'],
  ]),

  ...family('routes/workspaces-create-read.ts', [
    ['trusted-local', '/workspaces', 'GET POST'],
    ['share-scope', '/workspaces/:ws', 'GET'],
    ['trusted-local', '/workspaces/:ws/attachments', 'GET POST'],
  ]),
  ...family('routes/workspace-delete.ts', [['trusted-local', '/workspaces/:ws', 'DELETE']]),

  ...family('routes/workspace-home.ts', [
    ['share-scope', '/workspaces/:ws/review-items', 'GET'],
    ['trusted-local', '/workspaces/:ws/review-items/:itemId', 'GET'],
    ['share-scope', '/workspaces/:ws/review-items/viewed', 'POST'],
    ['share-scope', '/workspaces/:ws/home', 'GET'],
    ['share-scope', '/workspaces/:ws/home/read', 'POST'],
    ['share-scope', '/workspaces/:ws/home/seen', 'POST'],
    ['share-scope', '/workspaces/:ws/mentions', 'GET'],
    ['share-scope', '/workspaces/:ws/home/instructions', 'PUT'],
  ]),
  ...family('routes/workspace-manifest.ts', [
    ['share-scope', '/workspaces/:ws/manifest.webmanifest', 'GET'],
  ]),
  ...family('routes/workspace-keep-moving.ts', [
    ['trusted-local', '/workspaces/:ws/keep-moving', 'GET'],
  ]),
  ...family('routes/workspace-next.ts', [
    ['trusted-local', '/workspaces/:ws/next', 'GET'],
    ['share-scope', '/workspaces/:ws/load-reports', 'GET POST'],
    ['share-scope', '/workspaces/:ws/events', 'GET'],
  ]),
  ...family('routes/workspace-related.ts', [
    ['trusted-local', '/workspaces/:ws/related-work', 'GET'],
  ]),
  // A member's Library list is built from what is filed on the board alone,
  // so it is on `shareScopeAllows`; the open verb binds a file in a repo on
  // this machine, so it is not, and its handler refuses a visitor as well.
  ...family('routes/workspace-library.ts', [
    ['share-scope', '/workspaces/:ws/library/items', 'GET'],
    ['trusted-local', '/workspaces/:ws/library/open', 'POST'],
  ]),
  // Sorting the board's docs into folders is board configuration, written by
  // the owner's browser and by agents; a member sees the folders through
  // `library/items` above.
  ...family('routes/workspace-library-folders.ts', [
    ['trusted-local', '/workspaces/:ws/library/folders', 'GET POST'],
    ['trusted-local', '/workspaces/:ws/library/folders/:folderId/rename', 'POST'],
    ['trusted-local', '/workspaces/:ws/library/folders/:folderId/move', 'POST'],
    ['trusted-local', '/workspaces/:ws/library/folders/:folderId/archive', 'POST'],
    ['trusted-local', '/workspaces/:ws/library/folders/:folderId/unarchive', 'POST'],
    ['trusted-local', '/workspaces/:ws/library/docs/:docId/folder', 'PUT'],
  ]),
  // A person opened or starred an item here: the records behind Recently
  // Viewed and Starred. Only a browser's request whose author is a person is
  // recorded.
  ...family('routes/workspace-library-views.ts', [
    ['trusted-local', '/workspaces/:ws/library/views', 'POST'],
    ['trusted-local', '/workspaces/:ws/library/stars', 'GET'],
    ['trusted-local', '/workspaces/:ws/library/stars', 'POST'],
  ]),

  ...family('routes/doc-move.ts', [['trusted-local', '/workspaces/:ws/docs/:docId/move', 'POST']]),
  ...family('routes/doc-file-move.ts', [
    ['trusted-local', '/workspaces/:ws/docs/:docId/move-file', 'POST'],
  ]),

  // A doc on the board draws its embed frames from this mapping for every
  // reader, so a member reads it; writing it is board configuration.
  ...family('routes/workspace-embeds.ts', [
    ['share-scope', '/workspaces/:ws/embeds', 'GET'],
    ['trusted-local', '/workspaces/:ws/embeds', 'PUT'],
  ]),

  ...family('routes/workspace-settings.ts', [
    ['trusted-local', '/workspaces/:ws/goal', 'PUT'],
    ['trusted-local', '/workspaces/:ws/retired', 'PUT'],
    ['trusted-local', '/workspaces/:ws/parallelism-cap', 'GET PUT'],
    [
      'owner-in-handler',
      '/workspaces/:ws/settings',
      'GET PUT',
      'the guard admits both verbs; the GET is a member’s and `workspace-settings.ts` ' +
        'refuses a Regular User’s PUT itself — every field it writes is board-wide',
    ],
    ['trusted-local', '/workspaces/:ws/rename', 'POST'],
    ['trusted-local', '/workspaces/:ws/lead', 'PUT'],
    ['trusted-local', '/workspaces/:ws/voice', 'POST'],
    ['trusted-local', '/workspaces/:ws/voice/timings', 'GET'],
  ]),
  ...family('routes/direct-messages.ts', [['share-scope', '/workspaces/:ws/me/dm', 'GET POST']]),
  // A member's own agent (bring your own agent). The handler refuses any
  // request an agent's token admitted, and the revoke to all but the owner.
  ...family('routes/agent-connect.ts', [
    ['share-scope', '/workspaces/:ws/me/agent-connect', 'GET POST DELETE'],
    ['share-scope', '/workspaces/:ws/agent-connections', 'GET'],
    [
      'owner-in-handler',
      '/workspaces/:ws/agent-connections/:personId',
      'DELETE',
      'the guard admits it to members; `agent-connect.ts` refuses every share visitor and every non-owner itself',
    ],
  ]),
  // The connect link: read and redeemed by the member's agent, above
  // admission, with the one-time code in the path as its only credential.
  ...family('routes/agent-connect-redeem.ts', [
    ['connect-code', '/workspaces/:ws/connect/:code', 'GET POST'],
  ]),
  ...family('routes/workspace-lead-chat.ts', [
    ['trusted-local', '/workspaces/:ws/lead-chat', 'GET POST'],
    ['trusted-local', '/workspaces/:ws/lead-chat/meeting', 'POST'],
    ['trusted-local', '/workspaces/:ws/lead-chat/meeting/say', 'POST'],
    ['trusted-local', '/workspaces/:ws/lead-chat/meeting/start', 'POST'],
  ]),
  ...family('routes/workspace-lead-chat-files.ts', [
    ['trusted-local', '/workspaces/:ws/lead-chat/files', 'POST'],
    ['trusted-local', '/workspaces/:ws/lead-chat/files/:id', 'GET HEAD'],
  ]),
  ...family('routes/workspace-lead-chat-model.ts', [
    [
      'trusted-local',
      '/workspaces/:ws/lead-chat/model',
      'POST',
      'refuses every caller today: 409 `model-switch-off`',
    ],
  ]),
  ...family('routes/workspace-point.ts', [
    ['trusted-local', '/workspaces/:ws/point', 'POST'],
    ['trusted-local', '/workspaces/:ws/person/watch', 'POST'],
    ['trusted-local', '/workspaces/:ws/person/show', 'POST'],
  ]),

  // Who has access, and at what level. The LIST is a member's — everything in
  // a workspace is available to everyone in it — and the writes are the
  // machine owner's alone. The guard still admits the two `members/*` paths;
  // the handler refuses every share visitor, an invited Owner included.
  ...family('routes/workspace-members.ts', [
    ['share-scope', '/workspaces/:ws/members', 'GET'],
    [
      'owner-in-handler',
      '/workspaces/:ws/members/:email/role',
      'POST',
      'the guard admits `members/*`; `workspace-members.ts` refuses every share visitor itself',
    ],
    [
      'owner-in-handler',
      '/workspaces/:ws/members/:email',
      'DELETE',
      'the guard admits `members/*`; `workspace-members.ts` refuses every share visitor itself',
    ],
    // An agent's add files an access card instead of applying; a removal
    // applies at once. Off the member allowlist: no share visitor reaches it.
    ['trusted-local', '/workspaces/:ws/audience', 'POST'],
    // Whether comment and view are enforced on this board (D1 step 8). Off
    // the member allowlist, like the audience: no share visitor reaches it.
    ['trusted-local', '/workspaces/:ws/roles-mode', 'POST'],
    // Whether the collab core serves this board's sockets (D1 step 5). Off
    // the member allowlist, like the roles mode: no share visitor reaches it.
    ['trusted-local', '/workspaces/:ws/collab-core', 'POST'],
  ]),

  ...family('routes/workspace-content.ts', [
    ['share-scope', '/workspaces/:ws/docs:attach', 'POST'],
    ['trusted-local', '/workspaces/:ws/import-tasks', 'POST'],
    ['share-scope', '/workspaces/:ws/huddles', 'POST'],
  ]),

  ...family('routes/tasks-list-create.ts', [['share-scope', '/workspaces/:ws/tasks', 'GET POST']]),
  ...family('routes/tasks-batch.ts', [['trusted-local', '/workspaces/:ws/tasks/batch', 'POST']]),

  // The bare task address, which is a browser's rather than an API's: it
  // redirects to `/workspaces/:ws?task=:taskId`. `trusted-local` because
  // `shareScopeAllows` deliberately leaves bare `tasks/<id>` out of its
  // table — a visitor reads a row over the board doc, not over this path —
  // so the redirect reaches nobody the board page did not already reach.
  //
  // The wildcard row is the SAME module's second answer, and it is a row
  // rather than an omission because an address that is answered is an address
  // the inventory has to name: a GET under a task that no task route claims
  // gets the readable not-found page from here. It does not widen the ones
  // above it — a pattern nothing else matches is what reaches this module,
  // and the specific rows keep their own gates.
  ...family('routes/task-page.ts', [
    ['trusted-local', '/workspaces/:ws/tasks/:taskId', 'GET'],
    ['trusted-local', '/workspaces/:ws/tasks/:taskId/*', 'GET'],
  ]),

  // Board links in the wrong form, redirected to the page they name: the old
  // `review/<id>` spelling (a review item, task, doc or set on this board) and
  // the open route a relative link in a comment is drawn through. Owner-only,
  // as the task address beside them is: no share table names either.
  ...family('routes/board-links.ts', [
    ['trusted-local', '/workspaces/:ws/review/:id', 'GET'],
    ['trusted-local', '/workspaces/:ws/reviews/:id', 'GET'],
    ['trusted-local', '/workspaces/:ws/open', 'GET'],
  ]),

  ...family('routes/task-detail.ts', [
    ['share-scope', '/workspaces/:ws/tasks/:taskId/detail', 'GET'],
  ]),

  ...family('routes/task-status-links.ts', [
    ['share-scope', '/workspaces/:ws/tasks/:taskId/transition', 'POST'],
    ['share-scope', '/workspaces/:ws/tasks/:taskId/evidence', 'POST'],
    ['share-scope', '/workspaces/:ws/tasks/:taskId/links', 'GET POST DELETE'],
    ['share-scope', '/workspaces/:ws/tasks/:taskId/goal', 'POST'],
    ['trusted-local', '/workspaces/:ws/refs:backlinks', 'POST'],
    ['trusted-local', '/workspaces/:ws/refs:backfill', 'POST'],
    ['trusted-local', '/workspaces/:ws/links:titles', 'POST'],
  ]),
  ...family('routes/task-answers.ts', [
    ['share-scope', '/workspaces/:ws/tasks/:taskId/answer', 'POST'],
    ['share-scope', '/workspaces/:ws/tasks/:taskId/answer/undo', 'POST'],
    ['share-scope', '/workspaces/:ws/tasks/:taskId/more-info', 'POST'],
  ]),
  ...family('routes/task-review-ask-back.ts', [
    ['share-scope', '/workspaces/:ws/tasks/:taskId/review-items/:itemId/more-info', 'POST'],
  ]),
  ...family('routes/task-review-items.ts', [
    ['share-scope', '/workspaces/:ws/tasks/:taskId/review-items', 'POST'],
    ['share-scope', '/workspaces/:ws/tasks/:taskId/review-items/:itemId/answer', 'POST'],
    ['share-scope', '/workspaces/:ws/tasks/:taskId/review-items/:itemId/release', 'POST'],
    ['share-scope', '/workspaces/:ws/tasks/:taskId/review-items/:itemId/revise', 'POST'],
    // NOT `share-scope`, and that is the point: every sibling verb above is
    // named in the host guard's member allowlist and this one is not, so no
    // share visitor of any role reaches the address at all. The value lands
    // in the OWNER'S OWN machine's store, so the owner's own admission path
    // is the only one that may write it. The route carries
    // `refuseOwnerOnlyWrite` besides, which is what fails closed if the
    // allowlist ever gains the prefix.
    ['trusted-local', '/workspaces/:ws/tasks/:taskId/review-items/:itemId/secrets', 'POST'],
  ]),
  ...family('routes/task-review-withdraw.ts', [
    ['share-scope', '/workspaces/:ws/tasks/:taskId/review-items/:itemId/withdraw', 'POST'],
    ['share-scope', '/workspaces/:ws/tasks/:taskId/review-items/:itemId/withdraw/undo', 'POST'],
  ]),
  // The access door: off the member allowlist like `secrets`, so no share
  // visitor reaches it, and the handler wants a proof naming the owner, sent
  // same-origin. An agent files an access card and cannot answer it.
  ...family('routes/task-access.ts', [
    ['trusted-local', '/workspaces/:ws/tasks/:taskId/review-items/:itemId/access', 'POST'],
  ]),
  // Off the member allowlist, so trusted-local: the voice queue's undo is
  // the owner's, and a share visitor's answers keep the ways back they had.
  ...family('routes/task-review-answer-undo.ts', [
    ['trusted-local', '/workspaces/:ws/tasks/:taskId/review-items/:itemId/answer/undo', 'POST'],
  ]),
  // The one route that writes the owner's Claude Code settings. Trusted-local
  // for the secrets row's reason — absent from the member allowlist, so no
  // share visitor reaches it — and the handler additionally demands a person
  // proof naming the owner, because trusted-local passes every agent on the box.
  ...family('routes/task-grants.ts', [
    ['trusted-local', '/workspaces/:ws/tasks/:taskId/review-items/:itemId/grant', 'POST'],
  ]),
  ...family('routes/task-done-when.ts', [
    ['trusted-local', '/workspaces/:ws/tasks/:taskId/done-when', 'POST'],
    ['trusted-local', '/workspaces/:ws/tasks/:taskId/done-when/report', 'POST'],
    ['trusted-local', '/workspaces/:ws/tasks/:taskId/done-when/:lineId/check', 'POST'],
  ]),
  ...family('routes/task-fields.ts', [
    ['share-scope', '/workspaces/:ws/tasks/:taskId/after', 'POST'],
    ['share-scope', '/workspaces/:ws/tasks/:taskId/title', 'POST'],
    ['share-scope', '/workspaces/:ws/tasks/:taskId/body', 'POST'],
    ['share-scope', '/workspaces/:ws/tasks/:taskId/assignee', 'POST'],
    ['share-scope', '/workspaces/:ws/tasks/:taskId/due', 'POST'],
    ['trusted-local', '/workspaces/:ws/tasks/:taskId/schedule', 'POST'],
    ['trusted-local', '/workspaces/:ws/tasks/:taskId/wait', 'POST'],
    ['share-scope', '/workspaces/:ws/tasks/:taskId/park', 'POST'],
    ['share-scope', '/workspaces/:ws/tasks/:taskId/archive', 'POST'],
    ['share-scope', '/workspaces/:ws/tasks/:taskId/restore', 'POST'],
  ]),

  ...family('routes/workspace-goals.ts', [
    ['trusted-local', '/workspaces/:ws/goals', 'PUT'],
    ['share-scope', '/workspaces/:ws/goals/add', 'POST'],
    ['share-scope', '/workspaces/:ws/goals/rename', 'POST'],
    ['share-scope', '/workspaces/:ws/goals/reorder', 'POST'],
    ['share-scope', '/workspaces/:ws/goals/:goalId/cascade', 'GET'],
    ['share-scope', '/workspaces/:ws/goals/:goalId/archive', 'POST'],
    ['share-scope', '/workspaces/:ws/goals/:goalId/restore', 'POST'],
  ]),

  ...family('routes/dispatch-and-notes.ts', [
    ['trusted-local', '/workspaces/:ws/dispatches', 'GET POST'],
    ['trusted-local', '/workspaces/:ws/dispatches/:taskId', 'DELETE'],
    ['trusted-local', '/workspaces/:ws/dispatches/:taskId/report', 'GET POST'],
    ['trusted-local', '/workspaces/:ws/tasks/:taskId/notes', 'GET POST'],
    ['trusted-local', '/workspaces/:ws/agents/:agent/notes', 'GET POST'],
  ]),
  ...family('routes/prompt-marks.ts', [
    ['trusted-local', '/workspaces/:ws/agents/:agent/prompts', 'POST'],
  ]),
  ...family('routes/lead-mirror.ts', [
    ['trusted-local', '/workspaces/:ws/agents/:agent/mirror', 'POST'],
  ]),
  ...family('routes/chat-audit-routes.ts', [
    ['trusted-local', '/workspaces/:ws/chat-audit', 'GET POST'],
    ['trusted-local', '/workspaces/:ws/chat-audit/:agent', 'GET'],
  ]),
  ...family('routes/board-agent-notes.ts', [
    ['trusted-local', '/workspaces/:ws/agent-notes', 'GET'],
  ]),

  ...family('routes/workspace-attachments.ts', [
    ['share-scope', '/workspaces/:ws/agents', 'GET'],
    ['trusted-local', '/workspaces/:ws/agents', 'POST'],
    ['trusted-local', '/workspaces/:ws/agents/:agentId', 'DELETE'],
    ['trusted-local', '/workspaces/:ws/agents/:agentId/heartbeat', 'POST'],
    ['trusted-local', '/workspaces/:ws/comment-queue/:id/ack', 'POST'],
    ['trusted-local', '/workspaces/:ws/voice-queue/:id/ack', 'POST'],
    ['trusted-local', '/workspaces/:ws/voice-queue/:id/answer', 'POST'],
  ]),

  ...family('routes/archive.ts', [
    ['trusted-local', '/workspaces/:ws/attachments/:setId/archive', 'POST'],
    ['trusted-local', '/workspaces/:ws/attachments/:setId/unarchive', 'POST'],
    ['trusted-local', '/workspaces/:ws/attachments/:setId', 'DELETE'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/archive', 'POST'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/unarchive', 'POST'],
  ]),

  ...family('routes/review-files.ts', [
    ['share-scope', '/workspaces/:ws/attachments/:setId/threads', 'GET'],
    ['share-scope', '/workspaces/:ws/attachments/:setId/grouped', 'GET'],
    ['trusted-local', '/workspaces/:ws/attachments/:setId/refresh', 'POST'],
    ['trusted-local', '/workspaces/:ws/attachments/:setId/groups', 'POST'],
    ['share-scope', '/workspaces/:ws/attachments/:setId/files', 'GET'],
    ['share-scope', '/workspaces/:ws/attachments/:setId/context-file', 'POST'],
    ['share-scope', '/workspaces/:ws/attachments/:setId/editable-file', 'POST'],
    ['share-scope', '/workspaces/:ws/attachments/:setId/tree', 'GET'],
    ['share-scope', '/workspaces/:ws/attachments/:setId/raw', 'GET HEAD'],
  ]),

  ...family('routes/meetings-calendar.ts', [
    ['share-scope', '/workspaces/:ws/docs/:docId/meetings', 'GET'],
    ['share-scope', '/workspaces/:ws/docs/:docId/meetings/:meetingId', 'GET'],
    ['share-scope', '/workspaces/:ws/docs/:docId/meetings/:meetingId/speakers', 'POST'],
    ['share-scope', '/workspaces/:ws/docs/:docId/meetings/:meetingId/attendees', 'GET'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/meetings/:meetingId/notes-cleanup', 'POST'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/notes-method', 'GET PUT'],
    ['share-scope', '/workspaces/:ws/docs/:docId/meeting-bot', 'GET'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/meeting-bot', 'POST DELETE'],
    ['share-scope', '/api/meeting-engines', 'GET'],
    ['trusted-local', '/api/calendar', 'GET'],
    ['trusted-local', '/api/calendar/events', 'GET'],
    ['trusted-local', '/api/calendar/google', 'DELETE'],
    ['trusted-local', '/api/calendar/google/connect', 'GET'],
    ['trusted-local', '/api/calendar/google/callback', 'GET'],
    ['trusted-local', '/workspaces/:ws/calendar/events/:eventId/join', 'POST'],
  ]),

  ...family('routes/docs.ts', [
    ['trusted-local', '/workspaces/:ws/docs', 'GET POST'],
    ['share-scope', '/workspaces/:ws/docs/:docId/threads/:threadId/promote', 'POST'],
  ]),

  ...family('routes/doc-assets.ts', [
    ['share-scope', '/workspaces/:ws/docs/:docId/assets', 'POST'],
    ['share-scope', '/workspaces/:ws/docs/:docId/assets/*', 'GET HEAD'],
  ]),
  ...family('routes/doc-files.ts', [
    ['share-scope', '/workspaces/:ws/docs/:docId/files/*', 'GET HEAD'],
  ]),
  ...family('routes/doc-components.ts', [
    ['share-scope', '/workspaces/:ws/docs/:docId/components/*', 'GET HEAD'],
  ]),
  ...family('routes/doc-map-key.ts', [
    [
      'share-scope',
      '/workspaces/:ws/docs/:docId/map-key/*',
      'GET',
      'The browser key a map in the doc draws with, answered only while the doc’s live content draws on that basemap: a reader of the doc reads its map.',
    ],
  ]),
  // An agent's component tools; deliberately outside `components/*`.
  ...family('routes/doc-component-agent.ts', [
    ['trusted-local', '/workspaces/:ws/docs/:docId/agent-components', 'GET'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/agent-components/:id/state', 'GET POST'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/agent-components/place', 'POST'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/component-grants', 'POST'],
  ]),
  ...family('routes/whiteboard-routes.ts', [
    ['trusted-local', '/workspaces/:ws/whiteboards', 'POST'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/whiteboard', 'GET POST'],
  ]),
  ...family('routes/doc-metadata.ts', [
    ['trusted-local', '/workspaces/:ws/docs/:docId/metadata', 'GET PUT'],
  ]),
  ...family('routes/doc-voice-feedback.ts', [
    ['trusted-local', '/workspaces/:ws/docs/:docId/voice-feedback.md', 'GET'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/voice-feedback/:file', 'GET'],
  ]),
  ...family('routes/doc-resource.ts', [
    ['share-scope', '/workspaces/:ws/docs/:docId', 'GET'],
    ['trusted-local', '/workspaces/:ws/docs/:docId', 'DELETE'],
    ['share-scope', '/workspaces/:ws/docs/:docId/threads', 'GET'],
    ['share-scope', '/workspaces/:ws/docs/:docId/tasks', 'GET'],
    ['share-scope', '/workspaces/:ws/docs/:docId/lead-presence', 'GET'],
    ['share-scope', '/workspaces/:ws/docs/:docId/status', 'GET'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/outline', 'GET'],
    ['share-scope', '/workspaces/:ws/docs/:docId/diff', 'GET'],
    ['share-scope', '/workspaces/:ws/docs/:docId/activity', 'POST'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/title', 'PUT'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/plan', 'POST'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/plan-request', 'POST'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/review-request', 'POST'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/research-request', 'POST'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/home', 'GET PUT DELETE'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/hooks/fire', 'POST'],
  ]),

  ...family('routes/doc-threads-routes.ts', [
    ['share-scope', '/workspaces/:ws/docs/:docId/threads', 'POST'],
    ['share-scope', '/workspaces/:ws/docs/:docId/threads/by_find', 'POST'],
    ['share-scope', '/workspaces/:ws/docs/:docId/threads/:threadId', 'GET'],
    ['share-scope', '/workspaces/:ws/docs/:docId/threads/:threadId/comments', 'POST'],
    ['share-scope', '/workspaces/:ws/docs/:docId/threads/:threadId/answer', 'POST'],
    ['share-scope', '/workspaces/:ws/docs/:docId/threads/:threadId/answer/undo', 'POST'],
    ['share-scope', '/workspaces/:ws/docs/:docId/threads/:threadId/edit-comment', 'POST'],
    ['share-scope', '/workspaces/:ws/docs/:docId/threads/:threadId/revise', 'POST'],
    [
      'owner-in-handler',
      '/workspaces/:ws/docs/:docId/threads/:threadId/withdraw',
      'POST',
      'the guard admits `threads/*`; `doc-threads-routes.ts` refuses a visitor itself',
    ],
    [
      'owner-in-handler',
      '/workspaces/:ws/docs/:docId/threads/:threadId/withdraw/undo',
      'POST',
      'the guard admits `threads/*`; `doc-threads-routes.ts` refuses a visitor itself',
    ],
    [
      'owner-in-handler',
      '/workspaces/:ws/docs/:docId/threads/:threadId/summary',
      'POST',
      'the guard admits `threads/*`; `doc-threads-routes.ts` refuses a visitor itself',
    ],
    ['share-scope', '/workspaces/:ws/docs/:docId/threads/:threadId/resolve', 'POST'],
    ['share-scope', '/workspaces/:ws/docs/:docId/threads/:threadId/reopen', 'POST'],
    [
      'owner-in-handler',
      '/workspaces/:ws/docs/:docId/threads/:threadId/progress',
      'POST',
      'the guard admits `threads/*`; `doc-threads-routes.ts` refuses a visitor itself',
    ],
    ['share-scope', '/workspaces/:ws/docs/:docId/threads/:threadId/reanchor', 'POST'],
    ['share-scope', '/workspaces/:ws/docs/:docId/threads/:threadId/rewrite_region', 'POST'],
    ['share-scope', '/workspaces/:ws/docs/:docId/threads/:threadId/insert_after', 'POST'],
    ['share-scope', '/workspaces/:ws/docs/:docId/threads/:threadId/insert_blocks_after', 'POST'],
  ]),

  ...family('routes/doc-held-routes.ts', [
    ['share-scope', '/workspaces/:ws/docs/:docId/held/release', 'POST'],
  ]),

  ...family('routes/doc-thread-linked-item.ts', [
    [
      'owner-in-handler',
      '/workspaces/:ws/docs/:docId/threads/:threadId/linked-items',
      'POST',
      'the guard admits `threads/*`; the handler refuses a visitor, since the item may be on a board they were not given',
    ],
  ]),

  ...family('routes/doc-edit-routes.ts', [
    ['trusted-local', '/workspaces/:ws/docs/:docId/content', 'POST'],
    ['share-scope', '/workspaces/:ws/docs/:docId/content', 'GET'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/reparse_from_disk', 'POST'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/agent_anchors', 'POST'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/agent_anchors/:anchorId', 'DELETE'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/agent_anchors/:anchorId/edit', 'POST'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/agent_anchors/:anchorId/insert_blocks', 'POST'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/find_and_replace', 'POST'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/block_edits', 'POST'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/delete_block_at_anchor', 'POST'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/delete_blocks_in_range', 'POST'],
    ['trusted-local', '/workspaces/:ws/docs/:docId/delete_section', 'POST'],
    ['share-scope', '/workspaces/:ws/docs/:docId/suggestions', 'GET'],
    ['share-scope', '/workspaces/:ws/docs/:docId/suggestions/resolve_all', 'POST'],
    ['share-scope', '/workspaces/:ws/docs/:docId/suggestions/:sid/accept', 'POST'],
    ['share-scope', '/workspaces/:ws/docs/:docId/suggestions/:sid/reject', 'POST'],
  ]),

  // Every value the repo registry reads and writes is a HOST PATH — a
  // checkout root, a repo's main directory, the absolute path of a copy — so
  // the family sits behind `offBox`, the gate `POST /api/deploy` uses:
  // loopback socket address, no `cf-ray`, no share or collab visitor, and no
  // browser on this machine either.
  ...family('routes/repos.ts', [
    ['loopback-only', '/api/repos', 'GET'],
    ['loopback-only', '/api/repos/checkouts', 'POST DELETE'],
    ['loopback-only', '/api/repos/live-copy', 'GET'],
  ]),

  // The lead's mount table sits behind `offBox`, which is the gate
  // `POST /api/deploy` uses: loopback socket address, no `cf-ray`, no share
  // or collab visitor, no browser. Host paths go in and come out of it.
  ...family('routes/mounts.ts', [
    ['loopback-only', '/api/mounts', 'GET POST DELETE'],
    ['loopback-only', '/api/mounts/files', 'GET'],
    ['loopback-only', '/api/mounts/privacy', 'PUT'],
    ['loopback-only', '/api/mounts/conventions', 'GET PUT'],
    ['loopback-only', '/api/mounts/meetings', 'GET PUT'],
    // The bytes themselves are member-facing rather than lead-only, so they
    // are not behind `offBox` — but `shareScopeAllows` does not name
    // `/mounts/…`, so a share visitor never reaches them, and the handler
    // refuses one anyway. A project marked `local-only` narrows these two
    // further, to the box, at serve time — and so does a single MOUNT marked
    // that way, which is how a project shares its harmless folders while one
    // sensitive folder stays on the machine.
    ['trusted-local', '/mounts/:fileId', 'GET HEAD'],
    ['trusted-local', '/mounts/:fileId/raw', 'GET HEAD'],
  ]),

  // An attached dev server. The attach is an agent's bind; every path under
  // an app is a member's read, which the host guard admits for an app filed
  // on the board in the path.
  ...family('routes/apps.ts', [
    ['trusted-local', '/workspaces/:ws/apps', 'POST'],
    [
      'share-scope',
      '/workspaces/:ws/apps/:docId',
      'GET HEAD POST',
      'The POST is the waiting page’s “Ask again”: no input, a fixed notice to the agent already told, one per outage per two minutes (`AppOutages.askAgain`).',
    ],
    [
      'share-scope',
      '/workspaces/:ws/apps/:docId/*',
      'GET HEAD POST PUT PATCH DELETE',
      'The app’s own pages and its own saves. A write is refused to a share-link visitor and to another origin by `appWriteRefusal` (`app-proxy.ts`). A websocket upgrade here is answered by `routes/upgrade-stream.ts` through `routes/app-socket.ts`, behind the same gate as the page.',
    ],
  ]),

  ...family('routes/shell-static.ts', [
    ['share-scope', '/app/*', 'GET'],
    ['share-scope', '/widget/*', 'GET'],
    ['share-scope', '/widget.js', 'GET'],
    ['share-scope', '/widget.esm.js', 'GET'],
    ['share-scope', '/widget.iife.js', 'GET'],
    ['share-scope', '/favicon.ico', 'GET'],
    ['share-scope', '/manifest.webmanifest', 'GET'],
    ['share-scope', '/apple-touch-icon.png', 'GET'],
    ['share-scope', '/icon.svg', 'GET'],
    ['share-scope', '/icon-192.png', 'GET'],
    ['share-scope', '/icon-512.png', 'GET'],
    ['trusted-local', '/sw.js', 'GET'],
    ['trusted-local', '/sw.js.map', 'GET'],
    ['share-scope', '/workspaces/:ws/activity', 'GET'],
    ['share-scope', '/workspaces/:ws/library', 'GET'],
    ['share-scope', '/workspaces/:ws/mockups/:docId', 'GET'],
    ['share-scope', '/workspaces/:ws/whiteboards/:docId', 'GET'],
    ['share-scope', '/workspaces/:ws/attachments/:setId', 'GET'],
    ['trusted-local', '/demos/*', 'GET'],
    ['trusted-local', '/settings', 'GET'],
    ['trusted-local', '/settings/prompts', 'GET'],
    ['trusted-local', '/settings/prompts/:id', 'GET'],
    ['trusted-local', '/signin', 'GET'],
    ['trusted-local', '/', 'GET'],
    ['trusted-local', '/projects/:owner', 'GET'],
  ]),

  // The two tail answers for an address that no longer exists, in the order
  // they run. `stale-client.ts` is above `wrong-prefix.ts`, so a family named
  // by both is answered 410 and belongs to the first — which is why four of
  // wrong-prefix's seven families are not listed under it here.
  ...family(
    'routes/stale-client.ts',
    PRE_CUTOVER_FAMILIES.flatMap((f): Row[] => [
      ['trusted-local', `/api/${f}`, ANY_METHOD],
      ['trusted-local', `/api/${f}/*`, ANY_METHOD],
    ]),
  ),
  ...family(
    'routes/wrong-prefix.ts',
    WRONG_PREFIX_ONLY_FAMILIES.flatMap((f): Row[] => [
      ['trusted-local', `/api/${f}`, ANY_METHOD],
      ['trusted-local', `/api/${f}/*`, ANY_METHOD],
    ]),
  ),
];
