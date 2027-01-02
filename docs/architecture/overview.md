# Architecture Overview

**Goal:** one person and a team of agents share one live workspace — docs,
mockups, dev servers, a board, meetings — so giving feedback is as fast as
pointing at a thing and saying "this". This page is a map of how the code is
arranged; detail lives in the subsystem docs it links. Why it is worth building
is [docs/product/vision.md](../product/vision.md), and the guiding principles
are [principles.md](principles.md). Read this page before non-trivial work.

## The packages, and what is inside `server`

```mermaid
flowchart TB
  subgraph browser[Browser]
    app["workspaces-app<br/>9 bundles: doc · board · settings · signin · landing · reviews · whiteboard · account · sentry"]
    wid["widget<br/>injectable web component"]
  end
  plug["plugin<br/>skills · hooks · bundled mcp"]
  mcp["mcp<br/>stdio MCP server"]
  subgraph srv["server — one Bun process"]
    edge["HTTP edge<br/>server.ts · routes/ · middleware/ · shells.ts · board-first-reads.ts · app-waiting-page.ts · member-home.ts<br/>request-admission · request-attribution · board-sockets<br/>socket-handlers · socket-write-gate · server-options · feature-module · hono-env<br/>route-role-rules · socket-role-rules · agent-tool-rules<br/>connector/ (hosted MCP at /mcp)"]
    docs["Doc store and attachments<br/>doc-store.ts · doc-state/ · cold-threads-cache.ts · churn-map.ts · doc-history/ · binds.ts · file-binding.ts · file-conflict-frame.ts · file-stamp.ts · flat-text-patch.ts<br/>doc-*.ts · uncollected-docs.ts · ydoc-sizes.ts · doc-origin-repo.ts · doc-key.ts · repo-registry.ts<br/>repo-registry-file.ts · repo-registry-checkouts.ts<br/>doc-thread-merge.ts · doc-identity-plan.ts · doc-identity-migration.ts<br/>doc-identity-renames.ts · doc-identity-journal.ts · doc-identity-check.ts<br/>attachment-backfill.ts<br/>note-list-gap-repair.ts · note-list-gap-corpus.ts<br/>mount-registry.ts · mount-registry-file.ts · mount-scan.ts<br/>mount-reconcile.ts · mount-scan-cache.ts · mount-store.ts · attachment-privacy.ts<br/>mockup-capture.ts · mockup-versions.ts · mockup-live.ts · mockup-widget.ts<br/>mockup-linked-items.ts · linked-review-item.ts · mockup-frame.ts · mockup-frame-scripts.ts · frame-host.ts · frame-ticket.ts · app-frame.ts · app-state/ · nested-frame-token.ts · mockup-page-links.ts · app-proxy.ts · app-attach-probe.ts · app-page-check.ts · app-page-live/ · app-outage.ts · app-upstream-timing.ts · page-thread.ts<br/>whiteboard/ · agent-spots.ts · person-presence.ts · presence-identity.ts<br/>bound-file-sync/ (its own process: a moved board's bound files, from the Mac)<br/>yjs-protocol.ts · sse.ts · sse-mux.ts · sse-writer.ts<br/>comment-hold.ts (whose comments wait for an editor's release)<br/>doc-chart-errors.ts (why a PlotChart block will not draw, for get_doc)"]
    board["Board<br/>tasks.ts · task-*.ts · board-timings.ts · review-items/<br/>home-pane.ts · for-you.ts · thread-seen.ts · agent-note-placement.ts · board-membership.ts · seed-board.ts · activity.ts<br/>library.ts · library-location.ts · library-folders.ts · library-lister.ts · library-views.ts · library-stars.ts · library-sets.ts<br/>review-plan · review-sizing · cross-review-queue · cross-review<br/>review-answer-ledger · board-summary · event-log-tail · landing-review · landing-goals · landing-changes · landing-nav<br/>review-size-prefs · review-ranks · review-key · ask-feed · feedback-owner<br/>home-feed · home-feed-item · home-feed-followers · home-remotes · home-remotes-config · home-remote-tokens · home-remote-answers · landing-remote · lead-status · home-lead-watch<br/>lead-rank-wiring · held-window · inbox/ · broker/ · coach/"]
    meet["Meetings<br/>meetings.ts · meeting-*.ts · notes-*.ts<br/>notes-edit-guard.ts · notes-invented-links.ts · notes-scheme-links.ts<br/>notes-method-*.ts · transcribe-*.ts · recall*.ts"]
    keep["Keep-moving<br/>stall-wiring · stall-wiring-context · stall-verdict · stall-snapshot<br/>ready-work-snapshot · comment-queue-bridge · parked-comments · stall-gate · stall-nudge<br/>stall-escalation · remote-escalations · waiting-unfiled-escalation<br/>waiting-unfiled-review · waiting-unfiled-sidecar<br/>waiting-unfiled-routing · waiting-unfiled-frame<br/>waiting-unfiled-filing<br/>unanswered-thread · keep-moving · owner-ask · waiting-unfiled · blockage-lift<br/>keep-moving-verdict · ui-review-gate<br/>stall-frame-news · wake-sent-sets · slow-comments<br/>ready-nudge · ready-gate · ready-release · board-activity"]
    ident["Identity and sharing<br/>auth/ · share/ · identities.ts · person-agent-link.ts · addressees.ts · private-messages.ts · direct-messages.ts · fresh-signin.ts<br/>sharing-notice.ts · sharing-off-door.ts<br/>org-relay/ (its own process)<br/>github-hub.ts · github-merge-tasks.ts · github-relay/ (its own process) · git-push/ · git-relay/ (its own process)<br/>agent-connect/ (a member's own agent, by one link) · agent-access-wiring.ts (builds the links, the agent tokens and the connect service in one call)<br/>provisioning/ (pure helpers the infra scripts and CI workflows share: push keys, move steps, CI secrets, token rotation)"]
    prompts["Model prompts<br/>prompt-catalog.ts · prompt-store.ts<br/>prompt-sections.ts · routes/prompts.ts"]
    ops["Ops<br/>deploy*.ts · dependency-install.ts · client-release.ts · plugin-release.ts<br/>sentry.ts · sentry-projects.ts · attach-mounts.ts<br/>supervisor-health.ts · supervisor-restarts.ts · supervisor-reap.ts · supervisor-hang-capture.ts · supervisor-stop.ts · supervisor-boot-steps.ts · supervisor-boot-progress.ts · supervisor-client-build.ts · server-starts.ts<br/>liveness.ts · event-loop.ts · sync-waits.ts · process-sample.ts · heap-probe.ts · memory-log.ts · memory-footprint.ts · held-sizes.ts · connection-counts.ts · forced-collection.ts<br/>slow-load-alarm.ts · spend-alarm.ts · page-loads.ts · shell-timing.ts · home-build-timing.ts<br/>machine-burn-timer.ts"]
  end
  core["core — pure shared library"]
  disk[("data dir<br/>.ydoc · JSONL · JSON")]
  files[("bound files<br/>.md in the user's repos")]

  app -->|"REST · Yjs WS · SSE"| edge
  wid -->|REST| edge
  plug --> mcp
  mcp -->|"REST · SSE"| edge
  edge --> docs & board & meet & ident & ops & prompts
  board & meet & keep --> prompts
  prompts --> disk
  board --> keep
  docs <--> files
  docs & board & meet --> disk
  app & wid & mcp -.-> core
  srv -.-> core
```

