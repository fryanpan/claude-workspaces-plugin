# Server-side stall detection

> This page is the mechanics as they run today and the record of why each
> layer exists. The design the rebuild of 2026-09-08 holds them to — what
> "working" means, who is told what, and each module's criteria — is
> [stall-check/](stall-check/README.md). Read that first.

**Goal:** every open ticket on every board is moving or names its blocker
where the owner can see and answer it — without the owner poking, and
without agents polling. The server watches; leads get woken only when there
is something to do.

Shipped 2026-08-27/28 across PRs #404 (detection loop), #405 (parked state
removed), #406 (20-minute threshold), #407 (board-level wake dedupe),
#409 (repeat-window knob), #411 (growth-only firing). This doc is the
summary; the design reasoning lives in the file headers of
`packages/server/src/stall-gate.ts` and `stall-nudge.ts`.

## Shape

```mermaid
flowchart TB
  W["stall-wiring.ts<br/>both nudgers · composition<br/>(snapshots: stall-verdict, stall-snapshot, ready-work-snapshot)"]
  W --> KM["keep-moving.ts<br/>shared task classifier"]
  W --> RN["ready-nudge.ts + ready-gate.ts<br/>the ready-work half"]
  KM --> G["stall-gate.ts<br/>stalled · unfiled · undetermined"]
  W --> G
  G --> RJ["review-judge.ts<br/>Haiku judge (prompt in core)"]
  G --> N["stall-nudge.ts<br/>stamps · told tasks · wakes"]
  LP["lead-presence.ts<br/>is the seat still listening"] --> N
  N --> ST[("stall-nudge-stamps.json")]
  N -->|wake frame| NL["mcp/nudge-line.ts → lead agent"]
  N -->|"told, and still a finding an hour later"| ESC["stall-escalation.ts<br/>+ stall-escalations.json"]
  ESC --> Q["One review item on the reader's Home queue"]
```

