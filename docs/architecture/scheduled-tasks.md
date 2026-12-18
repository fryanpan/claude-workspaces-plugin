# Scheduled tasks — the board starting work at its time

A board task can carry a **rule** that says when its work should start. When
the rule comes due the server files the work as an ordinary task and puts it
in front of its owner. Nobody has to be watching a clock, and no session has
to stay awake to be the thing that remembers.

This file is the **product rules** — what a rule means, what happens when the
server was not running, and what a reader on the board is looking at. The
mechanics live in the two modules' own doc comments and are not repeated
here: `packages/core/src/task-schedule.ts` (all the arithmetic, pure) and
`packages/server/src/task-scheduler.ts` (the loop that acts on it).

## A rule task is not the work

The task you write the rule on is the **rule**. It never moves through
statuses, and closing it would be closing the thing that produces the work.
Each time the rule comes due the server creates a separate ordinary task — an
**instance** — and that is the task somebody actually does.

An instance is a real task in every way that matters. It lands in the rule's
own goal band, owned by the rule's owner, filed through the same door as
anything a person files, so it queues, blocks, gets picked up and closes
exactly like its neighbours. What sets it apart is one mark, `recurrenceOf`,
naming the rule it came from and — this is the part a reader needs — **the
occurrence it stands for**, which is not the same as when the task was
created. A catch-up after downtime files a task on Friday for Monday's
occurrence, and the board has to be able to say so.

```mermaid
flowchart LR
  R["Rule task<br/>schedule: every weekday 9am"] -->|"occurrence comes due"| S["The loop<br/>task-scheduler.ts"]
  S --> I["Instance<br/>ordinary task, rule's band and owner<br/>recurrenceOf: rule + occurrence"]
  S --> A["Activity note on the rule task<br/>which occurrence, which instance"]
  S --> C["Cursor advanced on the rule<br/>lastOccurrenceAt"]
```

## The rule shapes

Five kinds, and the split between the first three and the fourth is the one
design decision worth knowing.

| Kind | Means | Next occurrence comes from |
| --- | --- | --- |
| `once` | a one-off at an instant | the instant, and then it is spent |
| `every` | a fixed interval | the arming, plus whole steps |
| `calendar` | times of day, optionally on named weekdays | the local calendar |
| `after-completion` | a delay after the last run finished | the completion |
| `on-change` | a doc or task changed | the change, plus a quiet window |

`every` and `calendar` are **fixed cadence**: the next occurrence comes from
the schedule whether or not the last one was ever done. `after-completion`
is the other mode: a rule whose instance is still open is owed nothing at
all, which is what stops a slow-moving chore stacking up behind itself.

The two fixed-cadence kinds are not one kind because a day is not a fixed
number of milliseconds. `calendar` recomputes the instant from the local wall
clock each day, so nine in the morning stays nine in the morning across a
daylight-saving change; an interval rule meaning "every morning" would be an
hour wrong for half the year. Rules finer than a day are `every`; rules
grained in days are `calendar`. A rule carries its own timezone, because this
board has no workspace-level one to inherit.

Two optional limits apply to any of them: `until`, after which the rule is
owed nothing more, and `armedAt`, which is set when somebody writes the rule
and is the floor for its first occurrence. A rule can never fire for a moment
before it existed.

## Missed runs do not pile up — and the rule says what happens instead

When the server has been down, several occurrences may have come due. The
arithmetic collapses them into **one** occurrence, the latest, carrying a
count of the ones behind it; the cursor advances past all of them so none
fires again tomorrow. What is done with that one occurrence is the rule's
own choice, written as the last clause of its phrase and shown as a chip:

| Policy | Phrase | After an outage |
| --- | --- | --- |
| catch up (default) | *nothing written* | one instance, **flagged as a catch-up** |
| skip | `…, skip if missed` | no instance; the skip is recorded |

An occurrence is *missed* when something later has also come due, or when the
fire would land more than five minutes past its instant — never more than
half an interval for an interval rule. An on-time occurrence is the ordinary
fire whatever the policy says; the policy is about missed work only. An
after-completion rule has no slot to miss, so it takes no clause and no chip.

The catch-up instance is an ordinary task with `catchUp` on its recurrence
mark: the board draws the mark in the accent and its title says how many
occurrences it stands in for. A skip leaves no task, so the record is the rule
task's activity ("Skipped missed occurrence …") and two counters on the rule:
`missedTotal`, every occurrence that got no task of its own, and
`skippedTotal`, the part of that the policy declined.