| Package | What it is | Hard constraint |
| --- | --- | --- |
| `core` | Wire types, the Yjs⇄markdown document model, anchors, attachment-set ids (`attachment.ts`), review-item rules (`review-item*.ts`, re-exported through `review-item.ts`; the quality gate's verdict predicates are `review-item-gate.ts`, the answered and withdrawn facts both read are the leaf `review-item-retired.ts`, the reply readers that judge a person's typed reply are `review-item-reply.ts`, and a UX ask's mock excerpt — its limits and the sandboxed document a card loads it in — is `review-item-excerpt.ts`), another server's review item as Home shows it (`home-remote-item.ts`, types only), goal arithmetic, schedule rules and their English, prompts. | Imports no other workspace package. No `node:` I/O beyond path math, no DOM. |
| `server` | The one process: data dir, the doc store, board, meetings, auth, sharing, deploys. | The only writer of durable state. Everything else asks it. |
| `workspaces-app` | The browser client, six bundles from `scripts/build.ts`. Home's is `landing-app.ts`, with `landing-live.ts` (redraws), `landing-inbox.ts` and `landing-remote-item.ts` (opens another server's item in the review card). | Ships as static assets the server publishes as a numbered release. |
| `mcp` | The MCP connector agents talk to — a **client** of the server's REST and SSE. Its per-session wiring is `connector-session.ts`, which the server hosts, one per agent, working directory and default board, behind `/mcp` (`server/src/connector/`). `relay/` is the node relay: a stdio-to-`/mcp` forwarder with no tool code of its own. `mcp.ts`, the full stdio child, is no longer shipped in the plugin (its last release is the git tag `mcp-full-child-rollback`); the tests that drive tools over stdio run it from source. `server-client.ts` builds Hono's typed client (`hc`) over the child's `http()` call, one per server app or route contract. `tool-schemas.ts` is the `tools/list` table; a family that changes with its own feature keeps its schemas in a `*-schemas.ts` beside it (folders, people, whiteboards, components, the inbox). Every tool, and the plumbing that attaches, heartbeats, acks a queued row, restores watches and declares a lead, sends through it, so a renamed server field fails typecheck there. Two things stay raw on purpose: `http-client.ts` and `server-client.ts` themselves, because they are the transport `hc` sends through, and `read_doc_outline`'s GET, which has its route-table row now and has not been moved onto `hc` yet. Its import from `server` is `import type` only. | No business logic the server does not also enforce. |
| `widget` | The injectable comment widget for mockups and dev servers. The board imports it into its own bundle, and so does a markdown doc page (`doc/doc-comment-buttons.ts`, a lazy chunk; none on a `cw-embed=1` page), rather than loading `/widget.esm.js`, because that bundle carries its own Yjs and a page must run one copy (`check:client-boot` counts them). `widget-iife.ts` is only the script-tag bundle's entry: it imports `widget.ts` and exports nothing. | 40 KB gzipped (`check:widget-size`). Vanilla JS, no framework deps. |
| `components` | `@claude-workspaces/components`: components that run unchanged in a doc and on a site, packed into a tarball (`scripts/pack.ts`) a site installs with no Workspaces server. Today the street map: `map.ts` is the mount a doc tag or a site calls, over live doc state or a JSON snapshot: the board's `<StreetMap>` chunk is that mount (`workspaces-app/src/map-entry.ts` re-exports it, `mdx-street-map.ts` calls it); `draw.ts` is its Leaflet renderer. GeoJSON `layers` (line, polygon, heatmap): `layers.ts` judges the props and data against the caps, `layer-control.ts` fetches `url` layers and draws the switch list, `draw-layers.ts` puts paths on the points' canvas in declared order, and `heat.ts` is the heatmap's own canvas. `popup-node.ts` builds every popup and tooltip as text nodes, from the card shape `core/map-card.ts` reads for markers, points and layers alike. Footnotes for a published page: `footnotes.ts` draws a plain page's notes in its margin or a popover, `footnote-page.ts` reads them off the page, and `footnote-css.ts` is the one source of a note's look, which the board's build also puts into `doc.css` (`workspaces-app/scripts/doc-css.ts`). A shared sketch for a MapLibre map: `sketch-model.ts` keeps layers and strokes on a Yjs doc with no run-time Yjs import, `sketch-maplibre.ts` draws them and runs Terra Draw's tools and the eraser, `sketch-panel.ts` is its side panel, and `sketch-link.ts` reads and writes the links to one stroke. | The packed tarball names no dependency (Leaflet and Terra Draw are bundled in) and nothing in this repo. Its source imports `core` and nothing else here. |
| `plugin` | Skills, hooks, the node relay bundled from `mcp/src/relay/` (`mcp/relay.js`), and `relay/relay.swift`, the compiled relay's source. The launcher compiles it on first use. | Version bumped in two places; see CLAUDE.md. No compiled binary is ever committed. |