Every module is named again, with what it owns, under
[Where things live](#where-things-live) at the foot of this page.

## What counts as a finding

The loop runs every 10 minutes and sorts every open task into three lists, one
frame per board:

| List | Meaning | Gate |
|---|---|---|
| `stalled` | todo/in-progress, not dependency-blocked, no pending human review item, quiet ≥ threshold | 30 min quiet (`CW_STALL_NUDGE_MINUTES`) |
| `unfiled` | waiting on the owner but with NO review item on their queue — an ask that exists nowhere they read; a protocol violation | same 30-min quiet (#411) — a fresh ask gets a grace window for the lead to file it |
| `undetermined` | tasks whose review data could not be read — the one thing that could have explained the silence | none; unreadable is always reported |
| `checkIn` | in-progress, with a WATCHING dispatch, and nobody has reported on it for the check-in window — somebody is on it and has stopped narrating | 30 min quiet (`CW_CHECK_IN_MINUTES`) |

**The check-in is a reminder, not a stall, and the two never name one task at
once.** A stalled task says nobody is on it; a check-in says somebody is and
has said nothing for half an hour, and the lead's act is a message to that
somebody rather than re-homing the work. It is scoped to a watching dispatch
for the same reason `builder-silent` is — a dead watcher cannot tell activity
from absence — and it sits between the ordinary quiet window and the doubled
builder one, so the same task is named under exactly one of the three. It is
also the ONE repeat in this loop keyed on a clock rather than on the stamp:
one reminder per task per window, because a task that has now missed two
check-ins is a worse fact than one that has missed one, and the protocol asks
about the task rather than about the board. Home draws the same half hour on
the quiet pill beside every task's title (`activity-model.ts`,
`QUIET_WARN_MS`), so the reader and the lead are told on one clock. The
escalation is untouched: it fires on liveness alone, and a board owing a
check-in escalates nothing it would not have escalated anyway.

A builder a lead registered from another machine has no worktree here to
watch. Its dispatch counts as open work on the same clocks, started at its
registration and moved on by the task's notes, reports and comments, so the
check-in and then `builder-silent` name it when it says nothing. It ends when
the lead closes it or the task is done or archived (`hasOpenBuilder` in
`dispatch-registry.ts`).

The silence it reads is the MERGED one. Check-in candidates go through the
loop's second pass beside the stalled and unfiled tasks, so a builder churning
a checkout the board cannot see, an agent rewriting a linked doc, and somebody
talking on the task's own discussion each count as a report. Without that a
builder who worked steadily for the whole half hour would still owe a
check-in, which is the false wake the worktree witness already exists to stop
(`stall-verdict.ts`, and the pair in `check-in-second-pass.test.ts`).

Deliberate exclusions: **triage** tasks (unvetted work shouldn't nag),
tasks with a **pending review item** (that's legitimately waiting on the
owner — their Home queue is the surface), and the **backlog** on boards
with goal bands. Boards without goal bands carry whole columns as
stall-eligible; structure the board to scope the watcher.

**A task already named is not named again until it changes.** The stamp is the
board's CURRENT finding set, so a task that left it was forgotten and its next
quiet window read as a brand-new stall — one wake per window on any board
whose owner keeps reporting (measured 2026-09-04: five wakes in sixty-five
minutes over two tasks that were being worked the whole time). `stall-nudge.ts`
now remembers which tasks a board's lead has been told about, across the task's
own absence and across a restart, and forgets a task that has not been a
finding for a whole repeat window. A remembered task is news again only when it
comes back under a different BUCKET — a dispatched task whose builder then died
returns as `builder-silent`, which is a different ask. Every repeat wake
carries `changed`: the tasks, holds, unreadable tasks and escalation that are
new since the last one, rendered ahead of the full lists.

**An open question counts wherever it was asked.** A task's own `task:<id>`
doc is read for both things a discussion can say — somebody is talking,
somebody is waiting on an answer — and so is every doc the task LINKS. Reading
a linked doc for its prose alone missed the common case: thread writes carry
no transaction origin, `lastContentChangeFor` refuses an unnamed one, so a
question asked on a mock or a design doc left its task reading as quiet with
nobody waiting while the reader had it on their queue.

On a LINKED doc the ask is SCOPED, because a doc is a shared surface: without
a scope one unanswered question on a design doc would park every task linking
it, for as long as the question stayed open. Two ways an ask can count for a
task. **Nothing else links the doc** — then the question cannot be about any
other task, whoever typed it, so a builder's ask on a lead-owned task parks it.
**Otherwise the asker must be the task's owner**, resolved through
`taskStore.ownerIdOf`, which is the only signal separating the tasks of a
shared design doc from each other. Owner-matching alone was the first rule and
missed the first case, leaving a task waking while a person owed it an answer;
matching the task's ASSIGNEE instead is rejected on purpose, because it
over-exonerates the moment one agent holds two tasks. The task's own `task:<id>`
doc needs no scope at all, because a task-body thread belongs to exactly one
task. Two consequences to know: on a doc several tasks link, an ask by a person
or by an agent the roster cannot place parks nobody, and a linked doc's plain
COMMENTS
and edits still count for every task that links it — that exoneration expires
with the quiet window rather than lasting as long as a question does. Reading
those threads, and every other thread the pass reads, goes through
`docStore.peekThreads`, which answers a doc that is not in memory from its
`.ydoc` decoded into a throwaway copy and leaves it out of memory. Before
that the pass loaded every doc it read, done tasks included, and since it runs
every ten minutes against a thirty-minute residency window, no doc with a
thread was ever released. A done task's body is not read at all: the
classifier judges only `todo` and `in-progress` rows. The timed pass decodes
the cold docs ahead of the synchronous scan, a slice at a time
(`readThreadsAhead`), so the scan itself does no disk reads for them. Each
walk holds its own read-ahead until it drops it, so the Home review queue,
which reads every board's threads the same way, cannot end the pass's.

**Task notes count as movement.** A task's quiet time is measured from the
newest of: its status change, its last workspace event, its last thread
activity, and its newest note in `task.notes` — the end-of-turn message the
Stop hook posts, an explicit `post_status`, or a denial. Notes are read from
the task itself: `task.noted` is deliberately kept out of the workspace event
stream and the board trail, so a talking agent resets its own task's stall
clock without lighting up every board it is attached to. The board-level
ready-idle clock (`ready-nudge.ts`) ignores notes on purpose — that wake
exists to catch a session that keeps talking without moving anything.

**A note that says the agent is waiting on a person is still just a note.**
Waiting is DECLARED, never inferred (rebuild step 2, 2026-09-08). A task is
`blocked-on-owner` only while a filed ask on the person's queue excuses it,
and the snapshot carries the ADDRESS of every such ask on the task
(`waitingOn`: a ticket item by id, or a comment-borne item by doc, thread and
comment), read from the three places an ask can be filed — the ticket's own
items, a payload on a comment in the ticket's body doc, and a payload on a
comment in a doc the task links. Whether an item still excuses the task is the
Home queue's own predicate (`isReviewItemOnQueue` for ticket items,
`pendingDeclaration` minus a gated payload for comment-borne ones), so an
answered, withdrawn, held or reader-asked-back item excuses nothing. A task
whose status says the owner is waiting with nothing filed is
`blocked-on-owner-unfiled` — a RECORD on the verdict's `awaitingPerson` line
since 2026-09-22 and a finding for nobody, because neither an agent nor the
person who already holds the row has an act to perform on it. Between 2026-09-04 and 2026-09-08 a prose reader (`note-ask.ts`, a
prefilter plus a Haiku confirmation) tried to recover the unfiled ask from
the note itself; it was removed because a wait that has to be guessed from
prose is a wait nobody filed, and the fix for that is to file it.

**An unfiled wait may not EXCUSE the clock — which is not the same as
inferring one.** This is the distinction the 2026-09-08 decision turns on, and
the two directions are not symmetric.

- *Inferring a wait to excuse a task* reads prose and PARKS the row: the clock
  stops, nobody is woken, and if the reading was wrong the task dies quietly.
  That is what was removed, and it stays removed. No bucket is ever set from
  prose.
- *Refusing an unfiled wait its movement credit* reads the same prose and
  takes nothing but the note's own claim to be progress. The task keeps
  running on the ordinary clock it was already on, and the worst a wrong
  reading can do is tell the lead about a task that was fine. A wrong guess
  costs one line in a frame the lead was already getting, not a lost task.

So a note whose words ask a person, with nothing filed on that person's queue,
does not reset the stall clock: the clock reads from the newest note that is
NOT asking, which usually means the task reads as quiet since it was claimed.
The same fix covers the second path a note has into the clock — `appendNote`
sets `task.updatedAt` to the poster's own time, and `stall-verdict.ts` feeds
every row's `updatedAt` into the event clock, so an asking note is excluded
there too, the way an escalation's own write already was.

Past the quiet window the task becomes a finding on the gate's `unfiled` list
under its own bucket, `waiting-unfiled`, distinct from a plain stall because
the remedy is different: somebody has to file the ask, not restart the work.
The reader is `waiting-unfiled.ts`, and the judgement of "this asks" is
`detectAsk` in `unfiled-ask.ts` — the same one the filing nudge uses, never a
second reader.

The same note WITH an open item filed on the task changes nothing: the note
keeps its credit, the task is `blocked-on-owner`, and it is on no finding
list. Filing is the whole difference.

**The finding ages.** An unfiled wait the lead was told about and nobody filed
goes up the ladder the README already has, a window later
(`waiting-unfiled-escalation.ts`): Team Lead first, as ONE fleet-wide frame
naming every such task; the owner's own queue only when Team Lead cannot be
reached, and then as ONE review item listing every due task across every
board, never one item per task. The item is revised in place as the list
changes and withdraws itself once the last wait is filed.

**And the fleet rung is bounded — three wakes per row, not one per window
forever.** A row whose closing prose reads as an ask with nothing anyone could
file against it never clears: `detectAsk` fires on a deferral phrase beside a
person's name, the gate lists the row, and no lead can file a question that
was never asked. Unbounded, that row cost Team Lead a whole turn every window
for the life of the board — measured on 2026-09-17, when one tick carried two
such rows and the receiver spent its turn establishing that it could do
nothing with either. So `FLEET_TELL_CAP` counts the wakes each row has been
carried in, beside its `firstSeen` in the same sidecar, and a row past the cap
is dropped from the FRAME.

**The frame says which rung it is.** It carries `unfiledCarry` — how long the
rows have stood unfiled, and every board it names with the seat that board
holds now — and the plugin renders that as the wake's first line, ahead of the
findings. Without it the carry is a `workspace.stalled` tagged with a board
Team Lead is not on, which is also what the dead-board redirect looks like,
and that one's line says the board's seat is unreachable. Six carries fired
between 20 and 22 September 2026 and the receiver had to work out which it
had. The line claims the rows' AGE and never a delivery: the seat it names is
read fresh each tick, so it can have changed hands, or stood empty, for the
whole window a row aged.

**It stops waking people; it does not stop existing.** A row past the cap
moves onto the owner's standing item — the same one item the
unreachable-Team-Lead branch files, revised in place and withdrawn when the
last wait clears. That item is a record rather than a wake, so it costs nobody
a turn however long it stands, and its words already offer the two answers
that end it: file the ask, or say there was none. A cap that only subtracted
would be a way of losing a genuine ask quietly, which is worse than the
repetition it removes and would look exactly like success.

Meanwhile the row never leaves the gate's `unfiled` list, so the board's own
lead is still told about it every window and the keep-moving verdict still
counts it — that list, not any bookkeeping inside the escalation, is the row's
real survival. The count is forgotten the moment the row stops being a
finding, so a task that moves and later asks again is carried again, and a
frame that reached nobody spends no wake (`tellTeamLead` returns the delivery
count, and only a delivery is counted). Three rather than one because a wake
can be lost — the addressee's session can die or compact between the send and
the reading — and three at the default window is an hour and a half of
chances.

Known gap, deliberately open: nothing ages review items sitting unanswered
on the owner's queue. That is a different signal (ask-aging, not
task-stalling) and gets its own design if it proves needed. The one kind of
review item the loop DOES age is the held one, below — an ask the reader
cannot see is not waiting on the reader.

