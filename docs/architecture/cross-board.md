# Flows across boards, servers and organizations

The cross-board review, Home across servers, the relay between organizations, GitHub events for other machines, a lead's git push, Incoming Messages, the coach, and how read wait is measured.

> Moved out of [overview.md](overview.md) on 2026-11-24, when the overview was cut to a map. "The diagram" and "the picture" below mean the package diagram there.

**The cross-board review** reads every board at once and writes through none
of its own routes. `cross-review.ts` builds one queue from each board's Home
rows (`home-pane.ts`), sized by `review-sizing.ts` against the rates in core's
`review-size.ts` and ordered project-first by `review-plan.ts` and
`cross-review-queue.ts`. `/review` walks that queue with the board's own
walkthrough card (`workspaces-app/src/reviews/`), and each answer posts to the
board the item lives on. When an answer lands, `review-answer-ledger.ts`
records where it stood in the order last shown and how long it waited, which
is what `/api/review-wait` reads back per board. The landing page's bar and
project list are `landing-review.ts`, with each project's one-line summary
from `board-summary.ts`; the bar counts waiting items per project and needs no
script, so the app's `landing-review-bar.ts` is gone. Choose-difficulty is off
unless a browser turns it on (`review-sizes.ts`); when on, the size a person
picks is kept per signed-in identity by `review-size-prefs.ts` (the browser's
copy is only a cache), and the project
order comes from a hand-edited `review-plan.json` naming the plan board —
there is no route that sets it.

The plan board's lead may rank single items on any board, and the queue puts
ranked items first, lowest rank first, with every unranked item in the order
above (`applyLeadRanks` in `cross-review-queue.ts`). The ranks are kept on the
plan side in `review-ranks.ts` (`review-ranks.json`), not beside each item,
and a person moving a task after the rank voids it. `POST
/api/review-queue/rank` is the one write, open only to that lead with its own
agent token (MCP verb `rank_review_item`). It takes an item by any name the
lead was handed for it — the feed's queue key, Home's board-relative
`?item=` key, or a ticket item's own `r-` id — and, when a ticket item the
name points at is off the queue, answers why (held, answered, task done)
rather than `not-found` (`review-key.ts`). The lead hears what to rank from
`ask-feed.ts`: every new review item on another board, batched over a
10-minute window into one addressed `workspace.new_asks` frame carrying board,
row, key, headline and filing time, never the detail. The feed and the
ranks cover every board, including one that is private or that the coach is
off for: the lead sees what the owner sees (the owner, 2026-10-23), and
the coach's own switch (`coach/exclusion.ts`) applies to the coach alone. A lead stream opened off this
machine (through the tunnel, or from a peer that is not loopback) gets the
frame without the asks from local-only boards and docs (`offBoxAskView`,
which `routes/upgrade-stream.ts` hands both stream kinds as their transform).
The window is `held-window.ts`, which the coach's session feed uses too, and
`lead-rank-wiring.ts` composes the three against the stores.

Any other board's seated lead may rank that board's own open items with the
same verb, and only those: the route looks the key up among the boards the
caller leads (`boardLeadRank` in `routes/review-queue.ts`), so a key on
another board gets the same 403 `not-your-board` as a key naming nothing, and
a board lead may not set a goal tag. The rank is kept apart from Team Lead's
(`ReviewRanks.setBoard`, `boardRanks` in the same file) and a person's move
voids it the same way. `GET /workspaces/:ws/review-items` ships it on each row
as `boardRank`, and the board's queue (`reviewQueue` in the app's
`board-review-model.ts`) shows ranked items first, lowest rank first, then the
unranked asks that stop work, then the rest in board order. The write sends
the board's pages a wordless `review_queue.ranked` frame, so an open board
re-reads its queue. On Home a board lead's rank orders that board's items
inside the board's place (`applyBoardRanks`) and never sets `leadRank`, so it
cannot reach the Top 10 or pass another board's items; Team Lead's rank on the
same item is applied after it and wins. When `blockingFirst` lifts a board's
blocking asks, that board's ranked items rise with them, so they stay ahead of
its blockers on Home as on the board.

The same verb also files an item under a goal tag: a plan-board goal id,
`urgent`, `not-this-week` or `drop`. The tag is stored beside the rank and a
person's move voids it the same way. Once any open item carries a tag that
Home can show, the landing bar becomes `landing-goals.ts`. It shows the lead's
Top 10, and then the items by goal: urgent first, the plan's goals in order,
the untagged items under one count line, and not-this-week and drop folded.
Each row opens `/review?item=<key>`. With no tags, the bar is unchanged.