### Outside the packages: `templates/`

`templates/` holds starters that a new app copies into its own repository.
Nothing in `packages/` imports them, and they import nothing from it.
`templates/signin/` is a Cloudflare Worker that provides sign-in with Hono,
Better Auth and D1; its [README](../../templates/signin/README.md) covers how
to copy it. The repo's gates still cover these folders: the root workspace
installs their dependencies, the root `tsconfig.json` typechecks them, and
vitest's `node` project runs their tests.

## Layers inside each package

### `server`

**Imports point downward only** — a file may import its own layer and every layer below it, never one above.

| Layer | Where it lives (examples; the full list is [server-layers.md](server-layers.md)) | Why it is its own layer |
| --- | --- | --- |
| **HTTP** | `server.ts`, `routes/**`, `middleware/**`, `shells.ts`, `request-admission.ts`, `request-attribution.ts`, `socket-handlers.ts`, `board-sockets.ts` | The only code that knows about HTTP. Parse, admit, call one service, format. What each member role may do at each address, socket frame and agent tool is three tables admission reads: `route-role-rules.ts`, `socket-role-rules.ts`, `agent-tool-rules.ts`. A commenter's comments are held in the doc's `heldThreads` root (core `held-threads.ts`, decided by `comment-hold.ts`) until an editor releases them; nothing that serves an agent reads that root. |
| **Services / stores** | `doc-store.ts` and its `doc-*.ts` collaborators, `tasks.ts` and the `task-*` stores, `review-items/**`, `home-pane.ts`, `share/**`, `auth/**`, the `meeting-*` and `notes-*` families, `sse.ts`, `activity.ts` | Owns durable state and orchestrates one change across stores and adapters. |
| **Domain (pure)** | `task-owner.ts`, `task-fields.ts`, `safe-path.ts`, `keep-moving.ts`, `stall-gate.ts`, `owner-ask.ts`, the pure `notes-*` readers | Functions over values: no clock, filesystem or socket unless passed in, so a rule is testable without a server. |
| **Adapters** | `transcribe-*.ts`, `recall*.ts`, `summarize.ts`, `deploy*.ts`, `client-release.ts`, `share/cf-api.ts`, `secret-store.ts`, `git-diff.ts`, `git-binary.ts`, `held-drives.ts`, `real-path.ts`, `sentry.ts`, `outbound-fetch.ts` | One vendor or OS facility each, behind an injected interface, so a swap or a test double touches one file and no state. |
| *Composition root* | `bin.ts`, `server-config.ts`, `server-deps.ts`, `start-contract.ts`; and the factories `server.ts` calls to wire services: `dispatch-wiring.ts`, `task-store-wiring.ts`, `voice-wiring.ts`, `roster-wiring.ts`, `agent-access-wiring.ts`, `agent-caller-wiring.ts`, `sharing-notice-wiring.ts`, `server-urls.ts`, `workspaces-of-member.ts`, `board-project.ts`, `share-sweep.ts`, `boot-passes.ts`, with the handle type in `server-handle.ts` | Reads the environment once, builds adapters, wires services. Beside the stack, not on top of it. |