**An ask only excuses a task while the reader can still act on it.** The count
the loop reads (`reviewState.open`) has to agree, item for item, with the Home
queue's own filter — so it drops the same four: answered, held or still being
judged, WITHDRAWN by its asker, and WAITING because the reader asked back and
it is now the owner's turn. When the two disagree the task parks forever: the
ask is off the queue, so nobody can answer it, so nothing ever clears it and
the watchdog stays off that task. Withdrawn and waiting were exactly that bug.
Both surfaces call the same predicates rather than re-deriving the rule, for
the reason the bug demonstrates — a second spelling of "on the queue" is free
to disagree with the first.

**A held review item is a finding of its own.** Every filing path that can
put a task on the reader's queue passes a quality gate: a Haiku judge reads the board's
`reviewItemCriteria` (a natural-language prompt; `set_review_item_criteria`,
or `PUT /workspaces/:id/settings`) and the item, and answers
`{ok, reason}`. Not ok → the item is HELD: it stays on the ticket with the
reason, leaves the Home queue and the answerable count, and the filer is
told. **In the tool result OR on the channel, never both** (2026-09-17):
every filing door — the two review-item routes, the batch and list creates,
a comment-borne declaration, a done-when owner report — returns `held`, the
reason and the paste-ready `revise_review_item(…)` call in its own reply, so
no `workspace.review_item_held` frame is pushed at the caller as well. A
wake is the reader's whole turn, and a turn spent re-reading the reply it
just got was part of the 11% of fleet model spend repeat reminders were
measured at. The frame still goes to a filer who has no reply to read: the
boot sweep, and an item whose recorded filer is some OTHER session than the
one whose call re-gated it (`heldInReply`, `review-gate-types.ts`). The
overdue nudge below is a different telling — nobody asked for it — and is
untouched.
**A fleet rule can REFUSE an ask, which is not a hold.** The judge is also
taught four rules the agent already works under (`review-refusal.ts`): spend
of $50 or less, a push / merge / PR the ship method already consents to, a
reversible implementation choice, and a fact the agent can read itself. When
one answers the ask, the judge names it in `refuse`, and the item is stored
`held` with `judge.refused` set and the rule's fixed sentence as its reason —
never the judge's words, so a refusal cannot tell an agent to get past a
denial. A refusal is not counted in `heldFor`, so the two-hold cap never
admits it; `releaseUnrevisedHold` and both held-item listers skip it, so the
one-hour release never sends it and the lead is never nudged about it. The
appeal is a revision: the judge is told which rule refused the earlier
version and to pass it when the item now says why that rule does not apply.
An item whose words report a permission refusal is never refused (it passes
with `REFUSAL_DENIAL_PASS_REASON`). Each refusal writes an analytics-only
`review_item.refused` row — workspace, item, filer id, `kind` — to the
board's `events.jsonl`, which is where the per-board, per-kind count is read.
A judge that has no key, times out, errors, or answers unparseably PASSES
the item — the gate is a nudge toward better asks, never a door that
closes when the API does (`decisions.md`, 2026-08-29). Held state is
stored on the item (`judge: {at, verdict, reason}`) and the filer's agent id
beside it, store-only; the item is `pending` — off the queue, nothing on
the ticket — from the moment it is filed until the verdict lands, and a
`pending` still on disk at boot becomes `unavailable`. A hold has two
windows, one per person who can act on it. `stallSnapshot` lists the holds
older than `CW_HELD_ITEM_MINUTES` (default 5) as `held`, and the nudger
wakes the FILER once per item per process (`filersTold`) — the filer can end
the hold in one call. A hold still standing at the quiet window
(`CW_STALL_NUDGE_MINUTES`, 30) is the LEAD's finding: the nudger's
`leadHeldMs` is that window, and only the holds past it reach the lead's
frame as `heldItems`, arm the stamp, or count as told — a board with
nothing else wrong still wakes on one. The verdict's `held` line counts
under the same window, so the frame and the measurement name the same
items. Held tasks enter the stall stamp under their ticket's id, so a later
stall or unfiled finding on the same ticket while it stays held re-wakes
nothing: one complaint per item, not per pass. Revising re-judges; a pass clears
the hold, keeps the original filing time, and forgets the filer stamp, so
a fresh hold on the same item is nudged afresh.