An open landing page stays current. `landing-changes.ts` taps every SSE
broadcast, keeps the task, goal, review-item, decision and thread events, and
sends one `landing.changed` frame per 250ms burst on
`/landing/events:stream` (`routes/landing-stream.ts`). The page's
`landing-live.ts` then re-reads `/` and swaps the review bar and the board
list, keeping the open tab and folds. A lead's rank is broadcast nowhere, so
the rank route calls the feed directly.

**Home across servers.** Bryan's Home on the Mac also lists the review items
on boards that other servers hold. The Mac pulls them and no server calls the
Mac. `home-remotes.ts` reads the board router Worker's own table
(`infra/board-router-worker/`, `BOARD_ORIGINS`) with the Worker's own parser,
and for each board listed under another origin it holds one stream open
through the one address: `GET /workspaces/<board>/home-feed/events:stream`,
with that server's Access service token. Each `landing.changed` frame on it
makes the Mac re-read `GET /workspaces/<board>/home-feed`
(`routes/home-feed.ts`), and a feed that changed tells open Home pages to
redraw through the Mac's own `landing.changed`. `home-feed.ts` is the fixed
schema both ends spell, and the check the Mac runs on every row: named fields
only, each type- and length-checked, a bad row dropped and counted, and a link
kept only when it is a same-origin path to a board the table says that server
holds. `landing-remote.ts` draws the rows as escaped text inside
`#landing-review`, so the page's existing swap redraws them. A press on a row
opens the item's card on Home (below); its link, for a new tab, opens on the board's own project address when the config's `addresses` names
its origin, and stays a path on the Mac otherwise, since a moved board's copy
here is archived; the host comes from the config, never from the feed. The
board's name links to its Home on that address too, and is plain text without
one.

Home's project list carries these boards too (`withRemoteBoards` in
`landing-remote.ts`), in the same numbered list as the boards here: name, last
activity, and a link to the board's Home on its own address. `review-plan.ts`
ranks these boards with the ones here, so a remote board takes the place of
the earliest plan goal that links to it, and one no goal names follows the
named boards, newest first. A goal's link names a remote board only on a host
that reaches it: its server's origin hostname, its project address, or the one
address (`remoteHostsOf` in `home-remotes-config.ts`). A path does not, since
it would open the archived copy here, and a link to another server's host never
ranks a board held here. The hosts come from the config, so a server that is
down keeps its boards' places. The "On other servers" boxes follow the same
order. The row has no one-line summary, because `board-summary.ts` writes one
from a board's own events. The feed's optional `lastActivity` is the time; a server too old to send it gets a row
that says the time is not known. When the last read failed, the row keeps what
was last read and adds "may be out of date". What was read is held in memory
only, so after a restart here a row has no time until its server answers. A
live copy of the board on this server gives way to the remote's row, and a
retired copy stays in its fold. Only the owner's `/` draws the list: a member's
`/` is their own page (`member-home.ts`).

The link recovers without waiting for the board to change. A read that fails
while the stream is open is repeated, 1s doubling to 30s, until one succeeds.
A stream that has sent nothing for three keepalives (`SILENT_STREAM_MS`, 45s)
is closed and reopened, because the other machine can restart without its close
arriving here. The log gets one line when a board stops being reached, with the
status or the error's code, and one when it is reached again.

The lead ranks and tags a remote row the same way as a local one. The rank
route looks for an open local item first, then a row in the boards Home last
pulled (`findRemoteRow` in `review-key.ts`), and only then answers why a local
item is off the queue. So a moved board's row is taken even though its
archived copy here would answer `board-retired`. A row matches only when its
key starts with its own board's id, so a remote cannot claim an item on a
board it does not hold. The rank is stored under the row's feed key in the
same `review-ranks.json`. `remotePlacedItems` and `mergeRemotePlaced`
(`landing-remote.ts`) fold every ranked or tagged remote row into the goal
view: ranked rows go among the local ranked in rank order, and tag-only rows
go at their board's place in the project order, after the local asks that stop
work. Such a row opens its card on Home (below) and never
on `/review`, which cannot walk a remote board. Once the goal view draws, a
placed row leaves the "On other servers" box so it is drawn once. Unplaced
rows stay in the box. With no tags, the plain bar counts local items only, and
every remote row stays in the box. A remote row has no task on this server, so
a person's move there cannot void its rank. The rank counts only while the
feed lists the row, so an item that moved or was answered drops from Home on
the next pull, and the key then gets the answer it would have had before.