**The open catch-up task is a lock.** While a catch-up instance is still open,
the next occurrence of a fixed-cadence rule *folds into it* — the cursor
advances, the catch-up's own count grows, the activity says where the
occurrence went, and no second task is filed. The lock is held on the board,
in the task's status, not in any process: closing or archiving the catch-up
releases it, and the next occurrence files as normal. An ordinary open run is
not a lock — fixed cadence stacks by design, and only the task that already
stands in for missed work refuses company. The decision is
`missedRunOutcome` in `packages/core/src/schedule-missed.ts`, pure like the
rest of the arithmetic.

## The run record — prove the run happened, not that it was scheduled

Every peer interviewed for this subsystem had a scheduled job fail silently
for weeks, and all three asked for the same three facts on the task: the last
run, how it ended, and how old that reading is. A schedule that is not firing
looks exactly like one that is until the task carries them.

`packages/core/src/schedule-run-record.ts` derives them, pure, from the
rule's own state and its last instance; the board and the server both call
it, so the task on screen and the item the server files can never disagree.
On the Scheduled task it is one phrase after the next run — `Done 2h ago`,
`Running 3d`, `Never ran`, `Ran 2d ago` for an instance the board no longer
holds — and the rule's activity gets one line per success naming the
instance the work landed in (`Run finished — t-… done, 2h after it
started`), so "where did the output go" is answered by the task's own trail.

**A success is written onto the rule** (`state.lastSuccessAt`) by
`packages/server/src/task-run-record.ts` on the scheduler's pass, the first
tick after the instance closes `done`. The instance is not a durable
witness — it can be reopened, archived, or age off a board — and a record
that forgot a success every time somebody touched the task would be worse
than none.

**Stale.** An occurrence has come due since the rule's last success, and the
wait after it has passed with no success. The due occurrence is the next one
the rule is owed measured FROM that success, floored at the arming so that
re-arming a rule cannot leave it owed an instant it never fires. A rule that
has never succeeded counts from its arming.

The wait depends on whether anything is RUNNING for that occurrence. With
nothing filed for it, or with what was filed no longer open, the rule gets the
smaller of one hour and the gap that contains the wait — from the due
occurrence to the one after it. So a daily rule that succeeded at nine is owed
again at nine tomorrow and reads stale at ten, twenty-five hours on; a
ten-minute rule is stale twenty minutes after its last success. **With a run
filed for that occurrence and still open, the rule gets the whole gap
instead**, so a job in flight has until the next occurrence is owed: capping
it at an hour would make a daily nine o'clock job that takes three hours read
stale from 10:01 to noon every day, filing and withdrawing a Home item each
time. The after-completion instance nobody closes is still caught — one delay
later rather than one slack later, which is the failure the peers described.

A one-off and an on-change rule are owed nothing on a cadence and are never
stale; a rule past its end limit is finished, not stale, and so is one on the
last run that limit admits. On the task the word `stale` takes the state slot
(blocked and triage outrank it) and the record turns red.

The measurement used to start from an INTERVAL — the gap between the next two
occurrences from now — which is not a property an uneven rule has. On 22
September 2026 a rule firing at 00, 06, 09, 12, 15, 18 and 21 Pacific was
handed the 06-to-09 gap, and three hours plus an hour of slack filed a stale
item against a 00:05 success before 06:00 was due. The item's own words
carried the same mistake, so a calendar rule now names the run it was owed and
the zone it is read in (`its 06:00 America/Los_Angeles run was due 2h ago`)
rather than claiming a cadence it does not run on.

**Stale files ONE review item, never one per tick.** The server files it on
the rule task as the scheduler's own actor, through the same door the stall
escalation uses, and remembers it on the rule (`state.staleItem`). While
that item is open nothing more is filed. A success withdraws it. Answering
it closes it too, and an answered item is not filed again until the rule
has succeeded and gone stale AGAIN — an item re-filed against the silence
the reader just acknowledged is the log nobody reads, wearing a queue's
clothes.

## The wake path — a filed task is not a started one

Every scheduled task's owner is an agent, and an agent's session is not
always running. So filing the instance is the first half of a run; the
second is getting a session onto it, and that is `task-scheduled-wake.ts`,
on the same pass as the run record. The pure half — the retry schedule,
what one wake records — is `schedule-wake.ts` in `core`, so the board can
read the wake off the rule exactly as the server wrote it.