**Every filing path, not one of them.** The gate shipped applying only inside
`taskReviewItems`' branch, while `.claude/rules/workspaces-default.md` tells
the fleet to file asks with `create_thread(review=…)` / `post_reply(review=…)`
— so the documented path reached the queue with the judge called zero times
(measured 2026-08-29, both calls in one run). A gate the standard path
bypasses is worse than no gate, because it produces confidence it has not
earned. One implementation now serves all THREE surfaces (`runReviewGate` in
`server.ts`, with one adapter each for a ticket item, a comment-borne payload
and a ticket's own decision), so the order of operations, the failure policy
and the shape of a hold cannot drift apart:

| Filing path | Where the task lands | Judged? | How a hold is lifted |
|---|---|---|---|
| `add_review_item` → `POST /workspaces/:workspaceId/tasks/:id/review-items` | `task-review` | yes | `revise_review_item(taskId, reviewItemId)` |
| `create_tasks` / `POST …/tasks` with `review` | `task-review` | yes (batched, bounded concurrency) | same |
| `revise_review_item` ticket form | `task-review` | yes, on every revision | same |
| `create_thread(review)` → `POST /workspaces/:workspaceId/docs/:id/threads` | `task-thread` / `doc-thread` | yes | `revise_review_item(docId, threadId, commentId)` |
| `POST /workspaces/:workspaceId/docs/:id/threads/by_find` with `review` | `doc-thread` | yes | same |
| `post_reply(review)` → `…/threads/:id/comments` | `task-thread` / `doc-thread` | yes | same |
| `revise_review_item` doc form → `…/threads/:id/revise` | as above | yes, on every revision | same |
| `…/threads/:id/withdraw/undo` (reinstate) | as above | **exempt** — no new words | the hold placed on those words still stands, so a reinstated held item stays off the queue and is not announced |
| `…/review-items/:id/release` (the reader overruling) | `task-review` | **exempt by design** — see below | n/a |
| `create_tasks` / `POST …/tasks` with `needs: 'decision'` — the ticket that IS the ask (`r-legacy`) | `task-review` | yes | `revise_review_item(taskId)`, no item id |
| `rewrite_task` / `POST …/tasks/:id/body` / `…/title` on a decision task | `task-review` | yes, on every words edit | same |
| The allow-rule filer (`allow-rules.ts`, `store.addReviewItem` direct) | `task-review` | **exempt** — the words are the PRODUCT's, built by `buildAllowRuleReview` from a fixed template, and no agent authored them. Holding one would be the dead end this design forbids: the "filer" is the server, which cannot revise, and a held finding is a finding silently dropped | n/a |
| Meeting research capture (`meeting-task-capture.ts`, same door) | `task-review` | **exempt**, same reason — template text the assistant fills in, with no author to send it back to | n/a |
| An `unreplied` task (prose the server INFERRED asks a person) | thread bands | **exempt** — nobody declared it, so there are no authored words to judge; a held declaration's own comment is excluded from this band so a hold cannot leak back through it | n/a |

**The ticket that is itself the decision.** A `needs: 'decision'` task reaches
the queue through the item `legacyReviewItem` DERIVES at read time, whose id is
the fixed `r-legacy` — so it was the last path that put a task in front of the
reader with the judge never called (measured 2026-08-31: one `create_tasks`
decision task, zero judge calls, one queue item). It is gated now by the same
`runReviewGate`, through a third adapter, with two differences that both fall
out of the task having nothing of its own:

- **The verdict lives on the TASK** (`Task.decisionJudge`), because the item is
  rebuilt on every read and a stamp on it would vanish. `listReviewItems` hangs
  it back on the derived item, so `isReviewItemGated` — the one predicate the
  queue consults — is unchanged.
- **The version is `wordsRevisionOf`**, not a count of revisions, because the
  words being judged are the task's own title, body and options. Every door that
  writes those already moves that counter, which is what makes a verdict that
  outlived them refusable.

The same fact is why the hold is not a dead end and why lifting it needed no
new verb: revising the decision means rewriting the ticket's words, so
`revise_review_item(taskId=…)` — `reviewItemId` omitted, the shape
`answer_decision` has always taken for this task — delegates into
`reviseTaskDecision`, which writes through the ordinary title/body doors. The
`r-legacy` REST address delegates the same way, exactly as `answerTaskReview`
delegates it into `answerDecision`. And because those words have other writers,
`rewrite_task` and the board's inline title edit re-judge too: a filer who
fixed a held decision the obvious way would otherwise leave the stale hold
standing with nothing left that could clear it.

The item's verdict lives on `TaskReviewItem.judge` for a ticket item and on
`ReviewPayload.judge` for a comment-borne one — the payload IS the item there,
the same reason `revisions` lives on it. `reviewFromBody` strips `judge` from
anything a caller sends: it is written by the gate and restored from the CRDT,
and accepting it at the door would be a one-key bypass. Both surfaces' holds
are enumerated for the stall loop (`taskStore.heldReviewItems` +
`heldThreadReviewItems`), and the task, the filer's wake and the filing route's
result all carry the same paste-ready `revise_review_item(…)` call — three
copies of an address is how one of them ends up naming a verb that refuses.

**The reader can overrule the judge.** The held note on the ticket names
who filed the item and how long the hold has stood, and carries "Ask me
anyway" — `POST /workspaces/:workspaceId/tasks/:taskId/review-items/:itemId/release`, which
records an `ok` verdict naming the person and puts the item on the queue
the way any passed item reaches it. The gate is not disarmed by it: the
next revision goes past the judge like any other. Added after a UX review
found the note had no interactive element at all, so a reader looking at a
question they could answer in ten seconds could only wait for an agent.

It takes a ticket's own decision too (`r-legacy`), where the verdict lands on
the task instead of on an item. That task is worth releasing precisely because
the reader CAN see it: a held decision is still a ticket on the board, and the
held note renders on it.

Known limit: the release door does not reach a COMMENT-borne item. One can be
lifted by its filer revising it (and by the gate being turned off, which
releases it on the next revision), but there is no "ask me anyway" for the
reader — a held comment is not on the queue, so the reader has no surface to
press it from. Giving one means rendering held declarations in the doc, which
is a UI decision rather than a gate one.

A release can be issued while the judge is still out, and it wins. The
verdict a judge comes back with is refused unless the `pending` stamp it
placed before asking is still on the task: a release does not change the
item's words, so the version check alone would have let a late `held`
overwrite it and take the item off the queue seconds after the reader was
told it was on.

## Wake economics — the number that shaped everything

**A wake is not a notification; it is a lead session's whole turn** —
measured ~800k tokens, because a woken lead takes several turns to read,
act, and stand back down. Every design decision below exists to price
wakes correctly:

- **One frame per board**, never per task. The frame carries the full lists;
  the plugin renders the top tasks plus "and N more". (Pre-0.1.116 bundles
  render a single task id — an updated plugin, then a session restart,
  fixes the rendering.)
- **A stamp per board dedupes wakes.** The stamp is the board's repeat
  bucket plus the sorted finding-task ids. Stamps persist to disk, so a
  server restart does not re-bill every board. (Any stamp FORMAT change
  re-bills each board exactly one wake on the first tick after deploy —
  expected, one-off, not a rate.)
- **Wakes fire on growth only** (#411): a new finding task, a bucket
  escalation, or a newly unreadable task. Never on shrink — before this, a
  lead FILING the ask changed the set and re-armed the wake, a
  self-sustaining loop measured at 6 wakes on one board in an evening,
  3 inside 5 minutes. A lead's response can only shrink the set, so the
  loop is now structurally impossible. Per-task bucket transitions also
  left the stamp: a lead's own dispatch moves a task's classification, and
  that must not read as growth.
- **The repeat window escalates a board that stays bad**: the oldest quiet
  task's silence, quantized by `CW_STALL_REPEAT_HOURS` (default 0.5, half an hour), so an
  unchanged board is re-said at most once per window. The default repeat
  floor across a 9-board fleet prices at roughly 43M tokens/day — the knob
  exists because that floor has to be tunable faster than a release.
  **Since 2026-09-17 the window no longer re-says an UNCHANGED SET.** A week
  of the fleet's transcripts put repeat or empty reminders at 11% of all model
  spend — 265M of 2,417M tokens — and `stalled` frames naming exactly the set
  the previous frame named were 5.4% of it on their own. So the repeat window
  still moves the stamp, and a frame naming nothing the reader was not last
  handed is dropped at the door (`wake-sent-sets.ts`). This RETIRES the
  standing instruction to "report again in half an hour if still stalled"
  (Bryan, 2026-09-11) for a set that has not changed; the window still carries
  a set that gained a task, a row that changed bucket, a new hold, a new
  question asked back, a person's new comment and a newly unreadable row,
  because each of those is its own token in the set being compared. The memory
  is per board AND per session — a stand-in woken in an unreachable lead's
  place is compared against what IT was handed — and it persists beside the
  stamps, so a deploy does not re-send what the previous process sent. It
  forgets a token that has been off the board for a whole repeat window, which
  is what makes a recurrence news.
  **A DUE CHECK-IN survives too, and its token had to carry the WINDOW to do
  it.** It is the one finding whose repeat is its own event: a holder who has
  still not said a word an hour later is a new fact, not the old one twice. A
  bare `checkin:<id>` is contributed on every tick for as long as the row sits
  there, so the first window's ask would swallow every later one — measured
  over 400 simulated minutes on a board whose only finding is one due
  check-in, the row alone gives 1 frame where the row-and-window gives 14. The
  token is therefore `checkin:<id>@<when the reader was last told>`, which
  makes a tick inside a window a subset (it names no check-in at all, since
  `dueCheckIns` has filtered the row out) and the next window a new telling.
  `stall-check/README.md` carries the same measurement.
- **A frame about work that moved inside the hour waits.** The quiet window
  makes a ROW a finding; this makes a FRAME worth a turn. While every task a
  frame would name has moved inside `movedWithinMs` — the wiring derives it as
  twice the quiet window, so one hour on the defaults — the frame is not sent,
  and it goes on the first tick a named task crosses. The frame is OWED, never
  dropped. Consequences worth knowing before tuning it: the first wake about
  an ordinary in-progress row now arrives at an hour rather than at thirty
  minutes, which is also the builder-silent window, so at frame level the two
  clocks have converged — the BUCKET on the frame is what still tells them
  apart. Anything that is not a silence reading is exempt and goes at once: a
  held item, a question asked back, an unanswered thread, a row past the UI
  gate, a row the pass could not read, and a DUE CHECK-IN — whose whole window
  lives inside this one, so deferring it would delete it rather than delay it.
  The check-in's exemption earns its place on one shape of board, and it is
  worth naming because it reads as dead code: a board whose stall rows are all
  moving and whose check-in is due. Driven both ways, the lead is woken once
  with the exemption and never without it. On a board carrying nothing but the
  check-in the exemption changes nothing, because there is no silence reading
  to be movement.
- **The repeat bucket is HELD, never lowered by a flicker**: a
  remembered task that drops off the findings for one pass used to take the
  armed bucket down with it, so its return read as another window crossed and
  woke the lead about a task nothing had changed on — two wakes three minutes
  apart on one 12h `ready-unpicked` task, measured 2026-09-04. What made
  a task flicker without moving: an escalation item used to mask its anchor
  task from the gate until it was withdrawn (gone since rebuild step 3), and a
  task on the parallelism cap's boundary still leaves the STALL reading
  whenever another task starts or stops being runnable (its unfiled ask, if it
  has one, stays named either way since 2026-09-17). The bucket is held UP with the
  task that earned it, and
  the hold expires with that task: `told` forgets a task that has been off the
  list for a whole repeat window, and the next task then escalates on its own
  clock. Holding until the board went wholly clean was tried first and is a
  ratchet — on a board that always has a finding, a number set hours ago
  swallows every later task's repeat window, which is the repeat switched off.
- **An unreachable lead escalates, and only then costs nothing**: the wake
  goes to any other session holding a stream on that board, carrying
  `escalatedFrom: <lead>` so the stand-in knows why it was told. The frame
  says UNREACHABLE, never "gone": holding no stream is also what a
  reconnecting session looks like, and deciding a session is dead takes
  evidence over a window — that call belongs to `leadSeatHealth`, which is
  what the board's presence strip and the attach result read. With nobody
  at all attached the wake stays owed and fires when someone reattaches.
  Before this, the monitor addressed one identity it could not verify: a seat
  held by a session that had stopped listening turned every wake on that
  board into silence, and that silence read exactly like a healthy board (a
  lead respawned under a new name on 2026-08-29, and for four and a half
  hours nothing reached a live session). Healthy board = silence; there is
  no "all clear" frame.
- Every successful wake logs
  `[stall] wake ws=<id> lead=<agent> stalled=<n> unfiled=<n> undetermined=<n>`
  — billed turns, not decided wakes. `lead=` always names the SEAT HOLDER;
  an escalated wake adds `to=<agent>` for who actually got it.

## Past the lead: the board files it itself

Everything above ends at the lead. That is the right first addressee and the
wrong last one: a lead session that has died cannot act on a wake, and every
later wake is addressed to the same silence. Nothing in the wake loop tells
that apart from a board being driven — and it must not try, because the one
signal it has (a task that stays quiet after the lead was told) is also what a
live lead's tasks look like while it waits on a person. Measured on this
board before the rebuild: 22 of 27 escalations went past a lead that was
alive and reachable, over tasks waiting on the owner.

So escalation runs on **liveness, and on nothing else** (`stall-escalation.ts`,
rebuild step 3). A board is DEAD when both are true:

- no session attached to it is deliverable — `hasLiveAttachment`: a stream
  open, or observed inside the store's delivery window — and
- nothing has written to it or heartbeated on it for the escalation window:
  the newest agent note or agent transition on any task (`agentActiveAt`) and
  the newest heartbeat or tool call the store recorded for any attachment
  (`sessionObservedAt`) are both older than `CW_STALL_ESCALATE_MINUTES`.

`boardDeadFor` is that test, exported; the snapshot carries the three reads
(`sessionLive`, `sessionObservedAt`, `agentActiveAt`) beside the findings. A
board none of them has ever touched is dead from its first finding. A board
with a live session is never dead, whatever its tasks say: a live lead that
has been told and is slow is the WAKE's problem, and going over its head
hands a person a task the lead is reachable about.

What a dead board says, and to whom — in order:

- **Team Lead first.** The fleet's spawner (`spawnerAgentId`, the same id the
  scheduled wake addresses) gets the dead board's own stall frame with
  `escalatedFrom` naming the seat nobody holds, on whichever board it is
  attached to — the dead board first, then every other board this server
  holds. Once per window while the board stays dead, so a Team Lead that
  cannot act immediately is reminded rather than flooded. Team Lead is the
  party that can restart the lead, and it costs a person nothing.
- **Team Lead on another server, through the home feed.** A board on a
  project machine never finds Team Lead among its own boards, so it always
  files the reader's item below. Its home feed carries the escalation while
  it stands, and the Mac's stall pass sends Team Lead one frame per dead
  stretch about it (`remote-escalations.ts`), with `remote` naming the
  origin and the MCP line saying to restart the lead on its own machine.
  The feed carries it only while this server's own Team Lead was not told,
  so a Team Lead attached on both servers hears once, and the board
  announces a Home change whenever what the feed reports appears or goes,
  so the Mac re-reads it even when nothing on the queue moved.
  Once Team Lead has heard, the Mac tells the board's server so
  (`escalation-ack`), and repeats it every five minutes while Team Lead stays
  reachable. The board then files no item for the reader for fifteen minutes
  from the last word (`REMOTE_HOLD_MS`), and withdraws one it had filed. A
  board a Mac follows waits `REMOTE_ACK_GRACE_MS` (five minutes) for the word
  before filing; a board no Mac follows files at once. No word, and the
  reader's item is filed as below.
- **The reader only when Team Lead is unreachable too.** Then the board files
  ONE review item on the reader's queue, naming every stuck task — unfiled
  tasks first, then stalled ones — each with a relative link
  (`/workspaces/<id>?task=<taskId>`), what kind of stuck it is in plain words
  and how long it has been quiet. Tasks joining or leaving revise that item;
  they never file a second one. A queue that grows an entry per stuck task is
  the wake's own failure mode wearing a different hat.
- **A task waiting on a person with its ask filed is never in it.** Such a task
  is `waiting`, not a finding (rebuild step 2), so it is not on the lists this
  module reads. The item is about tasks nobody has asked anybody about.

What is gone with the trigger, and why it could go:

- **The told clock and the undeliverable clock.** The nudger no longer stamps
  when a lead was told or when a board first had nobody to tell; those were
  the old trigger's memory and nothing else read them. The stamp file still
  parses older copies and ignores those maps.
- **The anchor mask.** A review item has to hang on a ticket, and an open item
  used to make that task `blocked-on-owner` — invisible to the gate for as
  long as the item stood, so the module needed a private re-read of the
  anchor's ticket to know whether it was still stuck. The wiring now skips the
  board's own items (by the actor name, the one mark an item keeps of who
  wrote it) when it reads a task's asks, and skips the task's `updatedAt` when
  the last thing to bump it was the board's own filing, revision or
  withdrawal. The anchor stays `stalled` or `unfiled` on every tick and the
  verdict keeps naming it. Measured before this: an item's own write read as
  the task moving, the task left the findings, the item was withdrawn as *"the
  tasks it named are no longer stuck"*, and a window later it was filed again.