The feed route answers above request admission, with its own gate, because a
service token's stamp names nobody (security.md).
A server running `CW_SIGNIN=better-auth` has no Access in front, so the Mac
pulls its boards with each board's own agent token (`at2`) instead, named in
the config's `boardTokens`; `home-remote-tokens.ts` renews each one past half
its life and keeps the renewed value in the data directory, mode 600. The feed
route admits an `at2` only for the board its path names. The org relay's
`at2` needs no service token there either: the board agent door skips the
Access check when no Access is in front.

**Another server's item opens and is answered on Home.** A feed row carries
the item's `content` (`home-feed-item.ts`): its kind, its detail and its
options with their ids. So the Mac already holds everything the card shows,
and a press asks the other server for nothing. Every part is optional, so
either end can be older than the other. The sender keeps one answer under
900,000 bytes and the reader refuses one over 1,000,000. When the content does
not fit, details are cut first, the content is marked `cut`, and the card says
part of it is left out; the row itself always stays. A mock excerpt is
HTML and the feed carries only text, so an item with one is sent without it and
marked `cut` too.

`landing-remote-item.ts` takes a press on any `[data-remote-item]` row, in the
"On other servers" box or the goal view, and `reviews/remote-item.ts` draws
the board's own card (`walkthrough-island.tsx`) from
`GET /api/home-remote-item`, which reads the feed the Mac holds. The card
stands in `#remote-item`, outside the regions `landing-live.ts` swaps, so a
redraw of the list changes neither the card nor the words typed in it. After
each redraw the card reads its item again. It draws the other server's text as
plain text and keeps a link to the item on its own board.

```mermaid
sequenceDiagram
  participant B as Bryan's browser
  participant M as The Mac's server
  participant P as The project server
  P-->>M: feed row with content, pulled earlier
  B->>M: GET /api/home-remote-item
  M-->>B: the item, as held
  B->>M: POST /api/home-remote-item/answer
  M->>P: signed answer
  P->>P: check the signature, record as the owner
  P-->>M: recorded, and whether it is still open
  M-->>B: the same
  Note over M: the row leaves Home, and the feed is read again
```

The Mac's answer route accepts the owner's own sign-in from its own page and
looks the item up in the rows it holds (`routes/home-remote-items.ts`).
`home-remote-answers.ts` signs the answer with the private key the config's
`answerKeys` names for that server. The project server checks it with the
public half (`CW_HOME_ANSWER_PUBLIC_KEY`, `routes/home-answer.ts`) and records
it through the same handlers a press on its own board reaches
(`routes/home-answer-record.ts`), so the asking agent is woken as usual. With
no key for a server, its cards are read-only and say to answer on the item's
own board. So is a secret, a grant, an access change or a held merge, with or
without a key. The keys and checks are in [security.md](security.md); the
setup is in [project-machine.md](../process/project-machine.md).

An answer is shown as sent only once the project server confirms it. A
connection that was never made, or a refusal, is "Not sent" and the words stay
in the box. A timeout is "Not confirmed", because the answer may have been
recorded: no second try is taken until a feed read that began after it has
succeeded. A feed read that began before an answer cannot bring the answered
row back.

**The relay between organizations.** `org-relay/` carries agent messages
between project servers, and runs as a process of its own, not inside the
server: it holds every project's token so that no lead has to. A seat sends by
opening a thread on its outbox doc on its own board, first line `to: <seat>`.
The relay reads each outbox with that server's credentials, so the sender is
the outbox's seat, never a name the message gives. `relay-config.ts` reads a
mode-600 file naming the servers, their organizations and the seats on them;
a seat's organization is its server's. `relay-rule.ts` delivers inside an
organization, refuses across one unless the sender or the recipient holds
cross-organization access (Team Lead's and the Workspaces lead's seats do, so
two project leads in different organizations never reach each other), and runs the fixed checks. `relay-filter.ts` is the Haiku classifier,
on the review judge's model and key path, which every cross-organization or
untrusted message passes; a flag, an error or a timeout holds the message.
`relay.ts` delivers onto the recipient's inbox doc as a quoted subject thread
marked with its source, and `relay-log.ts` keeps the append-only log (no
bodies) and the hold queue that `relay-bin.ts release <id>` empties. Every
call is an existing thread verb (`relay-client.ts`). The relay takes a
thread as the seat's only when the server says the seat's own token opened
it: `thread-opener-proofs.ts`, top-level in the server beside the doc
store it decorates, keeps that record outside the doc and the thread list
returns it as `openerProof`. Two tokens count. A board token (`at2`) names
its agent and board (`kind: board-token`). A session's own agent token
(`at1`), presented from the server's machine, names its agent, and the board
recorded is the one the doc is filed on (`kind: agent-token`). The second is
how a seat on the Mac sends: Team Lead reaches its own board on loopback with
its normal session, which carries its `at1` on every thread create. A
loopback caller with no token, or with another agent's `at1`, leaves no
proof, whatever author it claims. It joins the doc-store group and moves no
boundary. Tests: `org-relay-two-servers.test.ts` (two real servers),
`org-relay-units.test.ts`, `org-relay-sender.test.ts`.