- **Imports point one way: `server.ts` → `routes/` → everything else.** A module that names a URL path lives under `routes/`. The rule is [.claude/rules/code-health.md](../../.claude/rules/code-health.md), "A route lives in `routes/`", and `bun run check:imports` enforces it. Another package reads `routes/` only through `routes/contracts.ts`, the typed route contracts as types.
- Where each module sits, module by module: [server-layers.md](server-layers.md), [meeting-modules.md](meeting-modules.md), [ops.md](ops.md) and [doc-store.md](doc-store.md).
- `meeting-speaker-rename.ts` joins the `meeting-*` family the Meetings box already draws: the notes page's rename of a voice, live or ended, called by `routes/meetings-calendar.ts`. It adds no arrow.
- The notes passes `notes-nest-guard.ts`, `notes-boundary-repeat.ts`, `notes-speaker-backfill.ts`, `notes-name-spelling.ts` and `notes-solo-asks.ts` join the `notes-*` family the Meetings box already draws, and add no arrow. [meeting-modules.md](meeting-modules.md) says where each runs.
- `board-key-terms.ts`, `meeting-room.ts`, `meeting-attendees.ts` and `notes-speaker-names.ts` join the same family: the names a recording listens for, how many voices it may tell apart, the calendar event's names, and the names the notes heard. The one new arrow is from the meetings to the owner's calendar, read through `recall-calendar.ts` or `broker/google.ts`. In `workspaces-app`, `speaker-invited.ts` is a section of the speaker-tag menu.

