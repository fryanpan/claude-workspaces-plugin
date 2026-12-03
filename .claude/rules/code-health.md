# Code health

The bars this repo holds without being asked, and the command that enforces
each. Nothing here is advice: every line is either a gate that fails, or a
named gap.

## File size: 500 lines

Every `.ts` / `.tsx` / `.mjs` / `.css` file over 500 lines is split, or has a row in
[docs/architecture/exceptions.md](../../docs/architecture/exceptions.md)
naming a verdict and a reason. A `Split` row is queued work and still passes —
the gate exists so a **new** god file cannot appear with nobody having written
down why. A row whose line count is more than 20% off the file also fails; the
fix is the number in the row. So does a row over 100 words: keep the verdict and
the reason, and move the rest to `exceptions-history.md`.

*Enforced by:* `bun run loc:audit` (CI).

## Tests assert behaviour

Behaviour not source shape, poll-until not fixed sleeps, no wall-clock
assertions, a unit test with every new server module, headless browsers only.
The bars and the check behind each are
[.claude/rules/testing-standards.md](testing-standards.md) — read them there;
they are not restated here.

*Enforced by:* `bun run test:audit` (ratcheted, CI) — one member of
`bun run verify`, which runs it alongside every other gate CI runs.

## A route lives in `routes/`

**A module belongs under `packages/server/src/routes/` when it decides which
URL paths it answers.** It reads a pathname, claims some set of paths, and
returns a `Response` for a path it claims — or `null` / `undefined` to decline
so the caller's chain continues. If it names a URL path, that is where it
goes, whatever it does with the path afterwards: `routes/upgrade-stream.ts`
takes the connection over rather than answering it, and is still a route,
because a new websocket path is chosen there and nowhere else.

**A module stays directly under `packages/server/src/` when it runs for a
request whatever path it named** — admission, attribution, compression, the
socket lifecycle — **or when it never sees a `Request` at all**: HTML
renderers, model builders, stores, adapters. None of those can be sorted into
a route family, because they are not about one.

Two consequences, and they are the ones that were being got wrong:

- **`server.ts` matches no route itself.** It composes and delegates. A family
  matched inline there is a family living in the second home this rule exists
  to close; extract it, called from the position its block held so nothing
  overtakes anything, and say in the PR body where order was load-bearing.
- **Imports point one way: `server.ts` → `routes/` → everything else.** No
  module under `routes/` imports `server.ts` (`ServerOptions` is in
  `server-options.ts` for exactly this reason), and no module outside
  `routes/` imports out of it — `server.ts` is the single exception, because
  it is the router. A shared name that both a route and a service need lives
  with the service, and the route's context module re-exports it:
  `review-gate-types.ts` holds the two gate verdicts for that reason.
  Another package reads `routes/` through one file, `routes/contracts.ts`,
  which re-exports the typed route contracts as types; a new contract is a
  line there, never an export edit to `server.ts`.

Inside `routes/`, one family per file, and the shared vocabulary of a family —
its context interface, its per-request shape, the parsers more than one of its
modules calls — lives in a `*-routes-context.ts` beside them, never in the
entry point that calls them. `task-routes-context.ts` and
`docs-routes-context.ts` are the two to copy.

*Enforced by:* `bun run check:imports` (CI) for the import direction; the rest
is read by the reviewer.

## An agent is only woken by news it can act on

A diff that adds or fans out a board or doc event answers three questions.

- **Does it tell an agent about its own action?** Give the event an actor
  field `packages/mcp/src/self-authored.ts` reads, so the MCP child can drop
  the frame. An event whose actor cannot be identified is delivered, because
  an agent cannot detect silence.
- **Does it exist only for analytics?** Put its name in
  `ANALYTICS_ONLY_EVENTS` (`packages/server/src/review-items/analytics.ts`) so
  it stays off the SSE fan-out. The test is who acts on the event, not which
  file wrote it.
- **Does it carry any words?** An event that renders empty tells its reader
  only that somebody clicked, so name it in
  `packages/mcp/src/bookkeeping-events.ts`. Ask what the event retires first: a
  resolve retires each review item on its thread, so a resolve that closed an
  unanswered ask still wakes.
- **Is it the transport reporting on itself?** A delivery receipt, a presence
  notice or a replay gap tells the agent the plumbing worked, not what to do
  — name it in `packages/mcp/src/bookkeeping-events.ts` too. A gap may only
  be dropped where the missed frames come back by themselves: an addressed
  comment row is durable until the child acks it, and everything else a gap
  covers is state the next read returns.

A miss costs one turn per event per attached session. A drop decidable from the
event name belongs in the server; one that needs the frame's own state belongs
in the child. The exception is a frame a PAGE must still receive — the server's
`skipAgentStreams` is exact only on board channels, so a doc-channel frame can
only be dropped in the child.

*Enforced by:* `packages/server/test/analytics-events-off-stream.test.ts`,
`packages/server/test/self-echo-suppression.test.ts`,
`packages/server/test/quiet-resolve.test.ts` and
`packages/server/test/quiet-bookkeeping.test.ts`; the reviewer's eye for a new
event.

## The architecture map is current

A PR that adds, removes or moves a **top-level module** — a file or a
directory sitting directly in `packages/<pkg>/src/` — updates
[docs/architecture/overview.md](../../docs/architecture/overview.md) in the
same PR. A file added *inside* a directory the diagram already draws is not
one: the overview draws `routes/`, not its handlers.

The gate checks that the doc changed, not that it names the module — the
overview groups modules into subsystems and uses globs, so a name-matching
check would demand a shape the doc deliberately does not have. If the module
genuinely does not change the picture, say so in a line of the subsystem it
joined, so the next reader knows it was considered rather than missed.

*Enforced by:* `bun run check:architecture` (CI).

## Strict types

`tsconfig.base.json` is `strict`, plus `noUnusedLocals`, `noUnusedParameters`,
`noImplicitReturns`, `noFallthroughCasesInSwitch` and `noImplicitOverride`
(a method that overrides says `override`). `any` is a lint
**error**, not a warning, and so is an unused import — the repo sits at zero
of both, so a new one is yours. A cast you genuinely cannot avoid takes
`// biome-ignore lint/suspicious/noExplicitAny: <reason>`; the reason is the
point of the escape hatch.

**Not enforced:** `noUncheckedIndexedAccess` (556 errors today) and
`exactOptionalPropertyTypes` (306) are off. Indexing an array or a record
still hands you a value the compiler swears is defined. Check it yourself.

*Enforced by:* `bun run typecheck`, `bun run lint`.

## Security review

A diff that adds or changes a route, a socket operation, an agent tool, a
token or signing scheme, a share surface, a webhook, or an auth default
answers the eight-heading checklist in
[.claude/rules/security-review.md](security-review.md) **in the PR body**,
before the PR opens. An unanswered heading blocks the merge.

*Enforced by:* the merging lead reading the PR body; `ship-it` derives the
trigger from the changed-file list.