**A lead can also answer on the thread it received.** The relay reads each
seat's inbox doc as well, resolved threads included, and sends a reply there
to the seat the message came from. It finds that seat in its own log: each
`delivered` or `released` line records the inbox thread the message was posted
as (`inboxThread`). The server proves a reply the way it proves an outbox
thread, and returns the proof on the comment as `authorProof`. It records one
only on a thread another agent opened with a board token, which is how every
relayed message is opened. A reply then takes the outbox path: the
organization rule, the fixed checks, the filter, the hold queue, the log, and a
retry when delivery fails. Its id is `<seat>:<thread>:<comment>`, and its
verdict is posted on the thread it was written on. Comments by the relay, a
person or another agent are never sent. A comment under the seat's own agent
id with no proof (edited before the relay read it, or posted without the
token) is refused once (`no-author-proof`), with a comment asking the lead to
post it again. The relay refuses it on the second pass that finds no proof,
because the server writes a comment just before its proof. A reply is always a
plain message: a kind's line in it is quoted text, and a reply that starts
with `to:` is refused (`addressed-reply`). The cut-off is the log's thread
ids. On a message delivered before the log kept them, a reply with no proof is
ignored, and a proved one is refused (`no-delivery-record`) with a comment
telling the lead to use its outbox. Known limits:

- A reply posted in the gap before a delivery is logged is refused, with a note.
- An inbox past 16 million characters stops being read, and only the relay's log says so.

Test: `org-relay-inbox-replies.test.ts` (two real servers).

**Team Lead's and the Workspaces lead's requests are not held for being requests.** A seat whose entry
says `actsForOwner: true` is one whose requests Bryan said to treat as valid
(18 December 2026). Those two seats have it. For a message from either
the filter does not ask whether the message is an instruction; it still asks
about secrets and about another project's material. The organization rule, the
fixed checks and holding on a failed filter do not change. The delivered text
says the relay verified the seat's own key, and that anything needing Bryan's
approval on the receiving board still needs it. Messages to that seat are
filtered as before. Test: `org-relay-owner-seat.test.ts`.

The line after `to:` may name a kind (`relay-kinds.ts`): `dispatch: t-…`
(one task id, then optional text), `wake` (optional text) or `restart-lead`
(no text at all). The kind and the task id go in the delivered header,
outside the quote. A message delivered to a seat is addressed to that seat's
agent (`to: [agentId]`), so it lands on the agent's durable comment queue and
wakes the session. A session whose stream is off the board when the message
lands (its server was restarting, say) is sent the queued row when its stream
joins the board again (`parked-comments.ts`), not only at its next tool call,
which an idle project lead never makes (`relay-wake-pane-wake.test.ts`).
The server refuses an agent not attached to the board,
and the relay then posts it unaddressed, which still reaches the board's
lead. A restart request is allowed only from a seat the recipient's
`restartFrom` list names (`relay-rule.ts`), and is delivered as one fixed
header line and nothing else, unaddressed. On a project machine `lead.sh`
asks `lead-restart.ts` every 30 seconds whether such a line is waiting on
its inbox doc. It acts only on a thread the relay's own board token opened
(the opener proof), on this board, naming this lead, under ten minutes old
and not handled before; it records the thread before it acts, so one request
restarts the session once. Tests: `org-relay-kinds.test.ts`,
`org-relay-kinds-two-servers.test.ts` (two real servers),
`project-machine-lead-restart.test.ts`.