### `workspaces-app`

- It layers the same way: entries, controllers, views, models, transport.
- Its models are DOM-free, which is what lets `board/board-model.ts`, `board/board-review-model.ts` and `board/board-presence-model.ts` be tested without a document.
- `doc-access.ts` is transport beside `doc-cache.ts`: it reads the access level the server sends each doc socket, so the editor locks for a view or comment member, and it tells `doc-cache-boot.ts` to drop a copy holding edits the server refused.
- `file-conflict.ts` is transport beside it: it reads the server's frame that a doc kept an edit over a changed file, for the page's notice (`doc/file-conflict-notice.ts`) and a component's `source.onFileConflict`. The server sends it from `file-conflict-frame.ts`.
- `early-copy.ts` puts a doc's bytes, read over HTTP, into the page's Yjs doc ahead of its socket, for the board and the doc page; `doc-early-read.ts` is where the doc page's bytes come from ([client-and-core.md](client-and-core.md)).
- `doc-cache-db.ts` is the IndexedDB half of `doc-cache.ts`: one database with one store, where a failure, or an open that does not answer within 4s, reads as no copy, so the doc mounts from the server.
- `kept-shell.ts` is a controller beside `offline-worker.ts`: a page that started from the HTML kept on this device follows the server's answer for it, to a refusal or a new build ([client-and-core.md](client-and-core.md)).
- `right-panel/` is the one right panel every page shares: a strip of tabs, "Show both" and Close over one or more modules. The lead chat builds it inside its own frame (`lead-chat/lead-chat-panel.ts`), so the chat's placer docks it or makes it a sheet, and publishes it (`page-panel.ts`) for a doc to move its comments drawer into (`doc/comments-panel.ts`). On a mock or an app the host page lists the frame's threads in it (`frame-comments.ts`), over a postMessage link to the frame (`frame-thread-link.ts`).
- `mic-tab-notice.ts` is the view of core's `mic-tabs.ts`: the steady line beside the agent button that says another tab of this browser has the microphone on too, naming that tab's meeting or page. The lead chat mounts it, since its meeting and voice are a page's microphones.
- `mdx-component-source.ts` is what a component in an `.mdx` doc reads and writes its own tag through: it finds the block's shared text by place, writes into it, keeps this page's undo, and holds remounts while a person edits. `mdx-component-follow.ts` and `mdx-edited-views.ts` carry an open edit over to the block that replaces the tag's when the doc's file changes ([client-and-core.md](client-and-core.md)).
- `new-tab-click.ts` is the one guard behind every in-app place: a plain click moves the page in place, while Cmd/Ctrl, Shift and middle clicks open a new tab or window. A real link gets that from the browser. A row or button that cannot be a link carries `data-href`, and one capture listener on the document opens that address.
- `rich-text/` is the doc's editor over part of a component tag's source, with no Yjs of its own. It takes its extensions from `prose-extensions.ts`, the one list `editor.ts` also uses, with the rules for typed `**` and `_` in `mark-input-rules.ts`, and its select-all rule from `select-all-inside.ts`, shared with the composer ([client-and-core.md](client-and-core.md)). `composer-markdown.ts` is how the comment box writes and reads a comment's text.
- `account/` is the way out on every page: `<cw-account>` (the chip, or the rows in a doc's More menu) over the board's own menu (`board/me-menu.ts`), what a sign-out clears from the device, and what other tabs do. `account-page.ts` is its entry (`account.js`) for a page whose own script does not carry it. `doc-cache-dbs.ts` is the part of the doc copies it clears, apart from `doc-cache.ts` so those pages load no Yjs ([security.md](security.md)).
- `presence-page.ts` is the entry a share visitor's mock or app host page loads instead of the lead chat (`presence.js`): it joins the board's presence for that doc, so the visitor is seen and can follow ([app-state.md](app-state.md)).
- Module placement: [client-and-core.md](client-and-core.md).

### `core`

- `core` is three tiers: wire types, the document model (`prose-*.ts`, `anchor/**`, `redline.ts`), then the rules both sides must compute identically (`review-item*.ts`, `effort-*.ts`, `goal-effort.ts`). `tag-props.ts` is one of those rules: the literal reader for an `.mdx` tag's props, which the page draws a component's preview with and the server reads a `<StreetMap src>` with to decide which data file a doc's visitor may fetch, so the two cannot disagree.
- It imports no other workspace package. `safe-file.ts` and `discovery-file.ts` are the exceptions to its no-I/O rule ([server-edge.md](server-edge.md)).
- `held-merge.ts` folds a commenter's held comments into the threads a page draws. It imports no Yjs, so the widget's off-budget chunk can use it; `held-threads.ts` is the Yjs half.
- `comment-escapes.ts` says which backslashes in a comment's text are escapes. The comment box writes them and both comment renderers read them ([comments.md](comments.md)).
- `kept-shell.ts` is what the server, the service worker and the page agree on for a page started from the device: which HTML may be kept, under which names, and the script it starts with ([security.md](security.md)).
- `mic-tabs.ts` is which other tabs of this browser have a Workspaces microphone on, over one `BroadcastChannel`. `pcm-audio.ts`'s `createAudioPump`, the one place every caller's microphone graph opens, reports each open and close to it, so the meeting, the lead chat's voice and the widget mic are all counted without each caller doing it. It touches the browser (`BroadcastChannel`, `sessionStorage`) the way `pcm-audio.ts` does.
- `lead-address.ts` decides whether a meeting line calls the board's lead ("Claude, …", "Team Lead, …", the lead's own name). It is re-exported through `lead-chat.ts`, whose line count it was moved out of.
- Module placement: [client-and-core.md](client-and-core.md).