- **The settle window and the re-file cooldown.** Both guarded against a
  trigger that flickered — a note resetting a quiet clock, an anchor leaving
  the findings because of the item itself. "Alive" does not flicker: the item
  is withdrawn on the first tick a session is deliverable, has written or
  has heartbeated on the board, and a board that dies again files again after
  a full window of being dead.

What stays:

- **Unjudged, by the same door the allow-rule proposals use.** It calls
  `addReviewItem` on the store directly, so it lands in `task-review` without
  passing the quality gate, which lives on the ROUTE. Deliberate: the judge
  exists to make an agent's ask readable, and an item generated from board
  state has no author to send it back to.
- **Written as the server.** `agent-workspaces-server` / "Claude Workspaces",
  the identity `park-migration.ts` and `artifact-check.ts` already use. No
  session decided this and no person did.
- **When the anchor stops holding, the item MOVES.** `taskReviewItems` skips a
  done ticket's items, so an item left on a done or archived anchor would be
  open forever and visible to nobody. It is withdrawn and re-filed on the
  worst task that still qualifies, in the same tick.
- **Answered means heard.** An item the reader answered or withdrew is not
  re-filed for tasks it already named during the same dead stretch; a task it
  did not name files afresh. A retired board withdraws unconditionally.
- **The verdict counts it.** `escalated` in the keep-moving verdict is the
  number of items the board filed to the reader in the last day; the target
  is zero, and a nonzero on a board whose lead is alive is a bug in this
  section.