**A dead board on another server reaches Team Lead on the Mac.** A board's
own stall escalation looks for Team Lead only among the boards its server
holds, and Team Lead's stream is on the Mac, so a project machine whose lead
dies files its last-resort item for the owner and Team Lead hears nothing.
The machine's home feed carries the board's escalation while it stands
(`escalation`: when the board was first found dead, how many tasks are
stuck, the lead's agent id), and the Mac's stall pass hands each remote
board's view to `remote-escalations.ts` (Keep-moving group), which sends
Team Lead one `workspace.stalled` frame per dead stretch with a `remote`
field naming the origin. The board announces a Home change whenever the
escalation its feed reports appears or goes, so the Mac re-reads it then. It
rides the existing pull; nothing new calls the Mac. Once Team Lead has been
told, the Mac says so to the board's server (`POST
/workspaces/<board>/home-feed/escalation-ack`, body `{deadSince}`), and
repeats it every five minutes while Team Lead stays
reachable. The board then files nothing for its owner for fifteen minutes
from the last word, and withdraws an item it had filed. A board whose feed a
Mac follows (`home-feed-followers.ts`: a stream open, or a read in the last
fifteen minutes) waits five minutes for that word before it files; a board
no Mac follows files at once, as before. If the Mac cannot be told, or Team
Lead is unreachable there, no word comes and the board files. Only the Mac
may send the word: it must come through the tunnel with the feed's service
token or, with no Access in front, an `at2` for that board minted for Team
Lead (`spawnerAgentId`). A loopback caller, which may read the feed, is
refused, and so is the board's own lead with its `at2`. So the Mac's
`boardTokens` entry for a board on a server without Access must be minted
for Team Lead's agent id, or the board files as before.

The feed also carries the board's lead (`lead-status.ts`): its agent id,
whether its session can be reached, and when it last sent a heartbeat and
called a tool. On the Mac, `GET /api/home-remotes` (trusted-local, refused
to share visitors) lists each followed board with whether it was reached, its
lead, its escalation and how many items wait there, with no remote text, so
Team Lead can read every lead's state from one place.

A lead joining or going away sends the follower one `landing.changed` frame,
so that read is right within a minute (`home-lead-watch.ts`). Attaching and
the lead's event stream opening are seen at once. Going away has no event:
the lead's stream closing is the sign, reported after three seconds so a
reconnect is not, and a sweep every 15 seconds finds a lead that never opened
a stream. Only a changed pair of lead id and `live` sends the frame, never a
heartbeat or a tool call, and only for a board whose feed has been read.
Here `live` is false once the lead's stream has closed, unless it has been
heard from since. The delivery check the board itself uses still says yes for
up to fifteen minutes while any tab is open. Tests: `home-lead-watch.test.ts`,
`remote-escalations.test.ts`, `remote-team-lead-hold.test.ts`,
`lead-status.test.ts`, `remote-escalation-across-servers.test.ts`.

**GitHub events for boards on other machines.** GitHub is read once, by the
broker on the Mac (`~/dev/github-claude-channel`, 127.0.0.1:7902, the
owner's token). A board on another server holds no GitHub token: it stores a
subscription list, each entry a repo and the kinds wanted (ci, review,
mention, merge, issue, deploy), and the id of its one live push key
(`github-hub.ts`, `<dataDir>/github-hub.json`). Agents set the list with
`set_github_subscriptions`, from the board's own machine.
`github-relay/` runs on the Mac as a process of its own, like `org-relay/`:
for each configured board it reads the list with the board's push key, holds
one broker session watching those repos, and pushes each matching line
(`routes/github-hub.ts`). It reads the broker's `/state` every pass and
registers again when its session is gone, because the broker answers a poll
for a session it forgot with an empty list. The board checks every push
against its own list again and sends it to each agent holding a stream on it
as one addressed `workspace.github_event` frame, which the MCP child renders
with the text quoted (`github-event-line.ts`). Pages never receive it.
A push whose line opens `🔀 PR #<n> merged on` the pushed repo also acts on
each task on the board that links that pull request (`github-merge-tasks.ts`):
an `in-progress` task with no open done-when line moves to done through the
ordinary transition gate; a task with an open line, one that links another
pull request no earlier merge note records, or one in any other status, stays
put and gets one status note naming the merge. A close without a merge
does nothing. The address is built from the repo and number, never read from
the text, and the move runs after the subscription and retry checks. Tests:
`github-relay-two-servers.test.ts` (two real servers and a stand-in broker,
restarted), `github-hub-routes.test.ts`, `github-hub.test.ts`,
`github-merge-tasks.test.ts`, `github-relay-units.test.ts`.

**A lead pushes a branch through its board server.** A sandboxed lead,
walled on the Mac or the `lead` user on a project machine, holds no GitHub
credential. It makes a git bundle of its branch and posts it over its
board's own socket to `POST /workspaces/<board>/git/push?repo&branch[&task]`
(`routes/git-push.ts`, a registered feature). `git-push/pusher.ts` judges
it against the board's list in `<dataDir>/git-push.json` (`policy.ts`; no
route writes it), reads upstream's default branch and the branch's tip,
refuses the default branch and any tip that does not descend from upstream's,
and pushes from a work repository made for that push, which borrows only
upstream's objects from a mirror (`run.ts`, `git.ts`). git reads the
credential from a mode-600 file for each call, never its arguments or
environment (`credential.ts`: a Fly secret on a project server, a Keychain
item on the Mac). Unless the repo opts out with `"approval": false`, and on
every repo when the push touches `.github/`, it files a decision item with
`step: 'push'` and pushes only when a person's answer chose Push and that
person is a member of the board. Only the board's
socket may ask; loopback TCP is refused. Tests: `git-push-route.test.ts`, `git-push-approval.test.ts`,
`git-push-units.test.ts`.