While the instance sits in `todo`, each pass asks one question: can the
owner be reached? An owner holding a stream on the board gets one addressed
frame, `task.scheduled_run`, carrying the instance id — `sendToAgent`, the
delivery the stall and ready wakes ride, never a broadcast. An owner with no
stream gets nothing it could read; instead the SPAWNER — the one session on
this server that starts others, named by `spawnerAgentId` on
`ServerOptions` (`CW_SPAWNER_AGENT_ID`, default the fleet's Team Lead) and
reached on whichever board it is attached to — gets one
`task.spawn_requested` naming the owner and the task. One per instance: the
spawned session claiming the task is the answer both are waiting for, and a
second ask before the first is acted on is noise. Bryan's words for it
(2026-09-04): *"alert Team Lead to spawn the session just to run one task.
Then spin down."*

**Attempts are bounded, with backoff.** Four: at the fire, then five,
fifteen and forty-five minutes after the previous one. An attempt that
reaches nobody is still an attempt — that is what bounds the run. One more
window after the last, the board stops and files ONE review item on the
instance, the owner's own task, so a person can start the session, hand the
task over, or say it can wait. Every attempt is written on the rule
(`state.wake`, replaced when the next instance is filed), with who it
reached, and the moment the instance leaves `todo` the wake records who
took it. The run record reads that back: an open instance says `Waiting 5m`
while a wake is owed, `Unanswered 2h` in red once the board has given up,
and `Running` only when somebody has it.

An owner that may not call `task_transition` can still answer its own run.
An inbox poster's one write, `post_inbox_rows`, takes the instance as `run`
and the server moves it to done as that poster (`inbox/run-close.ts`), which
the wake reads as answered like any other agent's move.

## A run's output reaches Home

A rule that writes files (a daily digest is the case that asked for it)
declares where they land: `output: { folder }`, relative to the board's
project root. A reader was finding digests only by going to the Library. With
the folder declared, each run that writes something there puts **one** item
on Home that opens it.

**One run is one instance, not a burst of files.** The run's output is every
file in the folder whose mtime falls between the instance's creation and its
close, plus a minute of slack. A measured daily digest run wrote its sources in
one burst and its digest four minutes later. The Library's 60-second burst rule
would split that run in two, and it would merge unrelated writes. A folder
named like a digest would be a guess, and paths in the instance's prose are
content. The rule saying where its output goes is the only reading that is not
a guess.

**One item per rule, replaced rather than stacked.** The item is a question-shaped
review item on the rule task. It is filed by the scheduler, like the stale
item, with one link per file to `/workspaces/<id>/library?open=<path>`. The
Library page hands that path to its open verb. The next run files its item
first and withdraws the old one after, carrying the old item's unopened files
(seven links at most). An unread digest does not turn into a card a day, and it
does not quietly drop off either.

- **Read.** The item is withdrawn once a reader has opened every file it
  links after it was filed: through the Library's open verb, or at the doc
  page of a doc that holds the file (the page reading its record is the open).
  It used to wait only on files no doc held when it was filed. A writer that
  binds each digest as its own doc before its run closes left it waiting on
  nothing, so it never withdrew and stood until the next run replaced it.
  An item filed that way still records an empty `waitingOn` list, which now
  reads as waiting on every file it links. Answering closes it, and the next
  run carries nothing from an answered item.
- **Mark read.** While the item stands, the doc page of each file it links
  docks it with a Mark read button. The button withdraws the item through the
  review item's own withdraw route, without a typed answer, and an open Home
  drops it on the `review_item.withdrawn` event.
- **Once per run.** The rule's state remembers the success it looked at
  (`state.output.forSuccessAt`), so no later tick lists the project again for
  the same run.
- **The Library is unchanged.** Items are built from the Library's own
  listing, the files it offers and the files the board's docs hold, so a file
  the item links is a file the Library shows.
- **Not covered.** A local-only project's files are never named in an item,
  because an item is readable by the board's share visitors. Files that arrive
  by `git pull` from a job the board did not run belong to no instance, so they
  file nothing.

A write that does not mention `output` keeps the stored folder, and `null`
clears it. The phrase editor rewrites the rule without knowing about outputs,
so a chip edit must not be what stops a digest reaching Home.

## Restart safety

The guarantee is that a rule **neither loses an occurrence nor fires one
twice**, across any number of restarts. Two things make it true.

The cursor records **the occurrence, not the clock**. What is stored is the
instant the fire was *for*, so a catch-up hours late still compares correctly:
an occurrence at or before the cursor is spent forever, and every later one is
still owed. Storing when the server happened to notice would make a late fire
indistinguishable from a fresh one.

The instance and the cursor **land in one write**. Both the rule task and the
instance live in the same workspace sidecar, written whole and renamed into
place. A crash between them is not possible: either both survive, or neither
does and the next boot fires the occurrence it never finished. That is why
the loop advances the cursor the moment the instance exists, and why nothing
in this subsystem needs a journal of its own.

A create the board **refuses** — a stood-down board, a goal band that has
since been deleted — leaves the cursor exactly where it was, so the occurrence
is still owed on the next pass. A refusal is a condition somebody fixes;
swallowing the occurrence would hide it.

## The clock is injected

The loop reads its time from a function, not from `Date.now`, all the way
down: every function in `task-schedule.ts` is a total function of the `now`
it is handed. That is the same seam the stall wake uses, and for a stronger
reason — this feature *is* a comparison against a clock, so a test that could
not move the clock would have to wait until tomorrow to assert that a daily
rule fires tomorrow. `schedulerNow` on `ServerOptions` is where a caller
supplies one.

## A rule that runs when something changes

The fifth kind has no clock of its own. `on-change` names a doc or a task
(`schedule-trigger.ts` in `core`), and its next occurrence is the source's
last change plus a quiet window — a minute unless the rule says otherwise —
so a burst of edits files ONE instance, after the burst, rather than one per
keystroke. The server reads the change off what it already keeps: a task's
`updatedAt`, which every store edit moves, and a doc's `.ydoc` mtime, which
the doc store reports without hydrating the doc (`activityAt`; a rule
watching a cold doc must not be what pulls it into memory every thirty
seconds). `task-scheduler-rows.ts` resolves that into the cursor the loop
reads. A change before the arming is not a change, and a source the store
cannot see — a doc it never had, a task that is gone — is owed nothing
rather than fired on a guess.

Three things follow from having no cadence. An on-change rule is never
**missed**: an occurrence is a change that happened, so it fires when the
loop next runs, however late, and there is no policy to choose. It is never
**stale**: nothing says how often a doc ought to change. And it stacks like
the fixed-cadence kinds — a second change files a second instance whether or
not the first was closed, because the change is the fact the rule exists to
report.

Intervals run down to five minutes. `every` never had a floor; what the
five-minute test asserts is that the loop fires at each tick and never
between them, which is the property a sub-hour rule leans on.

## A rule is written as a sentence

A rule is set by typing English — "every weekday at 9am" — and read back as
chips you can click. The phrase and the chips are **two views of one rule**
(Bryan, on the approved mock), so neither is the source: the phrase is parsed
into the rule, the chips are drawn from the rule, and editing a chip rewrites
the phrase from the rule it just changed. That is the only arrangement in
which a chip cannot say something the sentence above it does not.

The pair lives beside the arithmetic in `core` —
`schedule-phrase-parse.ts` reads, `schedule-phrase.ts` writes and owns the
vocabulary both the sentence and the chips are spelled in — and the tests
assert they are inverses, and that the canonical spelling is a fixed point.
Without the second property a chip edit followed by a phrase edit could drift.

Two limits are worth knowing because they are shapes the rule type does not
have, not gaps in the parser:

- **An interval rule never writes the word "day."** `every` is a fixed number
  of milliseconds and `calendar` is a wall clock, and "every day" has to mean
  the second one — so one day of interval writes as "every 24 hours". "every 3
  days" is still ACCEPTED; it just canonicalises to hours, which is also the
  honest reading, since an interval really does drift across a DST change.
- **An interval and a time of day cannot both be set.** `calendar` has no
  interval field, so "every 3 days at 9am" is refused rather than silently
  becoming "every day at 9am" and throwing away what was typed.
- **A trigger is typed, not clicked.** "when doc d-x changes" or "when task
  t-x changes, after 5 minutes quiet" reads into one chip and a quiet-window
  chip, both read-only: the id is the whole rule, and a chip has nowhere to
  cycle it to. The next-owed line says "when it changes", and the
  missed-run chip is absent because the rule has no slot to miss.

The editor is the task panel's Schedule section. An unscheduled task shows one
ghost affordance; everything else appears once there is a rule to show.

## What is not here yet

Deliberately, and each is a task of its own:

- **the Scheduled board section** — rule tasks have no home of their own on the
  board yet, and Scheduled is separate from Blocked.

The scheduler still never starts a session itself: the wake path asks the
spawner to, and asks a person when nobody answers.

## The modules that spell a rule

> Moved out of [overview.md](overview.md) on 2026-11-24, when the overview was cut to a map. 

**A schedule rule has one spelling.** `core` holds ten modules for it and no
other package holds any: `task-schedule.ts` (the rule type and the occurrence
arithmetic), `schedule-trigger.ts` (the kind that runs on a doc or task
change, and its quiet window), `schedule-parse.ts` (a rule read off the
wire), `schedule-output.ts` (the folder a rule writes into, and which of a
project's files are one run's output), `schedule-timezone.ts` (instant ⇄ wall clock),
`schedule-missed.ts` (what a rule wants done about an occurrence the server
missed — catch up, skip, or fold into the open catch-up that is the lock),
`schedule-run-record.ts` (what the task says about its last run, and when a
rule's last success is old enough to call it stale — one derivation the board
and the server both read), `schedule-wake.ts` (the wake's retry schedule and
what one instance's wake records, which the run record reads as answered or
not),
`schedule-phrase.ts` (a rule written as canonical English) and
`schedule-phrase-parse.ts` (English read back into a rule). The last two are a
pair and are asserted to be inverses, which is what lets the editor show one
rule as a phrase and as chips without either view being the source
([scheduled-tasks](scheduled-tasks.md)).