### `mcp`, `widget`, `components`, `plugin`

- The constraint on each is in the package table above.
- `mcp` imports from `server` with `import type` only.
- In `widget`, a served mock's host page posts the part of its frame on the
  reader's screen (`mock-host-view.ts`), and the widget inside places its
  controls within it (`widget-screen.ts`): a phone keyboard or a pinch resizes
  only the top-level visual viewport, which the frame cannot read.
- `mock-host-report.ts` is the host page's load report, and
  `mock-frame-address.ts` chooses the address its frame is asked for
  ([mockups-and-apps.md](mockups-and-apps.md)).
- `mock-panel-link.ts` is the frame's end of the link that lets a member's
  host page list a mock's threads in its right panel, and
  `widget-host-list.ts` keeps the frame's own comment view shut while it
  does ([comments.md](comments.md)).
- `app-live/` is `app-live.js`, which keeps an attached app's open page on
  its file's newest version; `frame-seed.ts` is what a frame's `window.name`
  may carry, shared by the host page and that reload.
- `widget-held.ts` draws a commenter's held comments and the release button
  on a mock or dev server. It loads with the comment view in `mic.js` and
  `mockup-live.js`, never in the 40 KB bundle.
- `app-kit` packs the collab core for apps outside this repo. Besides
  `do/` (the core in a Durable Object: `durable-room.ts` for doc sockets,
  `durable-presence.ts` for presence sockets in the same object) and
  `client/` (the page side), `access/` verifies a Cloudflare Access token
  into a principal for a Worker app; it imports only the core's types.
  `agent-connect/` lets such an app's people connect their own agent with one
  link ([agent-connect.md](agent-connect.md)).