**A lead on a project machine reaches GitHub through the Mac's login.** For a
board whose `git-push.json` entry names a `proxy`, a push to a repo not in its
`repos` becomes a job (`git-push/proxy-jobs.ts`) that waits for the Mac, and
`GET /workspaces/<board>/git/fetch` (`routes/git-fetch.ts`) does the same for
reads. `git-relay/` runs on the Mac as a process of its own: it holds one long
poll per project server (`routes/git-proxy-link.ts`, `git-push/proxy-link.ts`),
moves the bundle either way, judges the job against the Mac's own repo list,
and runs git and the pull request calls against the GitHub proxy with that
project's token. The proxy alone holds the login. The Mac answers "needs
approval" where its rules ask for a person; the server files the same review
item as before and, after a Push, offers the job again naming the approved
commit, which is the only one the Mac then sends. A job the relay was handed
and does not name in its next poll is offered again, and the relay remembers
finished pushes by job id (`git-relay/ledger.ts`), so a lost answer does not
push twice. With no poll open the lead gets 503 at once and nothing is queued.
Tests: `git-relay-push.test.ts` and `git-relay-link.test.ts` (a real server,
both real proxies, the relay and a fake GitHub), `git-proxy-link-units.test.ts`,
`git-relay-units.test.ts`, `git-relay-install.test.ts`.

**Incoming Messages** is a section on the landing page that lists the
message threads an inbox reader agent judged worth Bryan's time. It is not a
board feature. `inbox/` holds the store (`rows.json`, with
the message text kept apart in `bodies.json`, both mode 600, soft delete
only), the per-field checks the reader's rows pass, the rank and the
server-drawn section. **Order.** `due.ts` turns a row into a due time: the
reader's `replyBy` counted from `judgedAt` (the first post, a new message, or
a changed answer; a repeat keeps it), or the date the message names, whichever
is earlier, at 18:00 Pacific. `rank.ts` groups by due time against now: due
today or overdue by up to seven days, then tomorrow, then the next seven days
and the longer overdue, then the rest; inside a group by project, goal, known
sender and newest. `layout.ts` folds `fyi` rows, and undated rows a week old,
under "Show N later". A row whose snooze ended counts as due at that moment,
whatever its kind or date, for seven days or until Bryan acts on it or a new
message arrives; its history says so (`snoozeReturn`). Such rows lead the whole
list, the newest return first, because Bryan chose that moment.
**The reader's own order comes first.** Its post may carry `order`, up to 40
thread ids best first, and the store keeps the latest one with its time.
`reader-order.ts` shows those rows in that order, never folded. The due rule
places the rest: one due today or overdue goes above the first placed row that
is not due today, any other goes after the placed rows, and a row back from a
snooze stays above them all. A row's place lapses when a new message arrives
or a later post changes its `replyBy` or `stated`, and the whole order lapses
after 36 hours, so a stopped reader cannot hold the list still.
**An order needs a full read behind it.** `full-read.ts` watches the reader's
`GET /inbox/rows` calls in memory: a full read is every page from offset 0,
each at the `nextOffset` of the one before, with no ten-minute gap, and every
row open at the last page was on one of them; if not, that answer carries
`readAgain`. An order posted more than 30 minutes after the last one is not
used. The one before it stays, the rest of the post is handled as usual, and
the answer says to read every page and post the order again. Each post's
answer to the reader, and the first page of each read, carries `recheckDue`
when no full read has finished since the latest 07:00 or 13:00 Pacific. After
a restart the reader has to read again. Nothing else
about the order or the fold is stored, so a row moves with no post, and
`live.ts` tells open pages when one does (Pacific midnight, a row turning a
week old, or the order lapsing). The front page and the read-back both
call `layoutInbox` over `homeOrder` (`landing.ts`), so they cannot disagree.