- `[stall] escalated ws=<id> rows=<n> to=<agent> on=<board>` (Team Lead),
  `[stall] escalated ws=<id> rows=<n> item=<id>` (the reader) and
  `[stall] escalation cleared …` are the log lines — this is the one place
  the server writes to a person's queue on its own, so it says so.

## Field results (first night, 2026-08-28)

9 wakes across 4 boards. The stall class worked (a board woken for 2
genuinely stalled tasks; next frame showed them cleared). The unfiled class
caught 2 real protocol violations (asks done-but-unfiled; both filed, both
answered same night) — and also exposed the shrink-loop and the missing
grace window that #411 fixed.

## Knobs

| Env (server launch) | Default | Meaning |
|---|---|---|
| `CW_STALL_NUDGE_MINUTES` | 30 | quiet time before a task is a finding |
| `CW_STALL_REPEAT_HOURS` | 0.5 | how often an unchanged bad board is re-said |
| `CW_CHECK_IN_MINUTES` | 30 | how long a dispatched, in-progress task may go unreported before its lead is reminded — and how long that reminder silences the next one for that task |
| `CW_HELD_ITEM_MINUTES` | 5 | how long a held review item may stand before its filer is told; the lead hears at the quiet window (`CW_STALL_NUDGE_MINUTES`) |
| `CW_STALL_ESCALATE_MINUTES` | 60 | how long a board must be without any live session — no stream, no heartbeat, no agent write — before it files past its lead: to Team Lead first, the reader only if Team Lead is unreachable too |
| `CW_REVIEW_GATE` | on | `0` turns the judge off; every item passes unjudged (also the state with no summary API key) |