## The main data flows

```mermaid
flowchart LR
  subgraph f1["A comment: browser → .ydoc → agent"]
    B1[Browser] -->|Yjs update over WS| R1["Live doc<br/>doc-store.ts"]
    R1 -->|debounced persist| Y1[(".ydoc · bound .md")]
    R1 -->|thread event| S1["SSE bus<br/>sse.ts · sse-mux.ts · sse-writer.ts"]
    S1 -->|channel frame| A1["Agent<br/>mcp watch_doc"]
  end
  subgraph f2["A task: MCP tool → board"]
    A2[Agent] -->|tool call| M2[mcp] -->|"REST /workspaces/{id}/tasks"| G2["write gate<br/>owner · shape · deps"]
    G2 --> T2["TaskStore<br/>tasks.ts"] --> J2[("tasks JSON · activity JSONL")]
    T2 -->|SSE| H2[Board tab]
  end
  subgraph f3["A meeting tick"]
    Mic[Browser mic] -->|PCM16| W3["WS /audio/&lt;docId&gt;"] --> Rl[MeetingRelay]
    Rl <-->|turns| En[Transcription engine]
    Rl --> St[("append-only transcript")]
    Rl --> N3["Notes session<br/>pause-or-cadence clock"]
    N3 -->|"Haiku compose · planNotesMerge"| D3[Doc notes section]
  end
```