`routes/inbox.ts` has three gates that never overlap.
`POST /inbox/rows` is the one write path, open only to the configured
posters, each with its own agent token: the reader, and the agents in
`posterAgentIds` (Job Search posts the recruiter leads it judges worth his
time). The MCP verb for it is `post_inbox_rows` (`mcp/src/tools/inbox.ts`).
`GET /inbox/rows` (`read_inbox_rows`, `inbox/readback.ts`) is the reader's
alone: its open rows in Home's order, what became of rows in the last 14 days,
and the live goals of boards that are neither private nor retired. It never
holds the message text, the sender key or the link. The answer stays under
20,000 bytes, because Claude Code writes a longer tool answer to a file the
reader cannot open. It holds 20 open rows a page (`offset` asks for the next
page), 40 recent rows, and 8 goals on each of the first 12 boards that have a live one; when long
rows would pass the limit, rows come off the end of the list furthest over its
share. A count beside each list says how many were left out.
A post may also dismiss rows as handled elsewhere, by thread id; the move
is a history entry by `agent`, and the row waits in the removed fold for
Bryan to bring back. A post may name the poster's own scheduled run,
and `inbox/run-close.ts` moves it to done through the task store's
transition, the one place this section touches a board. The body read and Bryan's taps need an owner
person proof from the front page's origin. `landing.ts` in the same folder
draws the section only for that proof. The behaviour is
`workspaces-app/src/landing-inbox.ts`, inside the landing bundle. Nothing
here emits an event of its own, so no row reaches an agent's stream; the run
close emits the ordinary `task.transitioned`, with counts and no row text.
Bryan's Send is `inbox/reply.ts`: it checks the words and the nonce,
rebuilds the destination from the row (`reply-target.ts`), and hands it to
the one transport seam (`send-transport.ts`), behind which `send-gmail.ts`
and `send-slack.ts` read their Keychain credentials (`send-keychain.ts`).
`sends.ts` keeps the ledger the nonce and the hourly limit read. The reply
box is `workspaces-app/src/landing-inbox-reply.ts`, and the snooze picker,
the key list behind `?` and the Undo toast are `landing-inbox-modals.ts`
beside it. Bryan's Remove is a tap like snooze: the row goes to `dismissed`
with no reason, and a new message on its thread reopens it.
`workspaces-app/src/standalone-viewport.ts`, in the same bundle, makes iOS
re-measure the viewport after a text field blurs in a home-screen app, because
iOS is reported to leave it at keyboard height.