Both accept fractions; zero, negative, or unreadable values fall back to
the default rather than firing every tick (`positiveEnvDuration` in
`packages/core/src/env-names.ts`).

## Where things live

`packages/server/src/stall-wiring.ts` (the wiring: the two nudgers, the
lead-presence monitor and what rides the stall tick — `createServer` composes
it and arms the nudgers, it derives none of it) ·
`packages/server/src/ready-work-snapshot.ts`,
`packages/server/src/stall-verdict.ts` and
`packages/server/src/stall-snapshot.ts` (the per-board readings the wiring
hands its nudgers) · `packages/server/src/comment-queue-bridge.ts` (a live
doc's comments onto the board channel) ·
`packages/server/src/stall-gate.ts` (classification) ·
`packages/server/src/stall-nudge.ts` (stamps, told tasks, wakes, logging) ·
`packages/server/src/stall-escalation.ts` (a dead board's frame to Team Lead,
the review item filed when Team Lead is unreachable, and its sidecar
`stall-escalations.json`) ·
`packages/server/src/review-judge.ts` (the Haiku judge; prompt in
`packages/core/src/review-judge-prompt.ts`) ·
`packages/server/src/keep-moving.ts` (shared task classifier — the report
counts unfiled asks with NO age gate on purpose; only the wake path has
the grace) · `packages/mcp/src/nudge-line.ts` (frame rendering) ·
protocol: `docs/product/plans/g2-keep-moving-plan.md`.

## Where these modules sit in the architecture map

> Moved out of [overview.md](overview.md) on 2026-11-24, when the overview was cut to a map. "The diagram" and "the picture" below mean the package diagram there.

- gains two top-level modules and no new shape. `waiting-unfiled.ts` is pure: given a task's notes and the board's owner names it says which note the stall clock may read, so it sits in the domain tier beside `keep-moving.ts` and `stall-gate.ts` and calls `detectAsk` rather than reading prose itself. `waiting-unfiled-escalation.ts` is the aging half, a sibling of `stall-escalation.ts` in the same keep-moving box, sharing its `TeamLeadReach` and its filing actor; `stall-nudge.ts` calls it once per tick with the boards it has just read. Neither adds an edge the picture did not already draw. `waiting-unfiled-review.ts` was later split off the escalation — the words on its fleet-wide item, plus the `AgingWait` shape that is their input — and adds no edge either: it is pure, sits in the domain tier beside `waiting-unfiled.ts`, and has exactly one importer. `waiting-unfiled-sidecar.ts` was split off the same file for the other reason: it is the persistence half, and while it sat inside the escalation there was no test anywhere that read or wrote the file — which left "an old sidecar still escalates, and a restart does not re-gift a row its spent wakes" as a comment rather than a case. Both splits are the seam `exceptions.md` already names as the obvious cut on `stall-escalation.ts`, taken here because the escalation stood at 498 lines and the fleet-wake cap would have pushed it past the bar.

- gains one more top-level module, `owner-ask.ts`, and no new edge. It is the reading `keep-moving.ts` used to fold into its bucket branch: given whether an open item is filed, whether the board says a person owns the row, whether the row is in the backlog, and — since 2026-09-17 — the date of the row's own schedule rule, it says whether a person is owed an answer and whether the ask is where they read it. The fourth fact is there because splitting the two questions made every reading reachable for a rule row, a future-dated one included, and a row deferred to January owes nobody an answer today. Pure, so it joins the domain tier beside `keep-moving.ts`; `keep-moving.ts` is its only caller and re-exports `FiledItemAddress` and `ReviewItemRow` from it, so no other module's imports moved. It exists apart because whether a row is dispatchable and whether it carries an unanswered question are two questions, and deciding both in one branch is how a schedule rule swallowed a comment.

- gains one more top-level module, `blockage-lift.ts`, and no new edge. It is the reading behind the `unresumed` finding: given a task's answered asks and its done-when lines it says WHEN the blockage lifted, and given the classifier's own quiet reading it says whether anything has happened since. Pure — no clock, no store — so it joins the domain tier beside `keep-moving.ts` and `ui-review-gate.ts`, and it is wired exactly where `noteClocks` is: `stall-wiring.ts` reads both answer surfaces on the walk it already makes over each row's review state and hands `evaluateStalls` a map, so `stall-gate.ts` gains an optional input rather than a store. The finding rides the existing stall frame and the existing verdict line; nothing new reaches the board's owner.

- gains one more top-level module, `unanswered-thread.ts`, and no new edge. It is the other DIRECTION of the same question. `review-queue.ts` walks every open thread for an agent's unanswered comment and for a declaration awaiting a person, and both of those runs end at a person — `unansweredRun` breaks at the first author who is not an agent — so a thread whose last speaker is Bryan produces no row anywhere, on a doc that may hang on no task at all. This module is the predicate for that case and the row the wake names: pure, so it joins the domain tier beside `stall-gate.ts`, reading only `classifyActor` from `actor-identity.ts`. `stall-wiring.ts` calls it once per board tick over `workspace.docIds` — the same walk `heldThreadReviewItems` already pays for — and the row rides the existing stall frame to the board's LEAD. It never reaches the board's owner: the escalation that goes past a lead anchors on `stalled`/`unfiled` rows, and a waiting thread is neither, so a question Bryan asked can never be filed back onto Bryan's own queue.

- gains two top-level modules, `waiting-unfiled-frame.ts` and `waiting-unfiled-filing.ts`, and no new edge. The second is the per-board half of the unfiled-ask escalation — which board gets an item, which board's is revised, which board's is taken back — split out when the item went from one for the whole server to one per board and the file reached the 500-line bar. It is NOT pure: it holds a store and mutates a sidecar, so it joins the services tier beside `waiting-unfiled-escalation.ts`, which remains its only importer. The split is worth its file because these are the calls a person's queue actually sees, and driving them needed a tick, a clock and a Team Lead until they moved out. The first: It is the ONE fleet frame Team Lead is woken with about unfiled waits, split out of `waiting-unfiled-escalation.ts` on the seam that file's two earlier splits used: rendering is a pure function of the due rows, so what a reader gets can be driven without a reach to send it through. It is pure, so it joins the domain tier beside `waiting-unfiled-review.ts`, and its one importer is the escalation that already sat in the keep-moving box. Same PR retires `stall-frame-news.ts`'s `withoutPersonBlocked` — a filter, not a module, so the picture is unchanged there.

- gains three top-level modules and no new edge, all three answering ONE question: does this frame tell its reader anything it does not already have? A week of the fleet's transcripts put repeat or empty reminders at 11% of all model spend, and a wake is the reader's whole turn. `wake-sent-sets.ts` is the memory — per board, per session, the tokens of the last frame actually delivered, persisted beside the armed stamps so a deploy does not re-send what the previous process sent; both nudgers own one. `stall-frame-news.ts` is the three readings the stall wake takes of a built frame: the tokens the stamp does not already carry, whether every task the frame would name moved inside the moved-within window, and the person-blocked rows that come off the board before the lead is woken at all. `waiting-unfiled-routing.ts` is which rung of the unfiled-ask ladder a row belongs on, split out of `waiting-unfiled-escalation.ts` when the two buckets stopped sharing an addressee. All three are pure — no clock, no store, no socket — so they join the domain tier beside `stall-gate.ts`, and their callers are the two nudgers and the escalation that already sat in the keep-moving box.

- gains one top-level module, `slow-comments.ts`, and no new edge. It times each request a person makes on a `mockup` or `app` doc — a thread from the person's comment to an agent's `done` mark or the resolve — and wakes the board's lead with `workspace.slow_comments` when the median of the ten most recent, each against its own limit, is over: two minutes, or the `estimateMinutes` the agent sent with a `working` mark. A request still waiting counts. Comments that expect no done mark (an agent's, an answer to an agent's ask, one addressed only to people, a short thanks on a finished thread) open nothing. It holds no timer: `stall-wiring.ts` builds it, feeds it every live doc event, and ticks it on the stall pass beside `doneWhenReady`; the thread progress route reports each mark. At most one wake per board per hour, sent only to a lead holding a stream. State is in memory, so a restart forgets it. The MCP child renders the frame in `packages/mcp/src/slow-comments-line.ts`.