- **The file is the source of truth at rest, the live doc at runtime, both directions debounced.** That is why a plain `Write` to a bound file loses: the doc reasserts itself a second later while git still exits 0. Backups and conflict handling: [doc-store.md](doc-store.md).
- **A new field needs three additions: MCP tool schema, route and service.** The route is the one nothing type-checks, so add an HTTP-level test for every new parameter.
- **The audio socket is the meeting's lifecycle.** Every way it can end ends the meeting exactly once, and nothing word-rate enters the SSE buffer.
- **Flows that cross boards, servers or organizations** (the cross-board review, Home across servers, the org relay, GitHub events, a lead's push, the coach): [cross-board.md](cross-board.md).

## Subsystem docs

One line per subsystem. When you add a top-level module, add it to the diagram or to its subsystem's line here, and put the detail in the subsystem doc.

**The server and its edge**

- [server-edge.md](server-edge.md) — routes and the route table, Hono, span names, the MCP connector and relay, sign-in, fresh sign-in, clock loops, and safe file reads.
- [routes.md](routes.md) — every front-door path pattern and the gate it sits behind, generated from `route-table-rows.ts`.
- [security.md](security.md) — the trust boundaries, and which gate decides each one.
- [agent-connect.md](agent-connect.md) — a member connects their own agent to one board with one link; the code, the grant's limits, and how it ends. `core/agent-connect.ts` holds the shapes the page and server share. `core/name-as-data.ts` prints a typed name in a page an agent follows, for this link and the app kit's.
- [lead-tree-containment.md](lead-tree-containment.md) — every server path that touches a walled lead's files, and how each is contained.
- [model-prompts.md](model-prompts.md) — the voice router's model seam and the prompt catalog.
- [ops.md](ops.md) — the Ops box: health, restarts, liveness, memory, deploy, and the relay LaunchAgents a deploy restarts.
- [supervisor.md](supervisor.md) — the health check that decides prod's server is dead, its budgets and its restart limit.

**Docs, surfaces and comments**

- [doc-store.md](doc-store.md) — document identity, mounted folders, attachment sets, bound-file sync, and the doc-store modules.
- [doc-metadata.md](doc-metadata.md) — the front-matter schema a folder declares for its docs.
- [mockups-and-apps.md](mockups-and-apps.md) — mockups and their rounds, the sandboxed frame, whiteboards, presence, dev servers.
- [comments.md](comments.md) — comments on docs, mocks and apps, and review items answered where their comment lives.
- [collaboration-core.md](collaboration-core.md) — the collaboration core, the app kit, the Worker host, and how every doc and board socket syncs through the core.
- [client-and-core.md](client-and-core.md) — module placement in `workspaces-app` and `core`.

**Board, agents and keep-moving**

- [board-state.md](board-state.md) — the task store, its Yjs mirror, task projection, "Done when", compaction, and the done-task archive (`task-auto-archive.ts`, under the Board group's `task-*.ts` glob, as is `task-assignee-reach.ts`: the warning a hand-over answers with when the new owner will not hear of it).
- [agent-channels.md](agent-channels.md) — which channel carries what, and when an agent is woken.
- [stall-check/](stall-check/README.md) — the stall check's design and what "working" means; [stall-detection.md](stall-detection.md) is the mechanics.
- [unfiled-ask.md](unfiled-ask.md) — whether a closing message asked the owner something with nothing filed, and the measured error rates.
- [goal-projection.md](goal-projection.md) — the goal bar, the remainder, and when a goal lands.
- [scheduled-tasks.md](scheduled-tasks.md) — a task's start rule and the loop that files each occurrence.
- [cross-board.md](cross-board.md) — flows across boards, servers and organizations.

**Voice and meetings**

- [voice-and-chat.md](voice-and-chat.md) — the widget's mic, the spoken reply, the lead chat, the planning voice, editing a page's words; `voice-nearby.ts` (what the speaker could see, added to each `voice.request`) and `voice-latency.ts` (request-to-answer time per board and agent).
- [app-voice.md](app-voice.md) — how a sandboxed mock or app proves it is one doc on one board, so it can speak, listen and write.
- [app-state.md](app-state.md) — an attached app's shared state over its own socket, each viewer's view in presence, and following one.
- [voice-conversation-api.md](voice-conversation-api.md) — the OpenAI-format protocol any app uses to talk to one agent.
- [meeting-assistant.md](meeting-assistant.md) — live transcription and notes on a pause-or-cadence clock.
- [meeting-modules.md](meeting-modules.md) — where each meeting and notes module sits in the layers.

**Repo tooling and reference**

- [scrub-name-finder.md](scrub-name-finder.md) — the free pass that picks which pushed lines Haiku reads.
- [glossary.md](glossary.md) — the nouns, once each.
- [exceptions.md](exceptions.md) — every file over 500 lines, split or excepted; [split-plan.md](split-plan.md) is its queue and [exceptions-history.md](exceptions-history.md) holds the long reasons.
- [principles.md](principles.md) — the guiding principles and the workflows Workspaces covers.

## Adding a file

1. Name its layer first. If you cannot, it is doing two jobs.
2. Check the import direction. A service importing a route, or a model
   importing the DOM, is the error the layers exist to catch.
3. Keep it under 500 lines, or add a row to `exceptions.md` saying why —
   `bun run loc:audit` fails a file that crosses the line with no row.
4. If it is a **top-level** module — a file or directory sitting directly in
   `packages/<pkg>/src/` — change this page in the same PR: the diagram, or
   one line under its subsystem in "Subsystem docs". Put the detail in the
   subsystem doc. `bun run check:architecture` fails a PR that adds or
   removes a top-level module without changing this page.
5. In `server`, if it names a URL path it goes under `routes/`; if it runs for
   every request whatever the path, or never sees a `Request`, it stays at the
   top level. The rule and its two consequences are
   [.claude/rules/code-health.md](../../.claude/rules/code-health.md), "A route
   lives in `routes/`", and `bun run check:imports` fails the import edges it
   forbids.