**The coach** helps the owner with habits he names, in three parts. It is not a
board feature; the one agent it reaches is its own session.
(A) *Goals*: `POST /coach/setup` makes one learning-goals doc
and the session's Coach memory doc on a board of their own (`coach/setup.ts`,
`coach/goals-doc.ts`). The docs are filed on the Coach board and name no
attachment set, so its Library lists them; `library.ts` also treats a set
field holding the board's own id as no set, for docs made before that; the planning interview fills the goals when he taps
Talk. The doc has the coach's name and one section, "What I want to do
better": each top-level bullet or paragraph there is one goal and names its
own trigger. A doc in the older layout, one section of four parts per goal,
still reads, its "Act differently when" joined to each goal. Home carries no coach (the owner: "Coach should not be on home page"); the
card and the goals doc live on the Coach board.
(B) *Observe*: board and doc pages send what he is looking at, and each
paragraph he writes when he pauses, to `/coach/here`
(`workspaces-app/src/coach-card.ts`); the review walk,
which names no board, sends which page it is (`PAGE_PLACES`, which still
accepts `home` from a Home page loaded before the coach left it); `coach/stream.ts` turns that and his
own comment, reply and open rows (through `onActivity` in `activity.ts`)
into one event per thing he does, dropping repeats. The coach's visibility
is the owner's own: every board he can see, local-only, sharing-locked and
shared ones included, minus the boards he turned off from the card ("Coach
off for this board", `POST /coach/boards`), from which `coach/exclusion.ts`
drops everything (the owner, 2026-10-28: "All boards. Team Lead and Coach may
have access to everything I have access to."). A doc on a board he turned off
is off wherever it is viewed, and when the boards holding a doc cannot be read
it counts as off. What reaches the coach from a shared board is only his own
actions there.
(C) *Intervene*: `coach/moment.ts` sends every event, his answers and his
how-readily setting to the coach's Claude Code session, the Coach board's
lead, as addressed frames (`coach/session-feed.ts`). Events are held: the
first opens a 15-minute window, which then goes as one digest
(`coach/digest.ts`: a run of views is a place and its minutes, and what he
wrote, commented or replied keeps its words). Each digest also carries the
plan board's goals in board order with the day the list was last set, marked
possibly stale past eight days, or says there is no current week plan
(`coach/week-plan.ts`). It also lists his Claude Code time per attached session, the repo and its
active minutes, counted from each prompt he typed (the plugin's
UserPromptSubmit hook posts typed-or-not, and a typed prompt's reduced text,
to `routes/prompt-marks.ts`) through the turn notes and injected prompts after
it, each crediting the gap since the session's previous mark, capped, never
for the coach (`coach/session-minutes.ts`). Haiku says each prompt and turn
in a line, 40 marks a call (`coach/summary.ts`); the text stays on the
server. A hook in a session launched with no board posts to the one board
where that session holds a stream (`plugin/hooks/lib/joined-board.ts`), and a
`claude -p` or SDK run counts as nobody typing. A typed prompt opens a window as
a board event does, and so does any mark in his run after it; a mark outside a
run never does. `coach/coverage.ts` counts, per hour, what he sent by source
(desktop, iPad, phone, Remote Control, terminal), what the coach let go and
why, and what the digests carried, for the loopback `GET /coach/coverage`. A quiet stretch sends nothing,
and answers and the setting go at once. With no session holding a stream
the windows wait in `coach/backlog.json` (`coach/backlog.ts`, bounded to 96
windows and 48 hours, across a restart) and go as one digest when its stream
comes back. Past 400 turns in a day it sends
nothing until the next day. The session raises a moment on `POST /coach/moments`, and
`coach/judge.ts` refuses one that does not copy three words in order from the
goal it names, or arrives while another is open. A moment goes to his pages over
`/coach/stream` (`coach/hub.ts`) and follows him: every page he has open
shows it until he answers in any one, which clears it on the rest. That is
the board (task pages included), every doc surface (`doc/doc-coach.ts`,
mounted for markdown, folder files, diffs and code alike), the review walk,
and the host page around a mock or dev server (`coach-page.ts`, its own
`/app/coach.js`, since the sandboxed frame cannot draw it). A page on a
board that is off for the coach shows it too, marked so, and tells the
session nothing. He answers with a thumbs up, or a thumbs down with a few
words of why that reach the session in `coach.answer`. In the session, `mcp/src/coach-line.ts` renders each frame and
`coach_moment` raises a moment; the persona is the plugin's `coaching` skill.
With no session holding a stream only the digests wait for it. `coach/store.ts` keeps it all in `coach/state.json`, mode 600;
`coach/wiring.ts` composes it for `server.ts`. `scripts/coach-eval.ts` plays
the fixture days to a real coach session and scores it.

**How long an item waited to be READ** is two rows on the board's own event
log, and nothing else: `review_item.viewed` when somebody's client first puts
an item on screen, `review_item.answered` when an answer lands on it. Both are
built in `server/src/review-items/analytics.ts` and nowhere else, so
"ids and timestamps only, never the ask and never the answer" is a property of
one function rather than a rule six emit sites remember; they land in
`<dataDir>/workspaces/<ws>.events.jsonl` beside every other board event, and
`workspace-next.ts` strips them from the Activity feed the way it strips ticks.
The browser half is `workspaces-app/src/review-item-seen.ts` — one
`IntersectionObserver` and one per-page ledger shared by the three surfaces
that show an item (the walk card, the task panel's card, a doc thread's card),
so meeting the same ask twice in one page load is one row. Neither adds a
subsystem: the server module joins the review-item family under `routes/`, and
the client module is chrome-free measurement with no UI of its own.
