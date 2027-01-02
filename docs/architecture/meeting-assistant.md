# Meeting assistant

**Goal:** a person opens a doc, presses one button, and talks. Words appear
live in a compact strip while they speak; meeting notes compose themselves
into the doc at the natural pauses in the conversation — and, when there are
none, at least every six seconds. The transcript is
durable; the doc body stays the person's own writing plus the notes section.

Shipped 2026-08-28 (capture PR #408, notes PR #410). This doc is the summary
to read before touching the subsystem — the code's own header comments carry
the fine detail.

**The doc page no longer records** (Bryan, 2026-10-30: "Record Audio has been
replaced by the meeting mode with agent"). A meeting starts from the lead
chat (`lead-chat/lead-chat-meeting.ts`, over `meeting-link.ts`), and its
notes land in the doc the same way. The doc's Record Audio button, its strip,
the start form, the transcript line, the Talk mode and the tidy-up offer were
removed with their modules. Where a section below names one of those modules,
it describes the server half, which is unchanged, and a client that no longer
exists.

## Shape

```mermaid
flowchart LR
  Mic[Browser mic] -->|16kHz PCM16 frames| WS["WS /audio/&lt;docId&gt;"]
  WS --> Relay[MeetingRelay<br/>meeting-protocol.ts]
  Relay -->|audio| Engine[TranscriptionEngine<br/>AssemblyAI Universal Streaming]
  Engine -->|turns| Relay
  Relay -->|transcript frames| WS
  Relay -->|settled turns| Store[MeetingStore<br/>append-only JSONL]
  Relay -->|audio, teed| Raw["Raw record<br/>&lt;docname&gt;-raw-transcript.md<br/>segment-N-mic.pcm · meeting.json"]
  Store -->|at stop| Raw
  Relay -->|every turn| Notes[MeetingNotesSession<br/>pause + cadence composer]
  Notes -->|Yjs write| Doc[Doc "Meeting notes" section]
  Relay -.->|started/stopped only| SSE[Doc SSE channel]
```

- **The audio socket IS the meeting's lifecycle.** Every way the socket can
  end — clean stop, tab close, network drop — ends the meeting exactly once.
  `opening`/`ending` are real states because both ends of a meeting are round
  trips. A SOCKET that ends is no longer a MEETING that ends, though: see
  "Resume on reconnect" below.
- **Nothing word-rate enters the SSE replay buffer.** Microphone transcript
  frames return on the audio socket; only `meeting.started`/`meeting.stopped`
  broadcast to the doc channel. The SSE bus keeps 200 events for reconnect
  replay and a conversation emits that many words in about a minute —
  broadcasting partials would evict every real doc event. The bot path (below)
  has no socket to a browser, so its words DO ride the doc channel — as
  `meeting.transcript` frames through `SseBus.broadcastTransient`, which fans
  out live, buffers nothing and stamps no id, so the replay window and every
  reconnect cursor are untouched.
- **The strip, not the doc.** Desktop: a bar along the bottom of the editor
  pane, reserved as a grid track so it can never cover prose. Mobile
  (≤720px): a stacked panel at the true bottom edge. The transcript never
  enters the doc body (tested); only composed notes do, through the same Yjs
  path every other writer uses.
- **Turns revise in place.** A `transcript` frame carries the WHOLE turn text
  and a `final` flag; a later frame with the same turn number replaces the
  earlier text, which is how a mis-heard word corrects on screen.
- **A capture says who is expected to be in the room, and pays for that.**
  `solo` is the default and the whole of the default: no diarization, no
  surcharge, one voice assumed. `conversation` is asked for, and it is the
  only thing that turns speaker labels on. The choice is made BEFORE the mic
  opens and cannot move while it runs — a streaming session's configuration
  is its connect URL — so the strip's switch is disabled for the length of a
  meeting and says to stop and start. Two ways in: the Board's "Record a
  conversation" button (the press is the only thing that tells a
  server that two people sat down), which carries `mode=conversation` on the
  address beside `huddle=1`; and the strip's own "Detect multiple speakers"
  switch, for a doc already open. `ready` echoes back the mode the SERVER
  opened, so the strip reports the session being billed rather than the one
  it asked for, and the meeting record keeps it because it is what the
  meeting cost.
- **Nothing is announced to the room.** A `conversation` capture used to speak
  a fixed sentence into its own microphone and record which path told the
  room. All of it was removed on 2026-09-01; what stands in its place is one
  line at the head of the transcript panel, addressed to the person recording.
  See "The room is no longer told by us" below.
- **Who said it rides the same frame.** The engine's speaker label (`"A"`,
  `"B"`) travels as `speaker` on each transcript frame; the strip shows it as
  a muted tag at the head of the turn ("Speaker A"), and a tap on the tag
  names that voice for the meeting — every turn with the label updates, the
  strip sends `name_speaker` up the audio socket, the record keeps the name,
  and the notes composer reads it from then on AND the notes already written
  are rewritten to match ("A rename reaches backwards", below). Labels are
  per SESSION: the
  same letter is a different person next meeting, so the name map lives on
  the meeting's index line, never on the doc.

## Resume on reconnect (2026-09-08)

A dropped connection used to end the recording. The mic closed, the strip said
the connection was lost, and pressing Record again opened a meeting with a new
id — so a deploy in the middle of a conversation left two transcript files and
two `## Meeting notes` sections under one conversation, which is precisely the
split PR 824 closed on the server side.

The client now keeps the microphone and asks to be let back into the SAME
meeting: `start` carries `resume: <meetingId>`, and `ready` answers `resumed:
true` when the server took it.

- **What "took it" means.** `MeetingStore.resume` accepts an id this doc's
  index knows AND whose transcript file is still on disk, on a doc nothing
  else is recording. Anything else returns null and the relay opens a NEW
  meeting — never one under the old id, because the transcript is append-only
  and a wrong id cannot be taken back. The strip says so in one sentence and
  keeps recording; that is the documented fallback, not a failure state.
- **Turn numbers continue.** An engine session numbers its turns from zero, and
  a second line for a turn already written is a REVISION in this format — so a
  resumed leg starting at zero would overwrite the meeting's opening words.
  `ActiveMeeting.turnBase` is the highest turn already recorded plus one, and
  the relay adds it to every turn id before the frame, the record and the
  notes pipeline see it. Zero on a fresh meeting, so nothing else changed.
- **Everything named after the meeting comes back with it**: the transcript
  JSONL, `<meetingId>-timing.jsonl`, and `<meetingId>-section.json` — which is
  why the notes land under the section the meeting opened rather than a second
  one (`beginMeeting` clears only the in-memory cache, deliberately).
- **The index gains one line kind**: `{meetingId, resumedAt}`. A resume UNDOES
  the end the shutdown wrote, so the fold sets `endedAt` back to null and the
  later stop line puts it back. `MeetingRecord.resumedAt` is the list of them.
- **The raw companion gets a continuation.** A graceful shutdown flushes the
  meeting's `## Segment N` before the resume happens, and a written segment is
  skipped — so the resumed leg's words would have vanished from the file a
  person reads. `flushRawSegments` takes the leg's first turn number and
  appends `## Segment N (resumed) — <ISO>` holding exactly the turns from
  there. Same segment number, same `.pcm` files (the sink opens with `a`).
- **A BOUNDED few seconds of audio is held across the outage; past the cap it
  is dropped**, and the strip says the half a person can act on — "A long
  outage loses what was said" — rather than the caching policy, because it has
  one line and somebody has just lost their connection. The drop is still the
  rule, and the reason it is the rule has
  not changed: pushing a minute of banked speech into a streaming session
  priced by the second it is open costs real money for words that arrive out
  of time with the ones around them, and the server's own pre-handshake buffer
  stops at a few seconds for the same reason. What changed is that the whole
  measured outage band of the five-reconnect meeting was 3 to 8 seconds, so
  the cap covers it and the cost stays bounded.
  **`AUDIO_HOLD_MS` is 8 seconds** (`meeting-reconnect.ts`, beside the backoff
  it is sized against), and the number has three reasons: it covers that band;
  1+2+4 = 7s is the backoff already waited before the fourth attempt, so the
  cap outlasts the retries that land; and 160 frames of 50ms sits inside the
  server's 256-frame (12.8s) pre-handshake buffer with headroom for the
  handshake, so the replay is never truncated at the far end nor marks the
  ledger untrusted. **`AUDIO_HOLD_FRAMES` is that 160, and it is the SHARED
  budget however many captures fill it** — eight seconds of one, four of two.
  A mic+system meeting forwards both captures through the one `onFrame`
  (`meeting-capture-set.ts`), so an age-only cap banked ~320 frames and
  overran the far end's 256; what that buffer drops on overflow is the NEWEST
  frames — the seam the hold exists to keep — while the start frame went on
  claiming the whole `heldMs`, so the server shortened the gap over audio it
  had thrown away. A record that understates a loss is the thing this change
  exists to fix, so the hold cannot be what causes one. `heldMs` stays honest
  under either bound because it is measured from the oldest frame still held,
  never from the cap. The hold is a ring trimmed by age and by count on every
  push, flushed on the resuming socket's `open` — BEFORE `ready`, so the server's in-order
  pre-handshake buffer keeps the replayed frames ahead of any live one. It is
  READ rather than emptied there, and only a `ready` empties it: the resuming
  socket can still die during its handshake, and an `already_recording`
  refusal mid-resume is RETRIED rather than reported (the bullet below), so a
  hold emptied on `open` would leave the retry with nothing to replay. Frames
  spoken between `open` and `ready` are banked as well as sent for the same
  reason. The cost is that a server which recorded them and then died before
  answering hears a second or two twice; the alternative is hearing it never.
- **The resuming `start` frame carries `heldMs`**, and the server subtracts it
  from the outage before writing the gap. So a reconnect inside the cap
  records NO gap — nothing was lost — and one past it records only the head
  that really was. `parseHeldMs` (`core/meeting-parse.ts`) takes it only
  alongside `resume`, rounds it, refuses anything non-finite or non-positive,
  and clamps it at 120s, which is the reconnect window itself.
- **A reconnect writes the stretch it lost into the record, on every stream.**
  The gap machinery was fed only by the client's `stream_state` frames — the
  one report a browser that cannot reach the server is unable to send — so
  every outage in that meeting went unrecorded. `MeetingStore.resume` now
  derives it instead: the previous leg's `endedAt` to this leg's `resumedAt`,
  minus `heldMs`, written as the usual two append-only index lines per stream
  with `gapReason: 'reconnect'`. A `bot` source writes none (there is no local
  capture to lose). `flushRawSegments` sorts a reconnect gap into the leg it
  belongs to rather than treating it as a gap CARRIED across the resume,
  which is what a `stream_state` gap still open at the drop is. Each
  continuation block owns exactly the outage that OPENED it — bounded below by
  the resume before this one, because a meeting that reconnects five times
  holds five reconnect gaps by the end and every one of them opens before the
  latest resume. **That `endedAt` is the socket's close instant, not the
  clock at the end of teardown**: `onClose` stamps it and carries it through
  `stop` into the record, because closing the engine session and flushing the
  notes are both awaited first and the browser has had nowhere to send audio
  since the close. Measured from the stamp instead, a five-second teardown
  understates every gap by five seconds — and with the hold replaying the
  tail, a teardown as long as the cap erases the gap altogether.
- **The backoff is 1s, 2s, 4s, 8s, then 15s, giving up after two minutes**
  (`meeting-reconnect.ts`, which holds the policy and nothing else). An
  `already_recording` refusal DURING a resume is retried rather than reported:
  the dropped socket's teardown flushes an engine session and can still hold
  the doc's lock for a moment. Past the window the strip lands exactly where it
  used to — "The connection to the meeting was lost", mic released.

### A meeting that outlives its page: the lead chat (2026-10-29)

The lead chat's Start a meeting runs this same recording from whatever page
of the board is open, and the page is expected to change under it. The board
holds the meeting (`lead-chat/meeting.ts`): its notes doc, the browser tab that
holds the microphone, the people in it and the lines said. The socket, the
held-audio bank and the backoff above are `meeting-link.ts`, lifted out of the
strip so both drive one copy.

- **A page move is a resume.** Leaving a page closes its socket without a
  `stop`; the next page of the same tab reads the meeting, sees its own
  recorder token (per tab, in session storage) and connects with `resume:
  <meetingId>`. Measured in headless Chrome over five moves each: the engine
  heard no audio for 98–351ms per move at 1180x820 and 100–268ms at 430x932
  (`lead-chat-meeting-browser.test.ts` prints the figures). The new page's
  bank starts empty, so that stretch of speech is lost, not held.
- **iPad Safari needs a tap per move.** An audio context there starts only
  inside a gesture; a resumed page whose context is still suspended after
  1.5s shows "Tap to keep recording", and any tap on the page starts it.
  Chrome needs none.
- **Starting a meeting opens its notes doc.** The page that pressed Start
  goes to the doc the notes land in once the socket's first `ready` says the
  recording runs there, so a picked doc that hands the notes to one of their
  own opens the right doc. From a doc page that is the router's in-place move
  and the recording runs on; from the board or Home it is a full page load, so
  it resumes like any page move. "No notes" stays put. The wizard starts on
  the doc this board's last meeting was started with on this device (local
  storage, per board), then this page's doc, then the newest.
- **"No notes" is `notes: false` on `start`.** The relay opens no notes
  pipeline and no handoff; the transcript is still kept, in a doc of its own.

### The board's lead speaks into the meeting only when asked (2026-11-04)

A running meeting takes notes on its own. What the room says goes to the
meeting's notes and to every page showing the meeting. It is not sent to the
lead, and the lead is not told that a meeting started. In a microphone meeting,
a line from a request that proves the owner still reaches the lead as a
lead-chat message when it opens with a wake word: "Lead," or "Team Lead,"
(or with a colon), "Claude" or "lead agent" with or without a comma, or the
lead's own display name followed by a comma, a colon, "please", or "can",
"could", "would" or "will" before "you" (`addressesLead`,
`core/src/lead-address.ts`). "Claude Code …" and "Harborlight Lead will be
out Friday" do not count, nor does a mention mid-sentence. That is how the
room asks the lead something. Before 8 Dec "Team Lead," and the lead's own
name were not wake words, so in the 4 Nov meeting two asks to Team Lead by
name reached nobody.

**Who carries out a named ask.** The note-taker hears every line, named or
not, and writes it down as a point. While only one voice has been heard (the
note-taker's own test of a solo meeting, read off the speaker labels the
page posts), one kind of request is the note-taker's alone: a clause about
the notes themselves ("Claude, add a heading called Risks", "Harborlight
Lead, write the survey point as a decision": the address is any name a comma
follows, or a wake word above). The note-taker carries it out and keeps it
out of the notes. The line route sends the lead the rest of the turn, or
nothing when that clause was all of it: "Claude, add a heading called Risks,
and file a task for the fence" sends the lead "file a task for the fence."
(`leadPartOf`, `notes-solo-asks.ts`, which splits and judges clauses for both
sides). Once two voices are heard, every named ask goes to the lead whole.
Proof: `meeting-named-ask.test.ts` (the real server, the lead's answer
joining the meeting, both halves of a mixed turn) and the solo case in
`notes-huddle-replay.test.ts`.

**The lead feed is off since 4 Nov, pending the meeting redesign.**
`CW_MEETING_LEAD_FEED=1` (or the `meetingLeadFeed` server option) turns it back
on, and the meeting then sends the lead what the section below describes.
From 2026-10-31 (PR 1465) it ran by default, and Bryan's first meetings with
it were "a giant mess". The lead took a turn every second or two and spoke
into the room without being asked.

### With the feed on: the board's lead sits in the meeting (`lead-chat/meeting-feed.ts`)

The board's lead hears the meeting while it happens and can say one line into
it. Only the lead: no other session on the board is woken by the room.

- **Start, then the room's lines.** `start` sends the lead one
  `voice.meeting_started` (buffered, so a reconnect replays it), naming the
  notes doc and how to speak. Each settled line then goes to the lead in a
  `voice.meeting_heard`, batched over `LEAD_MEETING_BATCH_MS` (1s) so a
  stretch of talk wakes the lead at most once per second.
  `end` flushes what is held. Lines are addressed and transient: they reach
  the lead's own stream, never a page, and are not kept in the replay buffer,
  where they would push out frames that matter more.
- **Who is sent it.** A lead that takes the seat mid-meeting, under an id the
  meeting has not greeted, gets a start of its own before its first batch. A
  lead that restarts under the same id is not greeted again: it learns of the
  meeting only if its stream replays the buffered start, which a long meeting
  may have pushed out of the board's 200-event replay buffer. A lead whose
  session reported a plugin older than 0.1.347 (`LEAD_MEETING_SINCE`), or
  none, is sent neither event: its MCP has no wording for them and would wake
  on an empty line once per batch for the whole meeting.
- **What is left out.** A line with a wake word already reached the lead as a
  request and is not sent twice; the lead's own lines are not fed back; with
  no lead on the board nothing is sent.
- **Two gaps, left open.** A later correction of a turn (the transcriber
  revising what it settled) never reaches the lead: only a turn's first
  version is fed. And a turn resent after its batch has gone (a page
  reconnecting) is not fed again, because the meeting already holds it, but
  one the meeting had dropped past its 200-line window would be. Feeding
  corrections is out of scope here.
- **The words are data.** Anyone in the room can speak, and a bot meeting
  carries every guest on the call, so the MCP child renders the lines inside
  an untrusted quote (`meeting-feed-line.ts`). Both events ride the `voice.`
  family because `channel-gate.ts` drops every `meeting.*` event.

### Either way: the lead speaking

- **Starting is one call too.** `start_meeting(workspaceId, docId? | title?)`
  starts the lead chat's meeting when the owner asks for one by voice. It
  records from the owner's attended tab on the board, which announces a
  recorder token in presence; that tab opens the chat and picks the
  recording up. With no `docId` the tool asks the route's `check` first and
  only then mints the notes doc, so a refused start leaves no empty doc.
  The rest is [voice-and-chat.md](voice-and-chat.md).
- **Speaking is one call.** `say_in_meeting(workspaceId, text)` posts to
  `POST /workspaces/<id>/lead-chat/meeting/say` with the session's agent
  token. The route takes the board's lead only (the token must speak for the
  id, and a tokenless call is refused even while the server's
  `requireAgentToken` rollout is off, because no tokenless client ever
  called this route) and refuses with
  409 when no meeting runs. The line joins the meeting at a fractional turn
  after the last one (`leadLineTurn`), marked `lead: true`, so every page
  shows it. Each lead line halves the gap before the room's next turn, so
  after ten in a row the route answers 409 `room-first` until somebody in the
  room speaks; without the stop, about fifty would round onto the room's turn
  and replace its line.
- **The line waits for the speaker to finish the thought**
  (`lead-chat/lead-line-holds.ts`, one `LeadLineHold` per meeting). The
  route holds the call while the hold listens to the room through the
  meeting's own transcript (`MeetingEars`). After 1.2s of quiet (3s after
  words that stop mid-sentence) it asks Haiku once "is this thought
  finished?" (`spoken-reply/thought-finished.ts`). Words heard during the
  call, or in the 400ms after it was asked, put the line back on hold. A
  question to the room ("Any questions?") skips the call, and so does a
  line answering a "Lead, …" ask. A judge that keeps saying "unfinished"
  is overruled after 4s of quiet. A line still held after 20s is dropped,
  and the lead is told (`said:false`, `lapsed`). `CW_MEETING_LEAD_HOLD`
  picks `judge` (the default with a Haiku key), `gate` (the tap path's
  pause gate alone) or `off`. On 120 invented held-out requests the judge
  started 11 lines mid-thought against the gate's 78, at a 1.98s median
  wait (`scripts/lead-hold-replay.ts`, which names every arm).
- **Only a microphone meeting's recording tab plays it.** That tab asks for
  the line voiced (`voice` on the meeting route, PCM16 from the planning
  voice's engine) and plays it (`lead-chat-meeting-voice.ts`). A watching tab
  only shows it. A Mac-audio meeting only shows it too: that recording takes
  what the machine plays with echo cancellation off, so the lead's voice
  would come straight back as the room's. A bot meeting has no room on this
  side.
- **The echo is dropped on the server.** The microphone's echo cancellation
  reduces the lead's voice in the transcript and does not remove it. In a
  microphone meeting, the only kind that plays the line, a room line said
  within 30s of a lead line (`echoOfLead`, `LEAD_ECHO_MS`) is neither shown
  nor fed to the lead when its words equal that line, or are a run of its
  whole words at least 12 characters long and at least 60% of its word
  count. The second test keeps a reply that picks up a few of the lead's
  words: "The slipway pricing" after "Who is the slipway pricing for?" is
  three words of six, and stays.
- **Held to rare.** The start line (sent only with the feed on) tells the
  lead to speak rarely and in one short sentence.
- **Cost.** The batch window caps wakes at one a second, but a room settles a
  turn every few seconds, so a lead is woken about once per settled turn:
  several hundred times in an hour of steady talk.

Proofs: `lead-meeting-feed.test.ts` (the batch window on an injected clock,
the mid-meeting start, the old-plugin lead), `lead-meeting-echo.test.ts`
(`echoOfLead`, the ten-line stop), `lead-in-meeting.test.ts` (the real
server, start then lines in order, the echo dropped, the say route's
refusals), `lead-say-auth.test.ts` (the token required),
`lead-chat-meeting-lead-voice.test.ts` (which tab plays), `lead-in-meeting-browser.test.ts` (one tool call through the
MCP, the line shown on two tabs and played on the recording one, at 1180x820
and 430x932).

### Why a meeting socket closed (2026-09-15)

A meeting that dropped its socket five times left nothing in the server log
saying why any of them closed — the `[meeting] ended` line named `endedBy` only
for the paths the server chose itself, and a socket that simply went away was
indistinguishable from a person pressing Stop. Every close now says its cause
in one greppable word.

- **`onClose` is the one place that decides**, and it always runs: the relay
  logs `[meeting] socket closed doc=… meeting=… cause=… code=… recording=…
  audioBytes=…` before it ends the meeting, so a close that ends nothing (a
  socket that never got past the handshake) still leaves a line.
- **The cause is the server's own intent where it had one** — `client-stop` for
  a stop frame, `silence` for the no-content timeout — **and the close code's
  name otherwise**: `clean-close`, `tab-closed`, `protocol-error`,
  `unsupported`, `no-status`, `network-drop`, `policy`, `too-big`,
  `extension-failed`, `server-error`, `server-restart`, `try-again`,
  `tls-failed`, `unknown` for no code at all, and `code-<n>` for anything else,
  so a vocabulary gap degrades to a number rather than to silence. The table is
  `meetingCloseCause` in `meeting-protocol.ts`.
- **`conn.endedCause` is cleared when a connection reopens**, because one
  socket can carry a stop and then a fresh `start`; without the reset the
  second meeting's drop would be logged as somebody pressing Stop.
- **A close `reason` string is scrubbed through `engineErrorForLog`** before it
  reaches the log: it is attacker- or vendor-supplied text.

### What a reconnect resets in the note-taker — measured, 2026-09-15

A reconnect keeps the meeting but NOT the notes session: the dropped socket
took its `beginNotesSession` with it, and the resuming socket opens a new one,
so `onSessionStart` runs again in full. The answer, so nobody has to ask twice
(`meeting-reconnect-notes-context.test.ts` holds every number here):

- **Kept: the section.** The heading memory is keyed by doc AND meeting id and
  backed by `<meetingId>-section.json`, so the resuming leg adopts the section
  the dropped one opened. Take the file store away and it opens a SECOND, empty
  `## Meeting notes` — which is what makes the store load-bearing rather than
  an optimisation, and why the measurement runs with a data dir.
- **Kept: the doc.** Nothing written is lost, and `carry` is flushed by the
  previous leg's `end()`, so an uncomposed turn is not stranded.
- **Reset: tick numbering.** The resuming leg's first tick is tick 1 again.
- **Reset: the transcript window.** That tick carries only what was said after
  the socket came back; the previous leg's speech is not re-offered and nothing
  in the input marks the seam. The per-leg state that goes with it —
  `priorRaw`, the offered-suggestion set, `lastTickNo`, the speaker `names`
  map, the idea/coverage ledger, the tick cadence — starts again too.
- **Kept, since 2026-10-28: authorship of the meeting's own notes.**
  `onSessionStart` still calls `releaseNotesAuthorship`, but passes the blocks
  this same meeting id wrote on earlier legs (`written.read(ids)`) as `keep`.
  Until then every reconnect turned the minutes written so far into a person's
  lines: revisions became suggestions or `not-yours` refusals, and every topic
  read as the doc's own and was opened again. Replayed over four recorded
  meetings, topics headed twice tracked the reconnect count, 0 with one leg
  and 20 with twenty-one. A DIFFERENT recording on the doc still releases
  everything, which is what stops meeting two deleting meeting one's bullets
  (`notes-second-meeting.test.ts`).
- **Held, since 2026-09-16: the meeting's quality item.** The at-stop quality
  pass runs at every leg's stop, because `end()` is what runs it — so a
  reconnecting meeting used to put a "the notes came out badly" item in front
  of Bryan while he was still in the room, and file a SECOND one at the next
  leg's stop. The pass no longer files: it hands its reading to
  `notes-quality-filing.ts`, and the socket layer calls `onLegEnded` once the
  record is stopped, which is the first moment anything knows how the leg
  ended. A leg that ended the way a person ends a meeting (Stop, the silence
  deadline, the tab closing) files at once; a leg that ended the way a network
  ends one holds the reading for two minutes — the browser's own
  `RECONNECT_WINDOW_MS` — and a resume inside that window cancels the hold and
  throws the reading away, because the next stop reads the whole meeting's
  notes. One meeting therefore files at most one item, after it is over, and a
  later reading REVISES those words through `reviseReviewItem` (or
  `reviseCommentReview`, for a doc no row links) rather than raising a second
  ask. A refused revision leaves the standing item alone; it never becomes a
  second filing. `notes-quality-timing.test.ts` drives it, and carries the
  base policy as a live control.
- **And withdrawn, since 2026-09-17, when the claim stops being true.** A flag
  that cleared used to be invisible: only FLAGGED readings reached the filer,
  so the leg where a flag disappeared reached nothing and the item filed at a
  bad leg went on claiming a meeting had come out badly after the meeting had
  read clean. Measured over 200 seeded runs of a six-leg meeting, the
  uncovered share straddles its own 50% bar between legs (one run: 45, 50, 48,
  50, 49, 47), so a flag appearing and disappearing mid-meeting is the
  ordinary case rather than a corner. Now every reading reaches the filer,
  clean or not, and a clean one on a meeting that HAS an item withdraws it —
  `withdrawReviewItem`, or `withdrawCommentReview` for a doc no row links. A
  clean reading on a meeting with no item does nothing at all. The withdrawal
  is held exactly as the filing is: decided at commit, on the meeting's LAST
  reading, never at the moment a flag clears — a clean leg can be followed by
  another bad one, and withdrawing mid-grace would take the item off the queue
  and put it back. So a meeting that ends clean withdraws once and a meeting
  that ends badly never withdraws at all. A refused withdrawal (an item
  somebody already answered) leaves the item standing and addressable; a
  successful one drops the memory, so a meeting that goes wrong again files a
  fresh item rather than revising a retired one.

## A voice keeps its name across every session of a doc (2026-09-16)

A diarization label belongs to an ENGINE SESSION: every session hands out "A"
again, and a meeting now opens several — a reconnect, a stop and a restart, a
two-stream capture, the three-hour chain. The name a person types belongs to
the PEOPLE, and it used to be stored per meeting, so it covered exactly one
leg. Measured on a two-person meeting of 15 September: four labels, two of
them never named, and 87 of 140 attributed bullets pointing at a single
nameless voice holding 63% of the words.

- **The name map is the DOC's.** `docSpeakerNames` folds every `{meetingId,
  speakers}` line of a doc's index in WRITE order, last word winning — write
  order rather than meeting order so a rename addressed to a meeting that has
  already ended is not overwritten by an older line of a newer meeting.
- **A meeting opens knowing it.** `MeetingStore.open` carries those names into
  every meeting, fresh or resumed, and `ActiveMeeting.speakerNames` is what the
  relay reads: `ready` carries it to the strip, and `beginNotesSession` is
  seeded with it so the first bullet of a new leg reads the name rather than
  "Speaker A".
- **A carried name is written down only when that voice speaks.** Seeding the
  record at start would make it claim a cast the meeting never heard, and the
  reassign roster is read off exactly that field. So `recordTurn` appends the
  one `speakers` line the first time a carried label settles a turn — the same
  append-only form a person's own naming takes.
- **The strip no longer believes the cast dies with the meeting.** It still
  empties its map when a meeting starts, because it cannot know on its own
  that the new session's "A" is the same room; the server can, and refills it
  on `ready` (and again after a refused resume, which clears the map a second
  time).
- **It is a carry, not a claim about acoustics.** Nothing here hears that a new
  session's "A" is the same throat as the last one's. What settles the default
  is which way the two errors fall: a carried name that is wrong is one a
  person can see and retype, and an uncarried name is a transcript nobody can
  trace at all.
- **What this does NOT fix: a split INSIDE one leg.** A tuning-aware client's
  Advanced Options default the speaker cap to UNCAPPED (Bryan's approved mock,
  round 1 — `maxSpeakersFromTuning`), so the legacy `DEFAULT_ROOM_SPEAKERS = 2`
  no longer applies to captures started from that panel, and an unbounded
  diarizer on one far-field microphone is free to answer a change of posture
  with a new letter. That is a product default and moving it is the owner's
  call; the carry above cannot name a label the engine invented mid-leg.
- **How a run is scored.** `bun run meeting:rerun` reports "Bullets on an
  unnamed voice" beside its other measures, with the labels named
  (`unnamedVoiceBullets`, `scripts/rerun-meeting-report.ts`). By hand:
  `grep -oE '\[@(Room |Remote )?Speaker [^]]*\]' <notes.md> | sort | uniq -c`.
- **What the carry can reach, counted with no model call.**
  `bun scripts/speaker-carry-audit.ts --data-dir <dir> --doc <docId>` folds a
  stored index two ways, per meeting and doc-wide. For each fold it reports
  the turns and WORDS spoken by voices left without a name. It counts turns
  and words, not bullets, so it does not replace the 87-of-140 line: counting
  bullets again needs the note-taker, and that needs quota. On the 15
  September meeting it reads 4 labels, 355 turns and 5,890 words. 64.5% of
  the words are nameless under BOTH folds, and one label alone holds 62.7%,
  which matches the 63% above by a separate route. The folds agree because
  the carry only copies a name typed for a label onto that label in the doc's
  other legs. A label nobody named in any leg has no name to copy. So while
  this audit shows the two folds agreeing, a flat bullet count after a replay
  means a name is missing, not that the fix failed. Two limits: turns with no
  label count toward total words but never as nameless, and a meeting recorded
  after the carry shipped already has carried names in its own record, so its
  per-meeting column is no longer a "before".

## A recording with nothing in it ends itself (2026-09-12)

A meeting used to run until somebody noticed it. The socket is the meeting, the
engine is billed by the second that socket is open, and a person who walks away
from a doc leaves a microphone recording an empty room for as long as the tab
lives. Bryan's rule: *the only reason for a running timer is to notice a
meeting with no content, so time the recording out.*

- **Fifteen minutes with no SETTLED turn**, counted from the moment the meeting
  goes live and started again by every settled turn. The window and its
  environment override are `meeting-silence.ts`, the same shape
  `doc-store-timings.ts` uses — resolved once at load, and only able to
  shorten, so no deployment can make a microphone outlive the rule.
- **Settled turns, not audio.** Frames arrive from a silent room exactly as
  they arrive from a busy one — a dead capture delivers digital silence and a
  live one delivers the air — so audio is no evidence that anything was said.
  A partial does not count either: it is the engine still revising, and noise
  produces them for as long as it is noisy.
- **It stops down the same path a person's Stop takes.** `MeetingRelay.stop`
  with a reason: the engine session closes (which flushes the turn in
  progress), the notes session ends into the doc, the record is stopped, and
  `meeting.stopped` broadcasts. Nothing about the teardown is special-cased,
  so nothing about it can be missed.
- **Two places say why.** The record's `endedBy: 'silence'` — otherwise a
  meeting with two turns in it and one somebody left running read identically
  — and the `stopped` frame's `reason`, which the strip turns into one
  sentence on an idle line (`MEETING_SILENCE_NOTE`). The sentence outlives the
  meeting on purpose: the person it is for is the one who was not watching. A
  tap dismisses it; the next Record replaces it, and that next press opens an
  ordinary new meeting with its own segment.
- **The timer is injectable** (`MeetingRelayDeps.schedule`), which is what lets
  `meeting-silence.test.ts` walk a fake clock through twenty-nine minutes
  without sleeping or shrinking the window it is testing.

## Engine choice

Criteria (owner, 2026-08-27): latency first, accuracy second, cost/privacy
deferred; the word-ticker UX requires word-level streaming.

| Engine | WER | Word latency | Words | $/hr |
|---|---|---|---|---|
| **AssemblyAI Universal Streaming** (chosen) | 8.6% | ~300ms | immutable, word-level | 0.15 |
| Soniox U-3.5 Pro | 4.1–6.3% | ~150ms | phrase bursts | 0.45 |
| Deepgram | 15.6% | <300ms | mutable, word-level | 0.46 |
| OpenAI Realtime | unbenchmarked | — | phrase | ~1.02 |
| whisper.cpp (local) | ~7.4% | 1–2s chunks | chunk | 0 |

Only AssemblyAI and Deepgram do sub-300ms word-level; Deepgram carries ~2x
the errors. The engine sits behind the `TranscriptionEngine` interface
(`packages/server/src/transcribe.ts`) so a later switch is a new adapter,
not a rework.

**The engine is not asked for at start** (Urgent-fixes ticket, 2026-09-02).
A `start` frame naming no engine opens the server's default (the first
configured, `/api/meeting-engines` lists them default-first), and the
start chooser no longer shows a picker for any source. The one place an
engine is chosen is the address — `?engine=soniox`, a preference read on
every visit and kept across the one-shot huddle flags (`huddle-entry.ts`) —
which is how a side-by-side trial is still run. The bot path streams the
vendor's raw audio into these same engines (see below), so the preference
applies there too; it was never the vendor's transcript. Advanced Options
stays, keyed on whichever engine will open.

**The Mac's own audio comes through Chrome** (Bryan, 2026-09-07: "through
Chrome", not a helper app). The chooser's third source, "This Mac's audio",
is `getDisplayMedia` with `systemAudio: 'include'` — Chrome 141+ on macOS
14.2+ puts an audio box in its share picker and hands the page an audio
track beside the screen it insists on; the screen is stopped at once
(`meeting-source.ts`). From there it is the microphone path unchanged: the
same pump, frames and socket, and the `start` frame carries `source:
'system'` only so the raw record can say where the sound came from
(`MeetingSource` gains the value beside `mic` and `bot`). A browser with no
picker is not offered the card; a picker closed with the box unticked is
refused in the strip's words. Chrome-only by nature, so never the iPad.

**Endpointing: one measured default, on the default engine** (2026-09-05).
The adapters otherwise send no turn-detection tuning at all, on the principle
that a default we never send is a default we can never get wrong. The single
exception is Soniox's `endpoint_latency_adjustment_level`, which the adapter
sends as **2** rather than the vendor's 0
(`DEFAULT_ENDPOINT_LATENCY_ADJUSTMENT`). Measured with
`scripts/endpoint-latency-check.ts --engine soniox --fixture trailing`, 15
turns per rung on a built fixture of mid-thought stops:

| level | speech end → settled turn, p50 | p90 | word recall |
|---|---|---|---|
| 0 (vendor default) | 485 ms | 503 ms | 100% |
| 1 | 302 ms | — | 100% |
| **2 (sent)** | **211 ms** | 508 ms | 100% |
| 3 | 2508 ms | 2703 ms | 100%, with stray punctuation |

Level 3 is not a further step in the same direction — it is five times slower
and mangles the text — which is why the ladder was walked rather than jumped.
A person who moves the control still wins: the sanitized tuning is spread
after the fixed fields.

**And this is a small share of the wait.** `scripts/notes-latency-check.ts`
puts the median speech → note-written wait at 9.2s before the endpointing
change and 8.9s after. Endpoint detection was 5% of that wait and is now 2%;
the rest is the notes clocks, and moving them is what the 2026-09-08 latency
work did — see "Three clocks fire a tick" below for the endpoint window that
replaced most of the four-second quiet wait, and for the ceiling that now
arms on a word.

**Speaker labels** (added 2026-08-29): `speaker_labels=true` on the same
streaming URL — supported on every streaming model, **+$0.12/hr** on top of
the $0.15 base (docs: streaming/label-speakers-and-separate-channels for the
parameter, assemblyai.com/pricing for both figures, re-checked 2026-08-30).
**Sent only for a `conversation` capture** (2026-08-30, owner: *"assume by
default that Bryan is alone"*): the parameter is absent — not `false` — on a
solo session, because an unpriced session is one that never asked.

**And capped.** `max_speakers` (1–10) rides beside it as a hard cap on how
many labels the session may ever hand out; past it, extra speakers merge into
the closest existing label (same doc page, read 2026-08-30). Absent, the count
is UNBOUNDED, and an unbounded diarizer in a room where two people share one
far-field microphone is free to answer a change of posture with a new letter.
The room's size is the browser's to know — nothing on the server can hear the
room — so it rides the `start` frame as `speakers`, clamped rather than
refused (an out-of-range value makes the engine refuse the whole session,
which reads as "transcription is broken"), and defaults to **2**. The docs
suggest a little headroom above the expected count; we do not take it,
because the failures are not symmetrical: a third voice merged into the
closest label costs one misattributed turn, an invented Speaker C costs the
reader their belief in the labels. `?speakers=3` on the doc address is how a
room that really holds three says so. A solo capture sends neither parameter.

That default is now only for a page too old to send `tuning`. The lead chat
sent none, so until December 2026 every recording it made was held to two
voices; it sends an empty one now. With no cap set by hand, `meeting-room.ts`
takes the number of people on the calendar event tied to the meeting, plus
one, up to 10. With no such event the session is uncapped. The "People" in the
board's key-terms file never set it: two names there would merge the voices of
a six-person call.

**The board's key terms** go with it. A board doc titled "Key terms"
(`board-key-terms.ts`) is the default `keyterms_prompt` of every recording on
the board, by microphone or by Recall bot: at most 100 terms, people first,
each cut to the 50 characters the engine reads. Terms typed in Advanced
Options replace the list whole. It is read when a recording starts. Only a doc
attached to the board is found: a `key-terms.md` in a mounted folder counts
once somebody has opened it there, and not before.

**A meeting is a CHAIN of sessions, because a session ends at three hours.**
AssemblyAI closes one with code 3008 ("Session Expired: Maximum session
duration exceeded") and bills the full three hours
(streaming/common-session-errors-and-closures and the streaming API
reference, read 2026-08-30). There is no idle limit alongside it —
`inactivity_timeout` is optional and this adapter does not send one — so a
long QUIET session was never the risk; the wall was, and a solo working
session reaches it. A minute before the `expires_at` the engine gave in
`Begin`, the adapter opens the next session, waits for its `Begin`, moves
the audio across, and only then terminates the old one, whose flush still
delivers the sentence it was mid-way through. Two things it has to get
right, both tested: turn ids CONTINUE across the join, and a retired session
is TERMINATED rather than dropped (a socket merely closed leaves the session
open on their side, billed to the cap). Ids are the adapter's own, allocated
the first time a leg emits a given `turn_order` and then remembered per leg
— a fresh session counts from zero, and downstream a turn id is the identity
a transcript revises in place and the key the record is written under, so
the two legs must never name the same id. Allocating on first emission is
what makes that safe during the overlap: the old leg can still open a turn
while the new one is already carrying audio, and a base fixed at rollover
time would hand both of them the same number.
The two sockets overlap for one handshake and both are billed for it; that
is the price of not cutting a meeting in half at hour three.

**What a meeting costs.** Streaming is billed on the seconds the SOCKET IS
OPEN, not on the audio sent — silence in the room costs the same as speech,
and the meeting's length is the bill.

| | per hour | **per meeting-minute** |
|---|---|---|
| Universal-Streaming English (a `solo` capture) | $0.15 | $0.0025 |
| + speaker labels (a `conversation` capture) | $0.27 | **$0.0045** |

So labels add **$0.002 per meeting-minute** — $0.12 on a one-hour meeting,
against $0.15 the meeting already cost. Roughly a 1.8x transcription bill for
knowing who spoke, which is why the room has to be claimed rather than
assumed. The notes composer and task capture are separate Haiku
calls and are not in these numbers.

**And the model half, which the transcription table above does not cover.**
Every Claude call a tick makes — the compose, and the task-capture pass when
a caller wires one — records the `usage` block the API answered with,
beside that tick's timing row. The stop sums them through `notes-spend.ts`,
states the meeting's own dollars and dollars-per-hour in its `[meeting-notes]`
line split compose-versus-capture, and files the meeting's cost into
`notes-cost-store.ts`. The chooser's per-hour figure is then that rolling
measurement rather than a number typed out of an eval, and a note-taker with
no finished meeting behind it says so by marking its figure an estimate. The
capture pass used to throw its `usage` away, which is why the figure a person
read was a fraction of the bill.

Each
`Turn` carries `speaker_label`; turns under ~1s of audio carry a placeholder
(`PENDING`/`UNKNOWN`) the engine adapter maps to "no speaker". A
`SpeakerRevision` arrives before `Termination` naming turns the whole-session
pass relabelled; the adapter re-emits those through `onTurn` as settled turns
with retained text, so the relay needs no second channel. A turn still
waiting on the pause tick takes the new label; a turn whose words are
ALREADY in the doc is a correction, and reaches them — see "A late
correction lands on the mentions it can prove" below. A person RENAMING a
voice reaches them too, by a different route: through the tag rewrite and
the text sweep; see "A rename reaches backwards". The revision
can also take a label away (a
placeholder is "no speaker"), which the record writes as an explicit
`speaker: null` relabel line — an absent field would read as "says nothing
about the speaker" and leave an attribution the strip had already dropped.

**What the room's microphone does to all this.** Echo cancellation, noise
suppression and automatic gain control are tuned for one near-field talker:
AGC renormalises level continuously and noise suppression gates the quieter
part of the spectrum, so both act on exactly the cues — relative loudness,
timbre, near talker against far — a diarizer uses to tell two voices apart.
They are now one config, `ROOM_AUDIO_DEFAULT` in `meeting-audio.ts`, applied
only to a `conversation` (solo capture is untouched) and overridable from the
address: `?mic=ec1-ns0-agc0`, alongside `?speakers=N`. Both are facts about
the ROOM rather than one-shot gestures, so unlike `huddle=1` and `mode=` they
survive the reload.

**The default turns gain control off, and the number is why.** Scoring is
`scripts/room-labels-check.ts`, which scores a run against the script that was
actually read and prints its scoring settings beside every figure — a
diarization accuracy number moves by tens of points on those settings alone,
so one without them is not a number. Four ways in: `--doc <docId>` scores a
meeting already in the append-only record (no key, no cost, no audio needed);
`--audio` sends a file through the real engine; `--synthetic` builds a
two-voice fixture with `say` and ffmpeg — two distances, a shared reverb tail,
overlapping turns; and `--ami` scores an excerpt of a real meeting. `--mock`
runs the whole path with no key and no bill, and measures nothing.

`--ami` is what made the microphone matrix possible at all. The browser
applies these processors BEFORE the audio exists and this server keeps no
audio, so no recording of ours can be re-scored under other settings — the
matrix would have cost one recording per combination from a person. The AMI
Meeting Corpus (CC BY 4.0) publishes unprocessed far-field audio, and its
`Array1-01` channel is a SINGLE element of the array on the table: one
microphone, people around it, which is this subsystem's case. So the
processors can be approximated on top of it offline and the same seconds
scored under each. The excerpt is range-fetched into a cache outside the repo
— the channel is already 16 kHz mono PCM16, the meeting wire's own format, so
a byte offset is a time offset and 4.8 MB arrives instead of 40 MB.

Measured 2026-08-31, ES2002a, 120-second windows, through the real engine with
`max_speakers` set to the number of people in the window. The figure is
**reference words both transcribed AND attributed to the person who said
them, over every word said in the window** — the only one on the card that
does not move with how much a run attempted. Scored
`similarity=jaccard-words threshold=0.5 alignment=monotonic-dp-span
mapping=optimal-assignment unlabelled=excluded mixed=counted-wrong`:

| window | ec1-ns0-agc0 | ec1-ns1-agc0 | ec1-ns0-agc1 | ec1-ns1-agc1 |
|---|---|---|---|---|
| two people (590s–710s), 262 words | 16.4% | **34.4%** | 13.4% | 16.4% |
| four people (900s–1020s), 400 words | 27.3% | 29.5% | 31.8% | **49.0%** |
| speakers labelled, two-person window | 2 of 2 | 2 of 2 | 2 of 2 | 2 of 2 |
| speakers labelled, four-person window | 3 of 4 | 2 of 4 | 2 of 4 | 3 of 4 |

**Why that figure and not attribution accuracy.** Each setting produces a
different transcript and therefore covers a different amount of the script, so
a percentage over the covered part compares two numbers with different
denominators. It is not a small effect here: on the two-person window,
coverage ran from 66.0% (`ns`) to 86.3% (`agc`), and `agc` — the setting that
covered the MOST — attributed the least. Ranking on the covered-part figure
would have preferred whichever setting attempted least. The scorer now prints
coverage on every card and refuses the comparison out loud when two runs
differ by more than five points.

**Noise suppression on wins all four pairings** — both windows, gain control
either way. That one is neither close nor split.

**Gain control is split, and it appears to depend on how many people are in
the room.** On two voices it costs (13.4% against 16.4%) and cancels the whole
of noise suppression's gain (16.4% against 34.4%); on four it helps (31.8%
against 27.3%, and the best row of the eight). A mechanism fits both halves:
telling people apart on ONE microphone leans on how loud each of them is, so
removing that difference costs when two voices are already separable and pays
when four voices are unequal enough that the quiet ones are lost outright.

So `ROOM_AUDIO_DEFAULT` is `ec1-ns1-agc0`, chosen for the room this product is
FOR — two people with a device on the table — and not by a majority of the
eight numbers. A bigger room wants `?mic=ec1-ns1-agc1`, which is why the knob
is on the address. Solo keeps all three; it was measured by nothing here, and
the two defaults are separate constants so that moving one cannot move the
other.

**Echo cancellation is untested and stays on.** It cancels what the device's
own speaker is playing, and an AMI recording has no far-end signal to cancel;
no run here says anything about it either way. The honest reading of the table
is four rows about two processors.

**What the AMI numbers are and are not.** They are the real engine on real
far-field audio with human reference annotations. They are NOT the browser:
`afftdn` and `dynaudnorm` are ffmpeg approximations of WebRTC's processors,
doing the same job by a different algorithm, and the report labels every such
run `EMULATED`. Two windows of one meeting is a small sample; the four-person case is harder
than the product's, and it is the half that disagrees about gain control, so
the split above rests on one window each way. Bryan's own two-minute
recording is what confirms the direction on the case we actually ship; moving
the default back is one line.

Repeats matter more than they look. `--repeat n` runs the same audio n times,
prints every run and their median, and warns when the spread WITHIN one
setting is wide enough to swallow the gaps BETWEEN settings. Measured over 20
runs, each setting's own runs agreed to within 0.1 points of attribution — the
engine is near-deterministic on identical bytes — with the largest single
disagreement being one transcribed word, and one `ns` pair differing by 1.6
points of coverage. That was worth establishing: the first pass at this matrix
printed identical scores for two settings and read them as run-to-run noise. They were identical because the emulation had silently not applied
(zsh does not word-split an unquoted parameter, so `ns agc` arrived as one
unknown key, and the script dropped it while still printing `EMULATED`).
`emulate` now refuses a key it cannot apply.

**What the synthetic fixture showed.** `--synthetic` builds 22.5 seconds of
two macOS voices at two distances with a shared reverb tail and 150 ms of
overlap. Through the real engine with `max_speakers=2` it came back as three
run-on turns, all labelled A: **one voice where there were two.** That is a
result about the fixture as much as the engine — two TTS voices over a
synthetic tail are not a room — and it is the run that exposed a scorer bug
worth naming, because the harness scored that failure as "turn attribution
100.0%". One-line-per-turn alignment had matched each turn to its best single
line and dropped the rest. Alignment is now many-to-one, a turn spanning two
people is MIXED and never correct, and a person who never gets a label is
reported as NEVER DISTINGUISHED.

**That two real voices separate is now shown.** On the two-person AMI window,
every setting produced exactly 2 labels for 2 people, each mapping to a
different person, with nothing invented — on one far-field microphone. What
the attribution percentages say is where the remaining error is: 6 of 10
aligned turns ran across both speakers. The engine finds the people; it merges
across the change.

**What diarization is actually proven by.** Every automated test drives the
MOCK engine, which returns labels a fixture chose. That covers the plumbing
end to end — label on the wire, in the record, in the composed notes, and the
rename that rewrites them (`meeting-e2e.test.ts`) — and it cannot show that
AssemblyAI separates two real voices, because no fixture can. The mock also diarizes ONLY when the open asked it to, which is what makes
the mode testable end to end: the same two-voice fixture comes back
unlabelled in solo mode, so the e2e proves the flag reached an engine rather
than proving the fixture has a `speaker` field. Run
`bun run scripts/diarize-check.ts` for the part no fixture can do: it speaks a two-voice script
through the real engine with two macOS `say` voices and prints the labels.
It needs a key, opens a metered session (~$0.001), and is deliberately not
part of any suite. The live half HAS now been run (2026-08-31), by
`room-labels-check.ts` rather than by this script: see the AMI table above —
two real voices on one far-field microphone came back as two labels for two
people.

**Key wiring:** `ASSEMBLYAI_API_KEY` env, then Keychain
(`transcribe-assemblyai.ts` names the service). No key → the socket answers
`unavailable: not_configured` and the strip says so — a settled state, not
an error. `createServer` deliberately builds NO engine; only `bin.ts`
constructs a real one, so no test run ever opens a metered session.

## The bot path (Recall.ai) — Zoom and Google Meet

Added 2026-08-30. The microphone hears the room Bryan is in; a bot joins the
call everyone else is on. Everything after the words is the same pipeline:
same `MeetingStore` record, same `beginNotesSession`, same
`meeting.started` / `meeting.stopped` broadcasts. A bot meeting is not a
second kind of meeting — it is the same meeting with a different way of
hearing.

```mermaid
flowchart LR
  Doc["Doc: paste a meeting link"] -->|POST /workspaces/&lt;ws&gt;/docs/&lt;id&gt;/meeting-bot| API[RecallMeetingRelay]
  API -->|POST /api/v1/bot| Recall[Recall.ai]
  Recall -->|joins| Call["Zoom / Meet call"]
  Call --> Recall
  Recall -->|per-participant audio| AAI["AssemblyAI v3 streaming<br/>(inside Recall)"]
  AAI -->|transcript.data + partial_data| WS["WS /recall/&lt;token&gt;<br/>Recall dials US"]
  WS --> API
  Recall -->|bot.* status| Hook["POST /recall/status"]
  Hook --> API
  API -->|EngineTurn| Notes[MeetingNotesSession]
  API -->|settled turns| Store[MeetingStore]
  API -.->|meeting.bot, buffered| SSE[Doc SSE channel]
  API -.->|meeting.transcript, transient| SSE
```

**Both callbacks come in on a hostname of their own** (2026-08-31).
`CW_RECALL_CALLBACK_HOST` names a dedicated first-level address
(`recall.<domain>`) pointed at the same tunnel with **no Cloudflare Access
application in front of it**, and both the websocket origin and the status
webhook URL are derived from it. It classifies its own host kind that serves
exactly `GET /recall/<token>` and `POST /recall/status` — each only while its
own credential is configured (the per-bot token, and `RECALL_WEBHOOK_SECRET`)
— and answers **404 to everything else**, including to a caller holding a
valid operator Access token.

This replaced two Access exemptions on the OPERATOR's hostname, which is the
address a person opens the product on; that hostname now has no bypasses at
all. With them gone, a deployment still deriving its callback URL from
`CW_PUBLIC_BASE_URL` would look configured while every callback was refused,
so meeting bots report themselves **not configured** when the address this
server would hand Recall is one of its own Access-gated hostnames. See
`packages/server/src/middleware/recall-callback-gate.ts`,
`unreachableCallbackReason` in `packages/server/src/recall.ts`, and the
"operator's own hostname" section of docs/product/sharing.md.

**What streams, and why not the audio.** Recall can forward raw per-participant
PCM (`audio_separate_raw.data`, 16 kHz mono S16LE), which would drop straight
into the existing engine seam. It is not what this uses. Instead Recall runs
**AssemblyAI Universal Streaming itself** —
`recording_config.transcript.provider.assembly_ai_v3_streaming`, with
`format_turns: true` and
`diarization.use_separate_streams_when_available: true` — and sends back
`transcript.data` / `transcript.partial_data` carrying the platform's own
`participant.name`. Same engine, same formatted-final contract, and the
per-track audio plumbing is the vendor's problem rather than a base64 decode
and N sockets on this server's critical path. `audio_separate_raw` is also
documented as "limited support"; the transcript stream is not.

**Diarization is off on this path, and that is the saving.** The microphone
path pays AssemblyAI's `speaker_labels` surcharge to guess which voice is
which. A bot does not have to guess: the platform already knows who is
speaking and says so on every event. So the $0.12/hr label surcharge is gone.

**What a bot meeting costs.**

| | per meeting-hour |
|---|---|
| Microphone, with speaker labels (today) | $0.27 |
| Bot: AssemblyAI, separate streams | $0.15 × speaking participants |
| Bot: AssemblyAI, one mixed stream (`RECALL_SEPARATE_STREAMS=0`) | $0.15 |
| Recall's own per-bot-hour fee | account pricing — not in the API docs |
| Notes + capture (Haiku, unchanged) | $0.84 |

AssemblyAI bills per streaming SESSION-second, so separate streams multiply by
the number of people who actually speak: a two-person call is about what the
microphone costs today, a four-person call about twice. The mixed-stream mode
is a flat $0.15 and attributes turns by correlating Recall's own speech
events, which is worse over crosstalk. Accuracy is the default; the cheap mode
is opt-out, because someone asking for "who said what" asked for the accurate
one.

**Names, not labels.** The pipeline's `speaker` is an opaque LABEL that
`speakerDisplayName` renders as "Speaker A" until a person names it. Putting
"Rowan Pike" in that field directly would render "Speaker Rowan Pike"
everywhere. So a bot meeting synthesises a label per participant (`p7`) and
NAMES it immediately with the platform's name — which means the record's name
map, the composer's display logic and the retroactive-rename machinery all
work unchanged, and a person can still correct a name the platform got wrong.
Two participants with the same display name are disambiguated at that seam
("Alex Yun (2)"), because composed notes carry no per-mention attribution and
the notes session correctly REFUSES to rewrite a name that means two voices.

**Turn numbers are invented here.** AssemblyAI's own stream carries
`turn_order`; Recall's does not. `recall-turns.ts` allocates them: a partial
opens a participant's turn, a final settles it, and a final on an
already-settled turn opens a NEW one **unless its words normalise to the same
string AND it arrives within two seconds** — which is the `format_turns`
double-final arriving as two indistinguishable events. Both halves of that
clause are load-bearing. Without the same-words half, the punctuated pass
becomes a duplicate turn. Without the two-second window, "Yes." said twice in
one conversation becomes one turn and the second answer is deleted outright.
Merging two different sentences would lose one, which is worse than a
duplicated punctuation pass; deleting a repeated one is the same loss wearing
a different hat.

The record takes the SECOND of a folded pair: a later transcript line with
words for a turn already written revises it in place (see Persistence), so
the durable transcript reads the punctuated way rather than keeping the rough
first draft forever.

**The first word starts the meeting; a terminal state ends it.** Not the
`bot.in_call_recording` webhook. The status channel and the word channel are
independent and either can be late; waiting for the report would drop the
opening sentences with no meeting to record them into. Conversely the vendor
socket dropping is NOT the end — Recall reconnects, and the call is still
going. This is the exact opposite of the microphone path's "the socket IS the
meeting", and the difference is that a bot's socket is a delivery route rather
than the meeting itself.

**Zoom's consent banner is Zoom's.** Native recording permission is not a
create-time flag: the bot joins, and
`POST /api/v1/bot/{id}/request_recording_permission/` asks the host — which is
what makes Zoom's own banner fire, so the room is told it is being recorded by
Zoom rather than by us. Asked once, Zoom only. The answer arrives as
`bot.recording_permission_allowed` / `_denied`, and
`automatic_leave.recording_permission_denied_timeout` stops a refused bot from
sitting in the call billing.

**Config.** `CLAUDE_WORKSPACES_RECALL_API_KEY` env, then Keychain
(`claude-workspaces-recall-api-key`) — the same order and the same reasoning
as the AssemblyAI key. `RECALL_REGION` picks the API host and a key is only
valid in its own region (a mismatch is a 401, which the client's error names).
The key is region-bound and answers 401 everywhere else, and an unset
`RECALL_REGION` means `us-east-1`. It lives in the launchd plist's
`EnvironmentVariables`, which the 2026-09-01 boot-disk move dropped: every Meet
join answered 502 until it was put back. The server now checks the key against
its region at boot and logs `[meetings] Recall key REJECTED by <region>` when
they disagree, and a refused invite logs the vendor's message.

**Recall dials this server**, and this server binds to localhost behind a
Cloudflare Tunnel, so it has to be told the address something in front of it
answers on. That is `CW_RECALL_CALLBACK_HOST` — a hostname, and everything the
vendor is given is DERIVED from it (`recall.example.com` →
`wss://recall.example.com/recall/<token>` and
`https://recall.example.com/recall/status`) rather than configured separately:
two settings naming one host is two things to get wrong, and nothing reports
the disagreement — just a bot that records into a hostname nobody is listening
on. Unset, the derivation falls back to `CW_PUBLIC_BASE_URL`, the single
source of every link the server hands a human — but that hostname is
Access-gated with no exemptions, so bots there report themselves not
configured rather than bill for callbacks that will be refused. A fallback
base that is plain `http` disables bots rather than stream a meeting's audio
in cleartext; the callback host builds `wss://` by construction.

The status webhook URL is printed at boot for exactly one reason: this server
never calls it. It is configured at the vendor, workspace-wide, so the boot
log is the only place the right value is ever stated.
`RECALL_WEBHOOK_SECRET` verifies status webhooks (Svix HMAC); Recall publishes
no static IPs to allowlist, so that signature is the only proof available.
Retention is `{type: "timed", hours: 24}` by default — short, per the owner's
call. See `.env.example`.

**The AssemblyAI key for this path lives in Recall's dashboard**, per region,
not in this repo and not in the create-bot body. The Keychain key still serves
the browser-microphone path. Two places hold an AssemblyAI credential and they
are for two different paths.

**The live ticker rides the doc's own stream, transiently** (2026-08-31,
after the owner's first real bot call: names and notes worked, but nothing
showed the bot was hearing anything until notes appeared). A bot's words have
no socket back to any browser — the microphone strip's words come down the
socket that sent the audio — and the one channel every viewer of a doc already
holds is `/events/<docId>`. Buffered, its words would evict every real doc
event from the 200-event replay window within a minute; so the relay sends
each vendor frame, partials included, as a `meeting.transcript` event through
`SseBus.broadcastTransient`: fanned out to open streams, never appended to the
buffer, and carrying **no `id:` line** — per the SSE spec a frame without one
leaves the client's `lastEventId` alone, so a reconnect can never present a
word's id and be told it is a gap. Words missed during a blip are gone, exactly
as they are on the microphone socket; the durable transcript is the record.
`meeting-bot-client.ts` listens for both events on its one EventSource, and the
strip folds bot turns through the same `rollTranscript` window the socket
frames use, with the platform's display name (`speakerName`) filling the tag
a person would otherwise tap to fill. The tag is a fixed label on a bot turn
rather than the rename button: the platform named the voice, and the rename
route refuses a meeting still recording. The contract is
`MEETING_TRANSCRIPT_EVENT` / `MeetingTranscriptEvent` in `@claude-workspaces/core`;
`recall-transcript-stream.test.ts` drives it through the real server. It adds
no vendor or LLM spend: the frames already existed for the notes composer, and
this only forwards them.

**What is NOT here, deliberately.** Calendar auto-join, and it is not a single
config call: it needs a Google/Outlook OAuth app, per-user OAuth consent,
`POST /calendars`, and a `calendar.sync_events` webhook consumer before any
bot is scheduled.

**Load-bearing gotchas on this path**

- **A server restart loses a bot meeting's stream.** The per-bot token map is
  in memory, so a restarted process refuses the vendor's reconnect. `dispose`
  therefore takes every bot OUT of its call rather than leaving one recording
  into a socket nothing will accept — visible, rather than silently billing
  two vendors for nothing.
- **The `/recall/<token>` upgrade does NOT check Origin**, unlike `/audio/`
  and `/y/`. The caller is a vendor backend; there is no origin, and requiring
  one would refuse every real connection. The 128-bit per-bot token in the
  path is the authentication, and it is forgotten when that bot's meeting ends.
- **`assembly_ai_v3_streaming`, never `assembly_ai_streaming`** — the docs say
  the older name fails. It is also **not supported in `eu-central-1`**
  (docs.recall.ai/docs/assemblyai, FAQ), so `RECALL_REGION` and this provider
  are not independent choices: an EU region needs a different provider, not
  just a different key.
- **The AssemblyAI key goes in Recall's Transcription dashboard, per region.**
  Recall's regions are isolated, so the key is entered separately for each one
  (docs.recall.ai/docs/assemblyai, Setup). It is never in a request body and
  never in this repo.
- **Deriving the right URL is necessary and NOT sufficient — the hostname has
  to be one Access does not front.** `route()` classifies the request's Host
  and runs the Access verifier before any path match (`server.ts`, the
  `classifyHost` block), and Recall's backend can present no Access JWT, no
  share cookie and no proxied-trusted identity. Bryan's answer (2026-08-31)
  was a hostname whose whole surface is the two vendor paths, rather than two
  exemptions on the hostname that serves the product. Both paths already carry
  their own credential — a 128-bit per-bot token, and the Svix signature — so
  the unauthenticated surface is those credentials, not the API.

## Persistence

Append-only under `<dataDir>/meetings/<safeDocId>/`, with nothing rewritten in
place — every file here is a record of what happened: one
`<meetingId>.jsonl` of settled turns (`{turn, text, ts, speaker?}`; a later
`{turn, speaker, ts}` line with no text relabels a turn already written, and
`speaker: null` there un-labels it; a later line WITH text revises the words
and REPLACES the turn on read, keeping the position it first settled in —
that is how the bot path's double final, rough then punctuated, lands as one
turn reading the punctuated way),
plus a `meetings.jsonl` index whose start/stop lines fold into one record
per meeting — and whose `{meetingId, speakers: {A: "Jordan"}}` lines fold
into the record's name map, last word wins. Nothing deletes; ids sanitized
`[^A-Za-z0-9._-] → _`.

**What the vendor keeps: nothing, and a 3-day floor under everything else.**
The account (owner, 2026-08-31, Workspace → Settings → Data Controls) is
opted out of model training with a 3-day TTL on audio and transcripts. The
opt-out is what makes Streaming — the only thing this subsystem uses — ZERO
retention of audio and transcripts, leaving just logging/billing metadata.
The TTL caps AssemblyAI's ASYNC side at 3 days instead of the 30-day default,
which is belt and braces here: this repo makes no `POST /v2/transcript` call,
and on 2026-08-31 the account listed zero stored transcripts. Both are
ACCOUNT settings, not session parameters, so no code here can set or assert
them — `bun run scripts/assemblyai-retention-sweep.ts` is how you re-check
what is actually stored, and deletes anything found (`--delete`); the
mechanics it has to get right are in
`packages/server/src/assemblyai-retention.ts`.

### Where a meeting lives, and what its project keeps (`meeting-home.ts`)

A meeting used to belong to nothing. Both buttons — "make a plan" and "have a
meeting" — minted a doc whose markdown went to `<dataDir>/huddles/<docId>.md`,
outside every checkout and invisible to the project it was about. Rule 5 of
the docs decision puts it in the same hierarchy as every other document.

**The project says where.** `PUT /api/mounts/meetings` takes a checkout path
and a repo-relative folder, stores the choice on that project's
`ProjectRecord`, creates the folder and mounts it. Mounting is not a detail: a
folder nobody mounted gives its files no address, so the Library would list
meetings it could not open. A board with no project, or a project that never
chose, still writes under the data dir exactly as before — the absence of a
choice is never this server picking one.

**Each meeting says whose it was.** `<dataDir>/meetings/filings.jsonl` holds
one append-only line per meeting: the board, the project, the lead seat, the
kind (`plan` / `discussion` / `calendar`), the provider that heard it (`none`
until something does), where its markdown landed and what the project was
keeping at the time. Folded on read, last line per doc winning, for the same
reason `meetings.jsonl` is.

**Retention is what is never written, not what is deleted afterwards.** Three
values — keep transcripts and audio, keep transcripts only, keep nothing —
read once at `MeetingStore.start` and carried on the meeting, so changing the
project's mind never rewrites a recording already held. `none` creates no
transcript file and opens no audio sink; the index line still says a meeting
happened and for how long, because that is metadata about the meeting rather
than a record of what was said in it. The default is keep-everything, which is
what every project was already doing, and it is deliberately the opposite
direction from the privacy default next door: guessing open is the dangerous
way for what may LEAVE, and guessing "keep nothing" is the dangerous way for
what is written at all.

**A meeting's name is editable.** `PUT /workspaces/<ws>/docs/<docId>/title`
(`routes/doc-title.ts`, trusted-local) renames any doc, and the doc's own
topbar title is the affordance (`doc/doc-rename.ts`). It renames what the doc
is CALLED and moves nothing on disk — a bound doc keeps the path its comments
hang off.

### The raw record: transcript and audio, replayable (meeting ticket, 2026-09-02)

A meeting's only record used to be the polished doc and the pipeline's
JSONL. Now every meeting also leaves what a person needs to trace a bad
note back to what was said, in the same folder as the JSONL —
**`<dataDir>/meetings/<safeDocId>/`**:

| file | what | written |
|---|---|---|
| `<docname>-raw-transcript.md` | every settled turn, `## Segment N — <ISO start>` per recording, `- [HH:MM:SSZ] Speaker: words` per turn | at each meeting's stop, appended |
| `segment-<N>-<stream>.pcm` | the audio exactly as it reached the server: 16 kHz PCM16LE, no container, no transcode | frame by frame while live |
| `meeting.json` | the tie back to the doc — doc id, bound path and title as of the last meeting, per-segment engine/mode/audio | at start (the tie) and stop (the segment) |
| `<docname>-raw-transcript-replay-<stamp>.md` | a re-run of the audio through a chosen engine, same grammar | by `bun run meeting:replay` |

`<docname>` is the bound file's own name (`q3-plan.md` → `q3-plan-raw-transcript.md`),
else a slug of the title, else the doc id; `meeting.json` is what makes the
tie survive the doc moving, being renamed, or being committed, because the
folder is keyed by the doc id and the id never moves. A segment's number is
the meeting's ordinal on the doc; a stop-and-restart appends `## Segment 2`
rather than replacing anything. Each bullet's speaker is the engine's label
(shown as the name the person gave it, else "Speaker A"), failing that the
signed-in person on the microphone socket (`participant` on the `start`
frame), failing that "Speaker 1". The grammar is deliberately two plain
markdown forms so a viewer later is a rendering choice, not a parser.

**Written at stop, from the JSONL, never live.** The live record revises
turns in place — the bot path's rough-then-punctuated double final, the
end-of-session speaker pass — and a markdown file appended live would carry
every draft. So a segment is composed once from the folded transcript. A
server that dies mid-meeting leaves the JSONL and audio but no segment; the
next meeting on the same doc writes the missing segment first (its header
says `no recorded end`), so every meeting keeps one and they stay in order.

**A leg with nothing in it writes no block yet** (2026-11-15). The lead
chat moves the page to the notes doc as soon as the first `ready` arrives,
and the move closes the socket, so a meeting's first leg stops within a
second, before any turn settles. Its stop used to write `## Segment 1` as
`_(no settled turns)_`, and every later leg resumed into `(resumed)` blocks
below it: the file opened by saying nobody spoke in a meeting whose JSONL held
every turn. Now a leg with no turns and no gaps records its `meeting.json`
entry with `noTurnsYet: true` and no markdown, and the next flush that has
something to say writes the whole segment under its own heading.
`meeting-raw-opening-leg.test.ts` holds it.

**Audio: one stream per source, and the bot has none.** The microphone is
one stream, `mic`. Recall runs the transcription engine on its own side and
sends this server words, not audio (see "What streams, and why not the
audio" above), so a bot meeting's segment carries names and turns but no
`Audio:` line; the file naming (`segment-<N>-<stream>.pcm`) and `meeting.json`
already hold one entry per stream for the day a source delivers several.
Play a segment with `ffplay -f s16le -ar 16000 -ac 1 segment-1-mic.pcm`.

**Replay.** `bun run meeting:replay <folder | segment-N-mic.pcm> --engine
<mock|soniox|assemblyai|assemblyai-pro> [--segment N] [--mode
solo|conversation] [--realtime]` drives the retained audio through the same
`TranscriptionEngine` seam the live relay uses, in browser-sized chunks, and
writes `<docname>-raw-transcript-replay-<stamp>.md` beside the original for a
line-by-line diff. A live engine bills for the audio's length; the mock is
free and is what `scripts/replay-meeting-lib.test.ts` runs.

**Never pushed — and what enforces it.** Prod's data dir is outside any
checkout (`CW_DATA_DIR`, "Where prod lives" in the owner's gitignored
`CLAUDE.local.md`), and a dev
server's `data/` is gitignored. Belt and braces: `*-raw-transcript.md`,
`*-raw-transcript-replay-*.md` and `*.pcm` are in `.gitignore`, and
`scripts/scrub-check.py` refuses them by NAME and audio/video by extension
(`NEVER_PUSH_NAMES` / `NEVER_PUSH_EXTS`) before it consults any pattern
source — a clean transcript is still a transcript, and `scrub-allow` cannot
exempt one. `scripts/scrub-selftest.py` proves both halves on every push.

**Retention and cleanup.** Nothing removes any of it; soft delete is
project-wide and a transcript is the least reconstructible thing this server
holds. The transcript files are small. The audio is not — 16 kHz PCM16 is
**~115 MB per meeting-hour** — and it lives on prod's boot disk. No sweep is
implemented (a policy on what to keep is an owner's call, not a default):
the manual path is to remove `.pcm` files older than the window you choose,
which leaves the transcripts, the JSONL and `meeting.json` intact and the
replay script reporting `no segment-N-<stream>.pcm audio` for what is gone:

```bash
find "$CW_DATA_DIR/meetings" -name 'segment-*.pcm' -mtime +90 -print   # then -delete
```

## Notes composition

A tick triggers the composer, which sees the doc's OUTLINE — every block with
the id an edit comes back with — plus the new speech, the doc title and board
task titles for context, and answers with a handful of edits addressed to
those ids. They reach the doc through `DocStore.applyBlockEdits`, the same
verb the MCP block tools and the HTTP edit routes call: the note-taker is an
agent editing a doc with the operations every other agent uses, and it has no
private pathway. The composer is an LLM call (Haiku) and follows the same
no-default seam as the engine: nothing that merely spins a server up can
reach an LLM.

**What the note-taker is asked to write** is a settings file rather than a
code path (`notes-prompt-store.ts`), and the words in it are the behaviour.
They ask for what a good notetaker does in a shared meeting (Bryan's task,
2026-09-03: *"the doc is the room's shared memory instead of a transcript
with headings"*):

- **Paraphrase, and COMPRESS — never drop.** Say what a point MEANS in a short
  written sentence. One point per bullet, at most **20 words**. What goes is
  the packaging: greetings, thinking aloud, a point already in the notes, the
  same point said again. What stays is every idea, a brief important sentence
  included. This REPLACED "filter hard … fewer, better notes beat complete
  ones", which told the note-taker in as many words that leaving an idea out
  was a success — and it behaved accordingly: a minute of real conversation on
  one subject produced no note, and nothing downstream could see it, because
  coverage counted the turns that reached a compose rather than the ideas the
  notes came to carry.
- **The floor for every topic**, wherever the speech supplies it: what was
  discussed, what it means and why, what was decided and by whom, what happens
  next and who owns it, what is still open, and every task, doc or meeting it
  named, linked inline. A hint became a bar. A decision is its own bullet,
  never a clause inside a description of the discussion. "What is unconfirmed"
  was a member of this list and is not one now — see the smaller-sure-point
  rule below, which retired it.
- **Open questions have one fixed heading**, `### Open questions`, kept last.
  A fixed place beats a good place: the room stops hunting, and a question
  later answered is replaced under the topic it belongs to.
- **Organise under `###` topic headings**, one per topic or question. Speech
  that continues a topic goes under THAT heading, reused exactly; a new
  heading means the discussion actually moved.
- **Reorganise its own writing.** Rewrite, merge, split and MOVE earlier
  bullets so related points sit together. This REPLACED the opposite rule —
  new material at the end, "never to restructure notes the new speech does not
  touch" — which produced a doc shaped like the clock, where the third mention
  of a topic sat nowhere near the first two.
- **Regroup a topic that passes four bullets**, on every tick and not only on
  the one that opened it: gather its points into two or three groups, each a
  short lead bullet with its own points nested under it as sub-bullets. It is
  said twice — once in HOW TO ORGANISE with a worked example, and once as the
  last thing before the output rule, under **BEFORE YOU ANSWER**. That is not
  redundancy but measurement: stated once, the smoke slice came back with six
  flat bullets under one heading, and with the example added, five. Stated
  again at the end it holds — and the closing clause "get under the number by
  GROUPING, never by dropping a point" is there because the revision without
  it passed by deleting a note instead. The shape asked for is sub-bullets
  because nesting is the cheap edit: one `replace_block` rewrites a lead
  bullet with its points nested under it, and every block a reader may have
  commented on keeps its id. Re-cutting a section re-creates all of them,
  which is why the old whole-section write needed a gate deciding when that
  was safe and this one needs no gate at all. The instructions also tell it
  to leave a person's lines at the top level; what the doc guarantees
  underneath is narrower and matters more — their line is never rewritten or
  deleted, because an edit naming a block that is not the note-taker's own
  arrives as a suggestion instead.
- **Open the next heading once a topic has swallowed the meeting** — the
  remedy nesting cannot be (2026-09-16). Grouping answers "this STRETCH of
  notes has no structure"; it cannot answer "this HEADING now stands over half
  an hour", because a topic gathered into four tidy groups is still one entry
  in the outline for thirty minutes of talk. So there are two bars, and the
  server counts both: `MAX_FLAT_RUN_BULLETS` on the run, `MAX_TOPIC_NOTES`
  (twelve — three groups of four) on everything under one heading whatever its
  depth. Past the second, the per-tick directive stops asking for a group and
  asks for a heading instead, spelling both shapes at the levels this document
  writes at: a sub-topic where the room is still on the subject and has
  reached a new part of it, a new topic where it has moved on. Every topic
  past the bar is named; which HALF of the remedy it is asked for depends on
  whether the room is still under it. "Open the next heading" is about where
  the NEXT note goes, so it is withheld from a heading already moved on from —
  one aimed there can never be carried out, repeats every remaining tick, and
  produced 51 headings over 70 ticks the first time it was tried. For the live
  topic it carries the speech with it: one `insert_at_end` writes the heading
  and this tick's points together, so no idea waits a tick for somewhere to
  go.
- **Naming ONLY the live topic is what made the bar miss on real meetings**
  (2026-09-18). `insert_under_heading` lands at the END of whatever heading it
  names, so a note-taker writing under an earlier topic keeps growing it while
  nothing can ask about it again — the count of a topic the room has left is
  not frozen, and treating it as frozen was the reasoning the old scan rested
  on. Instrumented over a fifteen-minute replay: 111 of 147 ticks had a topic
  past the bar and 107 of those raised no ask at all, because the topic past
  the bar was never the live one. Three thirty-minute replays of real AMI
  transcripts through the real note-taker ended with 26, 36 and 79 notes under
  one heading. Placing a heading in front of a note already written repairs a
  topic wherever the room has got to, so the repair half now goes to every
  topic past the bar, and the same three meetings come out at 11, 14 and 13.
  The directive also says where the heading may NOT go: in front of the FIRST
  note under a topic it lands in front of the whole list, empties the original
  heading — the section tidy then removes it — and leaves the count exactly
  where it was. That is a rename, and it was observed twice before the clause
  existed.
- **And the heading can now be PLACED, which is what repairs a stretch that
  is already on the page** (2026-09-16). The bullet above stops a wall
  forming. It does nothing for one that has formed, and that was the state
  the 16 September meeting was actually in: sixty-five bullets written, and
  no edit in the vocabulary that could break them up. Every insert landed at
  an END — `insert_at_end` at the end of the document, `insert_under_heading`
  at the end of the section it names — so a new heading always arrived
  BELOW the stretch it was meant to head. That is a gap in the edits, not in
  the prompt: no wording reaches a position the ops cannot express.
  `insert_before_block` (`packages/core/src/prose-split.ts`) opens a slot in
  front of a named note, and because an outline reads a block's topic as the
  nearest heading ABOVE it, the heading re-parents everything below it by
  arriving. Nothing moves and nothing is retyped, so every note keeps its
  words, its id and its comment threads. Measured on a meeting driven to
  sixty flat bullets under one heading and then given twenty-four quiet
  ticks: the longest run falls from 60 to 3 and the fullest heading from 60
  to 10, with all 84 notes still present and no heading written twice. The
  control is the same wall, the same directive and the same obedient
  note-taker with only the old ops: the run comes down to 9, because nesting
  can fold a wall — and all sixty notes are still under the one heading,
  which is the defect in Bryan's words. A test that watched only the run
  would have called that fixed, which is why the topic size is a bar of its
  own.
- **The three remedies compose; they used to exclude each other.** A topic
  past `MAX_TOPIC_NOTES` was asked for the heading and explicitly told NOT to
  nest, on the reasoning that grouping is what a note-taker does instead of
  moving on. That held only while a heading could only be appended — the ask
  was then "stop adding here", and grouping what was already written was its
  opposite. With placement it is a repair rather than a redirection, so the
  directive now asks for both: break the stretch where the meeting turned,
  and group what is still flat inside the part left behind. Asked for the
  split alone, a repaired meeting ended with twelve flat bullets under its
  live heading and no ask ever firing on them. The shipped instructions
  (`DEFAULT_NOTES_INSTRUCTIONS`) name the subheading remedy too, and say in
  as many words that it may be used on notes already written — which is the
  half a note-taker has no way to infer from an op list.
- **What an hour of real meeting shows, and what it does not.** Two AMI
  meetings replayed end to end (ES2002 and ES2003, four fifteen-minute
  windows each, 149 and 124 ticks) with an obedient note-taker come out at a
  longest run of 3 and 4 and a fullest heading of 10, against 12 for the old
  ops. The margin is small BECAUSE the scan fix above stops the wall forming
  when every ask is carried out, and a live replay never builds one. Missing
  asks is what a real model does, so the same replay was run catching one ask
  in four (fullest heading 12 new, 15 old) and one in eight (18 new, 19 old).
  The placement op's value is concentrated where the notes have already gone
  wrong, which is exactly the case the eval's fifteen-minute windows cannot
  reach.
- **Two bugs kept all of this from firing at all**, and they are why a real
  meeting on 16 September left sixty-five flat bullets under one heading with
  the bar at four. The scan was scoped to the meeting's section by slicing the
  outline AFTER the section heading — so a meeting's first topic arrived with
  no heading in hand and was reported as a run under no heading, and the
  note-taker was told to open the heading it was already writing under. And
  the slice ended at the next heading of the section's own level, which is the
  meeting's own second topic, so everything said after the room first moved on
  was outside the scan entirely. The scope now starts AT the section heading
  and walks past every heading the note-taker itself wrote, stopping at one it
  did not — which keeps what the slice was for: a long list in the document's
  own section is still not this meeting's wall.
- **And the same slice was quietly reducing the section tidy to one topic**,
  which is why twenty-four of about forty-one headings in that 16 September
  meeting stood over nothing. `notes-section-tidy.ts` has removed an empty
  topic heading of the note-taker's own since 2026-09-14; its walk ended at
  the next heading of the section's level, which after the container went away
  is the meeting's own second topic, so only the first was ever judged. Every
  one of those headings was WRITTEN empty — a tick opens a topic and its notes
  land under another one, or its bullets are deduped away — and nothing
  emptied them afterwards. Both passes now read one rule, `endsMeetingNotes`
  in `notes-section-fit.ts`: a sibling heading carries the meeting's notes on
  when the document records it as the note-taker's own, and ends them when it
  does not. `notes-empty-topic-headings.test.ts` is what fails if the walk
  goes back, and drives topics at the doc's own level — the older cases in
  `notes-section-tidy.test.ts` write `###` topics under a `##` section, the
  nested shape the product no longer produces, which is how they stayed green
  through the regression.
- **And the third reader of that slice was the duplicate check, which is what
  a pause exposed.** A sixteen-second stop-and-restart on 17 September made
  the second recording re-open eight topics the doc already had; its prompt
  carried every one of them, and `dedupeNotesEdits` — the deterministic half
  that folds a repeat into the heading already there — could see one. The two
  passes above were fixed with `endsMeetingNotes`, which asks AUTHORSHIP, and
  that answer is unavailable here: `releaseNotesAuthorship` drops every mark
  when the next recording starts, so across a pause the previous leg's topics
  read as the document's own. What survives it is the note-taker's own memory
  of which headings it OPENED (`NotesHeadingMemory.topicsIn`), so the walk
  carries over those and stops at anything else — `sectionIds`' `carryOver`
  argument. Two consequences worth knowing: the memory now records EVERY topic
  a meeting opens rather than only the first, and the section heading itself
  is judged as a topic, because since the container went away it is the
  meeting's first one rather than a wrapper naming no subject.
  `notes-topics-after-pause.test.ts` drives it, and holds the
  eight-topics-twice reproduction, the arm that proves the second leg's words
  still land under the topic they are about, and the control that a heading
  nobody recorded still ends the scope. The memory is per PROCESS, so a
  restart between the two legs loses the reach — the failure this doc had
  before any of it existed, not a new one.
- **Write the smaller sure point, not a hedged bigger one.** Where the speech
  will not support the claim, the note says the part it does support. This
  REPLACED "write the note and end it `(unconfirmed)`" (2026-09-15). That
  instruction was the only thing that ever produced the marker, and a real
  41-minute meeting finished with three still in the notes after the
  end-of-meeting pass had been asked twice to settle them — so the tag was
  never a temporary state the pass cleaned up, it was output. Deleting the
  rule alone would have been worse than keeping it, because an unsure note
  would then read as certain; what stands in its place asks for the claim the
  speech actually made. The tidy-up still COUNTS any survivor and changes
  nothing (`notes-unconfirmed.ts`), so a non-zero count is the prompt rule
  failing to hold and is meant to be read as that.
- **Keep the speaker on a decision and on an open question.** Who decided and
  who is asking is part of what those notes say.
- **Link what it names**: a board task or doc the tick's speech named arrives
  in the prompt with its URL (below), and the note cites it inline.

**Every note is a bullet, whatever the model answered**
(`notes-edit-bullets.ts`). A three-voice huddle on 2026-09-14 ended as three
bullets and twelve paragraphs. The model wrote a `**Question:**` line with no
marker. The outline then showed that note as a `para`, and the model wrote
every later note the same way. So before the guard reads a batch, each
top-level prose line in an insert becomes a bullet, and so does a replace of
one of the note-taker's own paragraphs. The quality checks and the regroup
scan also count a note written as a paragraph (`proseNote` in
`notes-quality.ts`). Before, those paragraphs escaped the note count and the
repeat count, and the flat run never reached the bar that asks for a topic
heading. The at-stop idea coverage always read paragraph text, so it was never
part of that gap.

A person's line is protected by the DOC rather than by any of this. The
outline tells the model which blocks are its own and which are not, and the
instructions ask it to leave the rest alone — but the guarantee sits
underneath the prompt: an edit naming a block the note-taker does not still
own lands as a redline suggestion on their words rather than a rewrite of
them, whatever the model returns.

**Notes always land at the end of the doc** (owner, 2026-09-01: *"note always
at the end of doc for now"*). A meeting opens its section with one
`insert_at_end` carrying `## Meeting notes`, and from then on writes under
that heading's BLOCK ID. So anything that lands below the section — a
Research placeholder pressed or spoken between two ticks, a heading somebody
typed — grows no second one; the next tick still addresses the same heading.
The id is remembered per doc AND per meeting, and a new recording carries a
new meeting id (`NotesHeadingMemory`, below), which is the owner's 2026-08-31
rule that a stop-and-restart writes its own section rather than resuming the
last one's.
Every earlier answer to "which section is mine" was a guess a person could
invalidate — the doc's tail, the last heading whose text read "Meeting
notes", the last section a ledger still claimed items in — and each produced
its own twinning bug in turn. An id produces none, so that family is closed
rather than fixed again.

**The live transcript is one run of text at the end of the doc.** The
markdown app appends a "Live transcript" zone after the editor's content
(`meeting-live-zone.ts`, plain DOM, never Yjs) where the engine's turns
render as inline spans joined by a space: no per-turn time stamp and no
per-turn block, because a turn is the engine's unit of delivery, not anything
a reader wants marked (owner, 2026-09-01: *"engine turns have no meaning or
value to the viewer, I expect a stream of text"*). The only line breaks are
ones the engine put in a turn's own text. The zone carries no frame and no
side padding, so it sits on the notes' own left edge, and it is marked as
secondary by type alone — smaller than the notes and set at `--fg-muted`.

**A chunk settles by fading where it sits, never by moving.** The first cut
split the settled words into a card ("Writing this into the notes above…",
with a spinner) and faded it while the note above was still arriving, so the
words drifted down the page as they went — 28 measured pixels of it, on top
of the card's own box shifting the text it wrapped. The approved mock
(round 2, on the board) is three rules: nothing is drawn around a
settling chunk or in its place; the note above finishes landing BEFORE the
fade starts (`NOTE_LAND_MS`); and the fade is opacity alone at a pinned
height (`FADE_MS`), with the collapse that eases the stream up beginning only
once the words are gone (`COLLAPSE_MS`). `prefers-reduced-motion` keeps the
cross-fade and loses only the collapse's travel — less movement, not none
(owner, 2026-09-05: the instant swap *"was too sudden"*). The settle wash on
the written note carries the eye up.

**Words leave the zone only when a note carries them, and only by that
fade.** `notes_progress` has four phases, not three: `composing` splits the
words off, `written` hands the chunk to the settle, and `empty` and `failed`
both put them back in the stream — `failed` because the next tick will
compose them again, `empty` because the compose ran and wrote nothing. The
server used to report `written` for both of the last two states, so a tick
that composed no edits took the speaker's words off the screen with no note
to show for them: eleven of seventeen ticks on the meeting that produced this
finding (Bryan, 2026-09-09). An empty tick's words therefore stay on screen for
the rest of the meeting, which is the honest reading of "nothing was written
up about this".

**And a settle whose words are not the front of the stream cannot lift them.**
A chunk is a block ABOVE the stream, so lifting words into one only tells the
truth when they are the stream's head. After an empty tick they are not: the
server drops those turns from its carry (`carry` is refilled on `failed`, not
on `empty`), so they sit at the head for the rest of the meeting and every
later tick composes turns with a survivor in front of them. Lifted anyway, the
block was inserted above words spoken BEFORE it and the hold — which exists to
put the stream back on a line the chunk's tail ends mid-way through — measured
a whole line of drop with nothing to indent past, and pulled the stream up ONTO
the chunk: 157.5px of one line painted over another, both runs fully opaque, at
1180x820 and again at 430 (the smear Bryan read mid-meeting on 2026-09-10). So
those words fade WHERE THEY ARE instead, inside the run, on the same two beats
and the same colour step; nothing moves on the split frame at all, and the
stream closes over the gap when they go. What that case loses is the eased
collapse — a hole in the middle of a run cannot be eased shut by a margin on
the block holding it — and that is the whole of the cost.

The doc-insert fallback (`clearSettled`, for a bot meeting whose words arrive
over the doc stream rather than the audio socket) settles through the same
two beats, and it is INERT once a meeting has reported a tick. A note landing
in the doc and the `written` frame naming its turns are the same event over
two channels; the fallback carries no turn ids, so running both let the
earlier of the two wipe the very chunk the later one was about to fade.

**Three clocks fire a tick, and whichever comes first wins.**

- **The endpoint window** — `DEFAULT_NOTES_ENDPOINT_CONFIRM_MS` (1s), opened
  when a turn settles and withdrawn by any later frame. The engine's own
  endpoint detector has already decided the speaker stopped, at a median of
  about 211ms on the wire; waiting four more seconds of wall clock to agree
  with it was four seconds nobody was speaking for.
- **The quiet fallback** — `DEFAULT_NOTES_QUIET_MS` (4s). Every frame replaces
  the countdown. It is no longer the primary pause detector: it is what
  answers a stream of partials that never endpoints at all.
- **The cadence ceiling** — `DEFAULT_NOTES_CADENCE_MS` (6s), armed by the
  first unwritten **word** and **not** reset by speech. Added 2026-08-30
  (owner: *"waits too long to update notes"*); armed on a word rather than on
  a settled turn 2026-09-08, which is the fix that made it reachable at all
  in the case it exists for; lowered from 15s to 6s 2026-09-10, because 48 of
  the 91 notes in the prod timing records waited the FULL fifteen seconds and
  79% waited more than six — 87% of the wait before a note was spent before
  the model was called. Firing more than twice as often is paid for by
  the prompt cache the compose now takes — the two are one change. A turn is one person talking until they stop —
  somebody making an argument talks for a minute — and while the ceiling
  armed only on a SETTLED turn, that whole minute ran with no clock going.

**A ceiling tick carries the sentence in progress, as far as the engine has
committed to it.** Both engines report which words of a turn are already
final: Soniox tracks its final tokens, and AssemblyAI marks `word_is_final`
per word. That prefix rides the frame as `EngineTurn.settledText`, and a
ceiling tick reached mid-turn carries it, flagged `partial` exactly as the
end tick's tail is. Those words are unformatted — punctuation and sentence
casing arrive with the settled turn — so the composer is told they are
fragments. The ticker counts what it has handed out per turn **in words**
rather than characters, because the settled text is the same words re-cased
and punctuated; the remainder goes out when the turn settles, marked
`continued`, and is never written twice.

**A tick is one Haiku call** (the compose), so the ceiling raises the
per-meeting LLM cost roughly in proportion to the extra ticks. It was two
until 2026-09-18, when the task-capture pass came off the live path — it ran
in front of every compose at a median of 1.6s and a worst of 9.3s, which the
note waited for (see "Task capture" below). Transcription is billed on
socket-seconds and is unchanged.

**Ticks that fire during a compose merge into one.** A tick used to queue
behind a slow reply one per tick, so a single slow compose put the notes into
a debt every later tick inherited. Only ticks that arrive with a compose IN
FLIGHT merge; two ticks with the composer idle still get a compose each. The
merged tick takes its own step on the promise chain rather than being picked
up by the running compose, because that chain is what orders composes against
speaker renames and reattributions. A size refusal, and a doc write the store
refused, retry at once instead of costing a whole tick; a composer that is
simply down still carries to the next tick, which is what keeps the window in
which a late revision can re-label a carried turn.

**A doc write that did not land fails the tick — if it was carrying words.**
`applyNotesUpdate` returns which of four things happened — `no-doc`,
`not-prose`, `store-refused`, `all-edits-failed` — rather than a boolean, and
the sink reports to the session whether the write landed. A refusal is
announced as `failed`, so the live area keeps the chunk on screen instead of
clearing it against a note that never reached the doc.

**But a batch that proposed no words is not a failed write.** `nest_blocks`
and `delete_block` carry no text: a batch of nothing but those, every one
refused, leaves the notes exactly as they were. That is a regroup that did not
happen, not a note that did not arrive, and calling it `all-edits-failed` cost
the meeting three times over — the tick's turns carried into the next tick, a
second compose was spent composing them again, and the live area told the
speaker their words never reached the doc. `failedCarryingWords` is the test,
and it is why the return is no longer "did anything land". Measured across
three hour-long AMI meetings on 2026-09-10: ALL eleven failed writes in 535
ticks were pure-`nest_blocks` batches answering `nothing-to-nest`, and not one
was a note that failed to arrive.

**Whether an edit carried words is read from the edit, not its op name.**
`editCarriesWords` (`notes-edit-address.ts`) answers yes for any edit with a
`markdown` field. Three checks once kept their own op lists, and the two that
left out `insert_before_block` let a refused placement whose note nothing
re-homed answer `null`: the summary counted its turn as composed and the log
said it "carried no words". The repair, `failedCarryingWords`, the
words-landed verdict and the dropped-edit record (`words` on
`NotesDroppedEdit`) all read the one function, so the log line names a lost
note as "carried words that reached no note" and its turn carries into the
next compose, and into `turnsLost` if no compose ever lands it.

**And the skip line names the cause.** The applier's per-edit verdicts reach
the log through `onOutcomes`, so `notesWriteSkipDetail` can say
`nest_blocks/nothing-to-nest x4` rather than the old catch-all "every edit
named a block that is no longer in the doc" — which was a default, not
evidence, and misreported every failure that was not `unknown-block`. That
line is what identified the causes above. `nestBlocksUnderLead` looks for
members among the lead's OWN siblings, so anything else answers
`nothing-to-nest` whatever went wrong. Classifying forty of them: four in five
name bullets that are already nested under that lead — the note-taker
re-proposing a regroup that has already happened — and the rest name bullets
sitting at the lead's depth in a different list, which is the un-merged
per-tick list, not a regroup at all. One error name, two unrelated bugs; the
detail line is what tells them apart.

A doc a meeting is being recorded into is also
held resident (`DocStoreConfig.isRecording`): the notes arrive by a door no
other eviction hold can see.

**Where the time goes, measured.** `scripts/notes-latency-check.ts --replay
<transcript.jsonl>` replays a real meeting on a virtual clock with every word
replaced by a placeholder before the pipeline sees it — word counts and
settle times are all it keeps — and reports the same meeting under pause-only,
under the ceiling, and under the ceiling plus the endpoint window. On a
7.2-minute meeting from 2026-09-08 the median speech-to-note wait went from
12.3s to 7.5s and the notes written from 18 to 29; on a 169-turn meeting,
10.4s to 7.7s and 43 to 71. `bun run notes:latency` is the same script on the
synthetic script with a ten-second threshold, run nightly.

**And per tick, for every meeting.** A `<meetingId>-timing.jsonl` is written
beside the transcript, holding one line per tick carrying
the turn numbers it composed, when its words settled, when the tick fired and why, how long it waited
behind the previous tick, the compose's prompt and reply sizes and model, the
apply time, the edit and block counts, how many ticks merged into it, and the
settled-to-written total — plus the hypothesis that line's shape settles. It
holds no words: sizes and counts only, because the transcript beside it is
already the record of what was said. The median and worst are carried into
the one-line meeting summary. `CW_NOTES_TIMING=0` turns the file off; it is
on by default because the at-stop quality report reads it, and a measurement
that exists only when somebody set a flag is one nothing downstream can rely
on.

**Three spoken clocks, because a turn is not a sentence.** A row dates its
words three ways. `spokenAt` is the oldest turn a tick names, taken from that
turn's FIRST frame; `lastSpokenAt` is the last word the tick carries; and
`firstSpokenAt` — added 2026-09-18 — is the earliest word THIS tick carries,
which is the one the ten-second goal is about. The three differ because a
turn is one person talking until they stop: a ceiling tick reached four
minutes into a monologue carries a tail, while `spokenAt` still points at an
opening whose words were written three ticks ago. Measured on a 20-minute
synthetic meeting with no pauses in it, the same ticks read 13.0s on
`spokenAt` and 7.3s on `firstSpokenAt` — the 12s median wait reported from the
15 September meeting was that gap, not a queue. `firstSpokenAt` is dated from
`NotesTurn.fromWord`, which the ticker sets on a carried chunk, against the
per-frame word counts the session keeps; it is null on an engine that reports
no word offsets, exactly as the other two are.

**Stopping is the third thing that fires a tick, and the only one that carries
unfinished words.** Both clocks need the meeting to keep going: the sentence
somebody is in the middle of when they press stop is waiting on a tick that
never comes, and "wait for the next tick" is advice with no next tick behind
it. So `end()` runs a final pass over everything the meeting has — the turns
that settled since the last tick, and the latest partial of every turn that
never settled, each flagged `partial` and ordered after the settled ones. The
composer is TOLD they are fragments (`[unfinished — the recording stopped
mid-sentence]` on the line), because the alternative to saying so is a
note-taker reading a cut-off clause as a finished point. The record is
unaffected: only settled turns reach the JSONL, so the durable transcript
still keeps what a turn became rather than what it looked like mid-flight.

Two engine behaviours already covered most of this and hid the gap. The
microphone path's `close()` sends `Terminate` and waits for the flush, which
settles the open turn before `notes.end()` runs, and the mock engine settles
its open turn on close for the same reason. Neither is a guarantee: the flush
has a timeout, a dropped socket has no flush at all, and the bot path's turns
settle on a vendor event that a stop can precede. The final pass is what makes
the last sentence survive all three.

**Every meeting says what it came to, in one line.** At the stop the session
reports `ticks`, `turnsSettled`, `turnsComposed`, `turnsLost` — settled
turns no successful compose ever carried — `ideas` (seen, lost, retried),
and, when the meeting was measured, the median and worst settled-to-written
wait; `meeting-notes-doc.ts` logs it
(`console.error` when anything was lost, `console.log` otherwise). It exists
because a meeting reported as "skipping chunks" left NOTHING in the log to
check the claim against: the pipeline spoke only when a stage threw, so a
meeting whose notes covered half of what was said read exactly like a healthy
one, and the zero occurrences of every failure signal proved nothing about
coverage. It is a summary and not a tick log on purpose — a line per tick is
hundreds per meeting for a number nobody reads while the meeting is fine.
`turnsComposed` may run one ahead of `turnsSettled`, because the final pass
carries a sentence that by definition never settled.

**And the first note gets a line of its own** when it lands:
`[meeting-notes] <doc> meeting <id> wrote its first note <ms>ms after the
meeting started`. It holds ids and a duration only. The tick timings start at
the first pause, so until this line a slow first note looked the same as a
quick one.

**The notes a meeting is judged on are the blocks it WROTE, not a section.**
Whole-doc note-taking files each note under the heading for its topic,
wherever that heading already is, so a meeting on a prepared document opens no
section of its own. Every reading keyed on a heading id then reads the tail
and misses the rest: a real run on 2026-09-16 read 4 bullets and skipped the
182 the same meeting had written elsewhere, and reported coverage over the 4.
The address is now `notes-written.ts` — the note-taker's own authorship marks
anywhere in the doc, union the section it opened, with the heading each note
sits under brought along so the structure checks still see topics. The union's
two halves cover each other: the marks find notes under somebody else's
headings, and the section finds notes whose mark a person's edit or a markdown
round trip took off. The at-stop quality pass and the tidy-up's
"(unconfirmed)" scan both read the notes this way, and the rerun report prints
the coverage reading over each slice so the change of definition is visible
beside the change in the notes.

**And a reading that FAILED is a third state, not an empty one.** Both halves
of that address can fail together. A prepared document gives the section half
nothing to name, and `releaseNotesAuthorship` drops every mark at the start of
every recording LEG, so a leg that composed nothing new has no marks either —
and the reading that comes back is indistinguishable from a meeting where
nobody wrote a word. Every check over empty notes then reports zero of
something, which is obviously nothing; coverage reports 100% of everything,
which reads exactly like a verdict. On 2026-09-15 one meeting's quality item
was filed seven times on one doc with one headline, the denominator climbing
15, 33, 75, 160, 199, 262, each one saying 100% of what was said had reached
no note. 172 notes had been written; the arithmetic was right every time and
the divisor was broken. So `readMeetingNotes` answers `notes` or `unreadable`
rather than a string: a reading that claimed nothing in a document that HOLDS
TEXT is `unreadable`, a document with no text in it at all is the genuine
zero, and `notes-quality-coverage.ts` turns `unreadable` into a null count
and a null share instead of a percentage. A meeting in that state raises
`notes-unread` — "this meeting's notes could not be read" — and never
`coverage`; it raises it only at `MIN_IDEAS_FOR_COVERAGE`, the floor a real
coverage verdict needs, because below that there was no verdict to reach from
any reading. The record on disk carries `coverageSource` so it cannot be read
back as a real zero, and the week's rollup leaves it out of every
notes-derived total, counting it under `coverageUnknown` instead.

**The marks do not last a meeting, so the meeting keeps its own list**
(`notes-written-blocks.ts`, 2026-10-04). Every recording LEG releases every
mark when it starts, and a reconnect starts a leg. So after a dropped socket
the first leg's notes read as nobody's, and the stop read only what the last
leg wrote. On a person's own doc, where the notes sat under the doc's
headings and the meeting had opened one heading of its own, that reading held
one heading and one bullet: the stop filed "79 of 79 things said reached no
note (100%)" beside "0 of 74 notes landed over a minute late". The two
numbers read different records. Lateness reads `<meetingId>-timing.jsonl`,
which every leg appends to; coverage read the doc's marks, which only the
last leg still held. Now, after every tick that writes and again at each
leg's stop, the ids of the blocks still carrying the mark are added to
`<meetingId>-written.json` beside the transcript, and `readMeetingNotes`
reads those ids as the meeting's too. The record holds block ids only, never
words. It only grows: a block a person deletes is not found in the doc, and a
block a person edits is still a note the meeting wrote.
`notes-quality-legs-coverage.test.ts` reproduces the 100% from that cause
with a two-leg fixture meeting.

**A meeting on a person's own doc writes its notes to a doc of its own**
(`meeting-notes-target.ts`; the owner, 2026-10-04: "Put them in a separate
doc and don't mess up my original doc"). When a recording's first leg starts
on a doc that holds the person's own writing, the server mints a notes doc (a
huddle titled `<doc title> — meeting notes`, bound under the data dir and
filed on the source doc's board), appends one line to the original —
`Meeting notes: [<title>](<link>)` — and maps every read and write the notes
sinks make onto the new doc. The original's existing blocks are not touched.
*The person's own writing* is any block with text that is not a heading, does
not carry the note-taker's mark, and is not a block any meeting on that doc
recorded writing. Headings alone do not count, so a new doc holding only its
title, a huddle seeded with its topic, and a calendar meeting's doc keep
writing in place. A huddle or a calendar meeting's doc (an alias of the exact
shape `meetingDocAlias` mints, `isMeetingDocAlias`; a person's doc can be named
`meeting-…` too) never redirects whatever it holds: notes
written there before this change, or after a stop, carry no record of the
meeting that wrote them and would otherwise read as the person's. The choice
is made once per meeting and kept in `<meetingId>-notes-doc.json`, so a
resumed leg writes where the first leg did. The transcript, the timing log,
the heading record and the quality item stay keyed by the doc the meeting was
started on. The planning interview (`spoken-reply/interview.ts`) writes
answers into a doc's own sections on purpose and does not use the notes
sinks, so it is unchanged.

**A Record press on the page goes to the notes doc before anything records**,
so the reader watches the notes land in the editor in front of them. The strip
sends `handoff` on a first microphone start. On a doc holding the person's own
writing, the relay then opens no meeting: it asks the notes sink to mint and
link the notes doc (`NotesTargets.handOff`) and answers `notes_doc` with its
board path. The strip lets the microphone go, and the doc page swaps in place
to the notes doc with `?huddle=1&mode=<the chosen mode>&continue=1`. That page
starts the recording at once, in that mode, without asking again. The notes
doc is a huddle, so that meeting writes in place, and its transcript, tidy-up
and live zone are an ordinary huddle's. Nothing is recorded on the original,
which gains only the link. A second press on the same doc within
`HANDOFF_REUSE_MS` (ten minutes, counted from the last press), or at any time while a meeting is recording
on that notes doc, gets the same notes doc, whether it comes from another tab,
a retry after a drop, or Back and Record again. The notes doc's one-recorder
claim then refuses a second recording, and no second link line is added.

The server-side redirect above is still how the other starters work: a client
that does not send `handoff`, a mic-plus-Mac-audio capture (the share picker
needs a press the next page cannot replay), and the Recall bot. The tidy-up of
such a meeting reads `<meetingId>-notes-doc.json` from disk and reads and
writes the notes doc (`redirectNotesStore`), and refuses with 409 while either
the original or the notes doc is recording.

Known gaps in the notes-doc redirect:

- **The live map is per process and per doc.** The sinks' doc-to-notes-doc map
  is held in memory, keyed by the doc alone. After a server restart, a writer
  that runs once the recording has stopped (a speaker rename over REST, a late
  tick) reaches the original doc rather than the notes. And because the map
  holds only the latest meeting on a doc, a rename for an older meeting can
  land in the newer meeting's notes doc.
- **The hand-off's link record looks like a meeting's file.** A hand-off has
  no meeting yet, so the link line's written-blocks record is stored as
  `handoff-<notesDocId>-written.json` in the source doc's per-meeting
  directory, under an id that is no meeting's. The only reader today is the
  written-blocks scan, which wants it; a future reader that took every
  `*-written.json` there for a meeting would find one with no transcript.

**What stops the re-filing is comparing the VERDICT, not the words** —
`notes-quality-verdict.ts`. The filer holds what its standing item says and
revises only when a later leg says something else. Comparing the rendered
words was the first version and could not work: every leg hears a longer
transcript, so any count the item's detail interpolates differs at every stop
while the reading says the identical thing, which is the 2026-09-15 shape
exactly. Comparing the FLAGS was the second, and fixed only the unreadable
path — `buildFlags` puts numbers in the text of the other six.

So the verdict is the bars crossed, the counts behind them compared exactly,
and the RATES behind them compared to within `REVISE_RATIO_BAND`. **A ratio
moving is the denominator talking; a count moving is the meeting talking.** A
second repeated bullet is a second defect and revises; an uncovered share
drifting from 55% to 60% while the note-taker does exactly as well as before
does not. The band is ten points, against a measured noise floor: a synthetic
six-leg meeting with the hit rate pinned moved the rounded share on 823 of
1,000 leg transitions, by a median of 2 points and a 90th percentile of 6 —
and banding it turns those 823 revisions into 54.

**And the band is measured against the value on the ITEM**, not against the
previous leg. Against the previous leg, 55, 59, 63, 67 clears the band three
times in a row and never revises, leaving the item twelve points out of date;
against what the item says, the fourth leg crosses and revises once.

**Coverage is counted twice, because there are two ways to lose a meeting.**
`turnsLost` counts turns the composer never SAW. `ideas` counts what it saw
and wrote nothing about — the complaint a reader actually makes. The second
number is `notes-idea-coverage.ts`: settled speech is cut into sentences,
a sentence with enough content is an idea, and an idea the notes do not carry
is offered back on the NEXT tick as its own prompt section (`missed` — a
second look, deliberately not dressed as new speech, or the mention
provenance a tick stamps would gain a turn nobody spoke in it). Missed twice,
it is counted lost. One retry and not three, because the words ride the
prompt and an unbounded queue of them is the uncapped carry-forward that once
grew a meeting's prompt without limit.

The runtime check is LEXICAL — content-word overlap, stemmed — and its errors
are asymmetric on purpose: a paraphrase it cannot recognise costs one cheap
retry, while an idea wrongly called carried is silently counted covered, so
the threshold is set to over-count misses. The real number is measured over a
corpus by `bun run notes:eval`, whose lost-idea rate is judged per idea
against a ground-truth list written once beside each fixture
(`scripts/notes-eval-ideas.ts`, hand-correctable JSON) and **fails the run
above 5%**. Unlike every other rate in that harness its denominator is fixed
rather than re-derived, which is what makes it a gate rather than a reading.
The corpus is two halves: AMI excerpts, committed; and this machine's own
meetings, which `scripts/notes-eval-prod-corpus.ts` writes OUTSIDE the repo
and refuses to write inside it (`--corpus <dir>` reads them). Only counts and
rates ever come back from that half: an example line is a line of somebody's
meeting restated, so the harness withholds every example — lost ideas and
failed bullets alike — whenever the corpus resolves outside this repo.

**The report reads the meaning once the meeting is over** (2026-10-28). The
lexical check read 0-3% uncovered on four replayed meetings where a judge
found 11-24% of the ideas missing, so a meeting that lost ideas was never
reported. Matching against one bullet rather than the whole notes did not
help: a model-written list of each meeting's ideas scored worse than the notes
themselves. So the quality filer's `amend` step runs `notes-coverage-judge.ts`
at its commit, after the last leg: one Haiku call per ~3,000 characters of
speech lists the points that stretch made and says which no note carries, and
its share replaces the lexical one on the item, with the `coverage` flag at
the goal's one-in-twenty. It runs once per meeting, not per leg; on the four
replays it cost under three cents a meeting. `CW_NOTES_COVERAGE_JUDGE=0` turns
it off.

**A tick sees the speech just before its own** (`notes-recent-speech.ts`,
2026-10-28). The ceiling cuts a long answer into slices, and the third slice
of a status round-up read alone is fragments with no subject: replays showed
a finished item noted as pending and the second half of an answer filed as a
new topic. The previous tick's speech, cut from its end to 600 characters,
rides each prompt after the outline, marked as already noted.

**CI runs the smoke slice once a day, not once a push.** It is the only
thing in this repo's CI that spends money, and Bryan's bar is a dollar a
day — a per-PR job cannot promise that, because it costs whatever the day's
traffic happens to be. One run measured 7 model calls and $0.0313 on
2026-09-09, so the daily budget is about thirty times the bill; the headroom
is margin for a fixture growing, not an argument for running it more often.
The promise is enforced rather than estimated: `--max-usd` aborts the run the
moment its priced token usage passes the cap, and CI passes 1. A run that
stops that way prints what it spent and exits 1 saying that nothing it
reports is a verdict, because the meetings it never reached were not
measured. `workflow_dispatch` is how somebody changing the prompt runs it
before merging rather than waiting for the cron.

**The bar is not met today, and the reason is arithmetic.** Measured
2026-09-08 on `claude-haiku-4-5`, the rate is 40.7% over the eight AMI
meetings (852 ideas) and 44.3% over three of this machine's own (300 ideas).
Removing the prompt's per-tick edit ceiling moved the worst meeting from 57.3%
to 46.8% and its notes from 51 bullets to 61, so wording is worth about a
tenth of the gap and no more. The rest is a collision between two things this
document asks for at once: that meeting contains 171 distinct propositions,
and a doc that stays glanceable holds a few dozen bullets. Either the notes
grow a layer that holds detail without showing it, or the ground truth stops
counting propositions a good note-taker is right to compress away. The gate
stays at 5% and stays red until one of those is decided; a bar moved to fit
the measurement would measure nothing.

**What holds all of this is a coverage audit, not more unit tests.** The ways
a meeting loses words are spread across the ticker's delta, the compose
chain's carry, the composer's own reply and the batch that applies it, and
each has tests that pass while the meeting as a whole drops a
stretch of conversation. So `notes-turn-coverage.test.ts` runs a scripted
three-minute meeting through the tick harness and asks of every settled turn
whether the notes say anything about it: the script declares, per line, either
the note it should produce or the reason it is filler, and a line with neither
is a failure that names the sentence. The script ends mid-sentence, which is
how a person stops a recording — so the audit reports the interrupted turn by
name when the final pass regresses.

**The write is a batch of block edits, and a person can type in the section
while it runs** (owner, 2026-08-30: *"destroyed my notes"*). The write he said
that about deleted the whole section and re-inserted the composed string, so
every tick ate what he had typed since the last one. What replaced it was a
merge: the composer returned the whole notes every tick, and a planner beside
the doc worked out which items were the agent's and diffed the rest in. That
is gone too — a real meeting broke it, in the way described at the end of this
section — and the doc itself now answers the question the merge existed to
answer.

**A tick reads an outline and answers with edits.** `prose.readOutline` walks
the doc and returns one entry per addressable block: its id, its kind, its
text, the heading above it, and the agent that wrote it. The composer is handed
that table rather than the section as prose — deliberately, because a model
handed prose answers with prose — together with the new speech, and returns a
short JSON list of edits addressed to those ids: `insert_under_heading`,
`insert_at_end`, `replace_block`, `delete_block`. `prose.applyBlockEdits`
applies the whole list in ONE Yjs transaction, so a reader watching the doc
never sees half a tick and a failure halfway leaves no half-batch behind. An
edit naming a block somebody deleted mid-compose reports `unknown-block` and
the rest still lands. The reply now grows with the TICK rather than with the
meeting, which is what took late ticks out of the composer's token ceiling.

**Ownership is an attribute on the block, and the doc maintains it.** Every
block the note-taker writes carries `cwAuthor: meeting-notes`
(`prose-identity.ts`), alongside the `cwId` that addresses it.
`clearAuthorshipOnPersonEdit`, installed by the doc store on every live doc,
removes that attribute the instant a person-origin transaction touches the
block. So "is this still mine?" and "has a person touched it?" are one
question with one answer, held on the block itself, and it is the answer
`applyBlockEdits` consults: a `replace_block` or `delete_block` naming a block
still marked the note-taker's applies directly, and anything else becomes a
redline suggestion through the same `suggest-ops.ts` path the assistant uses
everywhere else, authored as "Meeting Assistant". Accepting it is the person's
move; what serializes to disk until then is their words. Nothing on this path
can destroy words the note-taker did not write — not as a rule the model is
asked to follow, but as the only thing the write verb can do.

**The section is remembered by BLOCK ID.** The session stores the id of the
heading its meeting opened — learned from the outline as the level-2 heading
its first batch added — and re-checks each tick that the block is still there
(`NotesHeadingMemory` in `meeting-notes-doc.ts`). Only a heading that has been
DELETED makes it open a new one, and a new recording opens its own section
below whatever the last one wrote — it carries a new meeting id, and the
memory is keyed by meeting. A person RENAMING the heading is a non-event,
which is exactly what authorship alone could not deliver: renaming is a person
edit, so it clears `cwAuthor` on the very heading the meeting is still writing
under.

**And the memory outlives the process.** It used to be in process only: a
restarted server remembered no heading and opened a second `Meeting notes` on
its next tick, which split one conversation across two sections — and this
repo deploys mid-day, so it happened for real. The id is written beside the
meeting's own transcript as `<meetingId>-section.json`
(`notes-heading-store.ts`), with the map in front of it as a cache, so a
meeting that ticks again after a restart writes under the section it opened.
The store holds a doc id, a meeting id and a block id — no words — and never
throws: a record that cannot be written or read leaves the note-taker exactly
as it behaved before the file existed. `beginMeeting` clears only the cache,
because a session starting under a meeting id the store already knows IS that
recording coming back.

**A person and a tick may write in the same second.** There is ONE live Yjs
document per file. The browser reaches it over the collaboration socket and the
server-side edit verbs reach the same in-process object; both produce Yjs
transactions on it, and the CRDT merges them. So a keystroke and a tick landing
together both apply, and neither waits for the other. The tick does not depend
on the document standing still while the model thinks, either: it reads the
outline at its start and addresses blocks by id, so a block that has moved is
still that block, a heading renamed above it still holds the same id, and a
block the person has since typed in is no longer the note-taker's to rewrite —
the edit that names it arrives as a proposal on what they now have. The
stale-compose race that the merge needed a `basedOn` snapshot of the section to
catch has no way to occur here, and there is no such snapshot any more.

**What the real meeting did, and why none of it can recur.** The merge kept its
ownership in a ledger keyed by the Yjs element, persisted to
`<dataDir>/meetings/<docId>/notes-ledger.json`. The browser's list-join plugin
merged adjacent lists on server-originated changes as well as local ones, so as
soon as a tick wrote bullets beside an existing list the note-taker's own
bullets were re-created under fresh identity. The ledger no longer recognised
them, the next tick wrote the topic again, and one real meeting came out with
fourteen bullets repeated up to three times, a heading that landed as a
paragraph, and about a minute of lag. The same meeting grew a second "Meeting
notes" section under the first, which came from the other half of the old
design — the section was found by its heading TEXT — and is what the remembered
heading id above closes. Three changes close the identity half.
`list-behavior.ts` leaves remote transactions
alone, so the plugin re-creates nothing the server wrote. `applyBlockEdits`
GROWS an adjacent list of the same type instead of splicing a second one in
beside it, so there is nothing left for a joiner to join. And identity no
longer depends on an element surviving at all: an id travels inside the
`.ydoc`, and a block that really has gone reports `unknown-block` rather than
being quietly written a second time. The ledger's file is neither written nor
read now; folders from before the rebuild still hold one, and nothing removes
it.

**The browser has to declare the two attributes, or none of this holds.**
y-prosemirror's `updateYFragment` strips every Yjs attribute the ProseMirror
node does not carry, and counts an attribute it has never heard of as a
difference worth rewriting the block over.
`packages/workspaces-app/src/block-identity.ts` is a Tiptap extension whose
only job is to declare `cwId` and `cwAuthor` as global attributes; deleting it
silently undoes the whole design from the editor's side.

**Neither attribute survives a round trip through markdown, and that is the
right answer.** The `.md` on disk has nowhere to put them, so a
reparse-from-disk re-mints ids and drops authorship. A doc that came back off
disk is one nobody can prove the agent wrote, and an agent that cannot prove it
wrote something does not get to rewrite it.

### What a note may link: the board, searched per tick

A note-taker links the ticket somebody just named. Doing that needs the board,
and the board is hundreds of tasks — handing all of them to every tick would
cost more prompt than the notes. So the catalogue is assembled ONCE per
meeting (`resolveReferences`: every open task with its `taskCaptureUrl`, every
doc the board holds with its `docLookupUrl` and the date it last carried a
meeting) and SEARCHED per tick (`notes-references.ts`). Only what this tick's
words actually named reaches the prompt, with its URL, and the composer's job
is to write the link rather than to recognise the name.

**The matcher favours precision over recall, deliberately.** A link to the
wrong ticket is a claim, in the room's shared record, that this discussion was
about that work — and nobody rereading the notes can tell it was a guess. A
missed link costs a reader one search. So a match needs a contiguous run of
the title's own significant words: three words is distinctive by itself, two
only when they are half the title or more, and one only when it is eight
characters or longer. That coverage rule is what refuses "meeting notes" as a
match for a six-word task about meeting notes — the pair every task on a board
about this product shares. Words are stemmed on both sides, because a board
writes "Export dialog forgets the chosen range" and the room says "the export
dialog's forgetting the chosen range".

Four references per tick, at most. Tasks the capture pass FILED from this
speech arrive separately as `taskLinks`; these were merely mentioned, and most
ticks name none.

### "Link that to the existing task" — the loose matcher, and the question

The precision bar above is right for a task nobody asked about, and wrong the
moment somebody asks. "Link that to the existing task" is a person saying they
know the task exists; answering "no contiguous run of significant words" to
that is a refusal to look. And the ask is exactly when the description is
loosest — a person who could quote the title would have quoted it.

So there are two matchers with opposite bars, and which one is allowed to
answer depends on whether anybody asked (`notes-link-intent.ts`, deterministic
and testable with no model in the loop):

- **Asked.** `detectLinkAsk` reads a link verb followed by a task noun
  ("link that to the ticket", "hook this up to the card"), and refuses when
  the noun is preceded by *new* / *another* / *separate* — "file a new ticket"
  is the capture pass's job, not this one. The rest of the tick's words then
  go through `scoreRelatedWork`, the SAME scorer behind the board's
  `find_related_work` verb, over the task titles AND their bodies. The ask's
  own vocabulary is blanked out of the query first, or a task called "Task
  capture" outranks the subject in every sentence containing the word "task".
  The top task is linked when it clears a low bar and beats the runner-up by a
  margin; a near-tie is not guessed at, it is offered.
- **Not asked.** Nothing. No scoring runs at all.

**The unasked half was removed on 2026-09-08.** A task that merely scored well
used to be written into the note as a question. One planning huddle came out
with twelve of those on a single bullet and four on another, and the owner's
verdict was *"just a bunch of garbage… I did not ask for any tickets to be
attached"*. Every question the note carries now answers something somebody
said out loud.

**An ask is still never answered with silence.** An ask that finds nothing
clear leaves the shortlist in the note as questions, so the room can see what
was considered. That is the difference from the strict matcher, which is
silent by design.

**A question is a link, not a caption.** It is written as ordinary markdown
pointing at the task, with `suggest=1` on the href
(`core/note-suggestion.ts`) and the words "related: <title>?". So it survives
the `.md` on disk and a browser with no script running, it opens the right task
either way, and in the editor one tap turns it into the citation it was asking
about — the link the reader touched is the link they are left with, which is
why it needs no chip and no confirm step. Suggestions are appended
deterministically AFTER the composer returns, never asked of the model: a
marker the model has to spell exactly is a marker it will eventually spell
wrong.

**Every link a tick writes is undoable.** A spoken link puts a
`{kind:'doc'}` ref on the task (`spokenLinkRef`, the same shape the note's own
undo control deletes), and the task's backlink is computed from that ref rather
than stored beside it — so removing the ref removes both sides at once. The
control sits beside the link in the notes and appears only where the doc
actually holds a ref, which is why its presence always means there is
something to take back. Undoing removes the link, not the words: the composer
weaves a task's title into the middle of a sentence, and deleting the text
would take a clause of somebody's meeting record with it.

### A rename reaches backwards (owner's call, 2026-08-29: "rewrite them")

Naming a voice mid-meeting fixes the notes ALREADY in the doc, not just the
ones still to come — a transcript where the same person is "Speaker B" above
the rename and by name below it was the thing to avoid. Two moving parts:

- A `NotesRelabel` goes to the sink, which calls `relabelNotesSection` on the
  doc. That is a **targeted in-place replacement**, not a section rewrite: it
  changes the exact token ("Speaker B") on word boundaries, only in blocks the
  note-taker wrote and no person has since touched
  (`prose.blocksAuthoredBy`), carrying each site's marks. A rename is a
  two-word correction and costs two words.
- It is queued on the **compose chain**, behind anything in flight. A compose
  that started before the rename read an outline still saying the old name and
  will return edits written the old way; the rewrite has to land after it.
  Nothing has to be rewritten in the session's own memory, because it keeps
  none — every later tick reads the renamed outline back from the doc.

**Why not a section rewrite.** Replacing the section from a string the server
composed would discard whatever the person had typed inside it since the last
tick. No tick writes a section wholesale any more, so a rename must not become
the one remaining way for the note-taker to overwrite somebody's writing. Two
things put it out of reach: the scope is the blocks the agent still owns, and
the sweep narrows to those as well — it used to rewrite the words "Speaker B"
anywhere in the section, a person's own sentence included, and a person's
sentence is theirs. The tests fix a doc whose body says "Speaker B" three
times and assert all three survive.

Renaming an already-given name works the same way, because the rewrite reads
the OLD DISPLAY NAME (what the composer actually wrote), not the raw label —
"Devi" → "Devi Raman" replaces "Devi".

**Two voices with the same name narrow the rewrite, they no longer refuse
it.** Display text used to be the only handle the notes gave, so if both A
and B were called "Alex", "Alex" in the notes did not say which and
correcting A to "Sam" would have silently reattributed B's words; the session
detected that and skipped the retroactive part entirely. Tagged mentions have
their own handle — the label in the href — so the tag rewrite runs
unconditionally and only the UNTAGGED text sweep is skipped when the display
name is ambiguous (`rewriteUntagged: false` on the relabel). The session
still reports through `onError`, now saying the rename reached only tagged
mentions. The forward mapping always held: that voice's later turns compose
under the new name.

**The pill a person actually sees is the live zone's, and until 2026-09-09 it
was inert.** The strip's tag has been a rename button since 2026-08-31, but
the strip renders NO turns while the provisional zone exists (`renderTurns`
bails on `liveZone` — the same words in two places read as two meetings), and
the zone is mounted on every markdown doc. So on the iPad the only pills on
screen were the zone's plain spans: the affordance was real and sitting on the
surface nobody was looking at, which is the second half of "no ability to edit
the speaker names". The zone's pill is now the same two-element control the
strip's is — a button whose padding is the target, a span carrying the pencil
and the dotted underline — given a `nameSpeaker`, and the span it always was
without one (a bot meeting, or any mount with no rename channel). It renames
through the strip, because which channel a name travels on is the strip's
question, not the zone's.

**And the notes' own tag menu renames the voice**, which is the only rename
surface that outlives the capture: the zone is gone with the meeting and the
strip's row with it, so a tag in the notes is where a person meets a voice
still called Speaker A. "Rename <name>" sits below a rule under *Nobody* —
the rows above answer "who said this", it answers "what is this person
called" — and hands the answer to `MeetingStripHandle.renameSpeaker`, which is
the socket while one is open and the HTTP route once it is not. The menu
rewrites nothing in the document for it; the server's relabel does that, for
every mention of the label. A refusal is said in the menu rather than
swallowed — which is why the strip **waits for its own read of the meeting
record** before deciding it has no meeting to address. On a first open the
strip and the menu are two requests for that one record, the menu's can
answer first, and a rename refused because an id had not landed yet would
report a refusal the server never made.

**A rename works after the meeting too, and the strip keeps a surface for
it** (2026-08-31; from a real two-voice test: labels arrived, and Bryan found
"no ability to edit the speaker names"). The socket is the live rename
channel and it dies with the capture — which is exactly when a person on the
recording device gets around to the names. So: every pill carries a pencil
(hover cues are nothing on an iPad); when the strip goes idle its caption
line becomes the CAST — "Tap a voice to name it:", every label the meeting
showed, not just the three turns still on the window — seeded from the
meeting record on a doc opened after its meeting ended; and a tap with the
socket gone posts to `POST /workspaces/:workspaceId/docs/:docId/meetings/:meetingId/speakers`,
which validates the label against what the meeting carried
(`MeetingStore.nameSpeakerLater`), appends the same index line a live rename
writes, and routes the same `NotesRelabel` through the same sink. On a LIVE
meeting the store refuses, because the rename must also rewrite the
composer's memory of what it wrote; the route then hands the name to the
relay holding the meeting (`MeetingRelay.nameSpeakerLive`, or the bot
relay's), which makes the same two calls a `name_speaker` frame makes, and
reads the name back off the record — a meeting that stopped under the
hand-off falls through to the ended path instead of answering 200 with
nothing saved. 409 is left for a live meeting no relay here holds, and for a
label ANOTHER meeting on the same doc also carried: a tag names a label but
not its meeting, and the rewrite is keyed on the label across the doc, so
that rename would rename the other meeting's voice too. The decisions are
`meeting-speaker-rename.ts`. The route needs edit, the same role as the
audio socket's `name_speaker`. A name the server refused is reported in the
menu — a name that only ever landed on screen reads as saved.

**The note-taker names voices too** (`notes-speaker-names.ts`). While a voice
has no settled name, each tick asks the composer, in the call it already
makes, whether the speech shows who it is: a voice saying its own name, or
answering to one. The reply is a claim and the module judges it. A name nobody
said is dropped, and so is a surname nobody said, unless the full name is on
the board's key terms or the invite tied to the meeting (compared on the
server, never sent to the model). A name settles when the voice says it of itself, or on a
second tick that supports it; until then it is saved and shown as "Alice?".
Both go through the rename above, so earlier notes follow. A name a person
gave is never changed. When a second voice settles as the person a first was
guessed to be, the first goes back to having no name. When another meeting in the same doc has a voice with
the same label, a settled name is used from there on, no earlier note is
rewritten and no guess is made: the tags cannot tell the two voices apart. A
name found this way is not carried into the doc's next recording.

**The menu offers the calendar's names** (`meeting-attendees.ts`,
`speaker-invited.ts`). The event is the one that was running when the
recording started, tied to the meeting by its Join, then by its call link,
then by its title; with no tie, every event at that hour is offered under its
own title. That is for the owner's own signed-in page (`ownerPageReads`).
Anybody else who may name voices sees only an event tied by its Join or its
link, and a caller that names an agent is refused. People who declined are
left out and no address leaves the server. It reads the connected calendar,
else the owner's own through the broker's Google grant. With neither, the
meeting list carries no `calendar` flag and the menu has no section. Nobody is named from an event without a tap.

**A name given anywhere reaches every open page.** Every path that names a
voice ends in `MeetingStore`, whose `onNamed` sends the recording page a
`speakers` frame and the doc's pages a `meeting.speakers` event with no name
in it. An open menu reads the roster again. The MCP child drops it, as it
does every `meeting.` event.

The strip is gone (PR 1445); the notes page's speaker-tag menu is now the
only rename surface, and its Rename row rides this route live or not
(`doc/doc-speaker-menu.ts`). PR 1445 removed the strip without giving the
menu another rename, so from then until this fix the row did not render at
all — the "I can't edit speaker names?" report of 2026-12-16.

### Speaker tags: attribution the notes can carry

A tag is a markdown link whose href names the voice —
`[@Devi](speaker:B)` — so the visible half is the name and the durable half
is the LABEL (`packages/core/src/speaker-tags.ts`). The shape was chosen
because a meeting doc is a live Yjs doc that flushes to a `.md` on disk: a
link is ordinary markdown and an ordinary Yjs `link` mark, so attribution
survives the round trip and rides through an edit the way bold does. A mark
invented for this would have been lost on the first flush.

- **The composer proposes, the server disposes.** Tags come back from an LLM,
  so every composed section passes `normalizeSpeakerTags` before it reaches a
  doc: a tag naming a label the meeting never carried is unwrapped to plain
  words (and reported), and a tag naming a real one is re-rendered from the
  name map rather than trusted to spell it. Same law the task capture's
  `requester` is held to — a model-claimed attribution must name something
  the tick's own transcript contained. Lines a PERSON wrote are passed
  through byte for byte: the outline says which blocks carry no author, and
  those lines ride into the check as its `protect` list.
- **A rename is keyed on the label, never the spelling.**
  `retagSpeakerInNotes` walks the `Y.XmlText` nodes of the blocks the
  note-taker owns and rewrites every run whose link href is `speaker:<label>`,
  in place, marks preserved — which is what makes two voices called Alex
  separable where the display-text sweep could not tell them apart. It runs
  AFTER the untagged sweep, and that order is load-bearing: an extension
  rename ("Devi" → "Devi Raman") leaves the old name inside the new one, so a
  sweep running second would find "Devi" inside the "@Devi Raman" the retag
  had just written and make it "@Devi Raman Raman". Sweeping first, the retag
  that follows canonicalises every tag for the voice and finds most of them
  already right. Contiguous delta ops sharing the tag's href are coalesced
  into one run before replacement, because a tag with an inner mark — half
  its name bolded — reaches Yjs as several ops and would otherwise be
  rewritten once per op.
- **A name loses its brackets on the way into a tag.** A display name is free
  text somebody typed, and a tag is a link: "Sam [PM]" written between the
  brackets produces `[@Sam [PM]](speaker:C)`, which no longer parses as a tag
  at all — the finder cannot see it, so every later rename silently reaches
  nothing and the attribution is frozen on that spelling. `speakerTagText`
  removes `[`, `]` and `\` for the tag only; the roster and the strip still
  show the name as typed. Removed rather than backslash-escaped because
  escaping is only safe if every writer escapes, and one of the writers is
  the doc serializer, which wraps EVERY link's text in brackets and escapes
  none of it — a pre-existing bug worth fixing on its own, but not one this
  feature should depend on. A name that cannot break the syntax is safe
  whichever path writes it. Found in the browser, reassigning a mention to a
  seeded "Sam [PM]"; the unit tests had only ever used plain names.
- **A suggestion may not re-attribute a person's note.** `canSuggestOn`
  refuses a rewrite that introduces a speaker label the target did not
  already carry, so the composer cannot attach a line someone typed to a
  voice in the room.
- **The editor renders a tag as a quiet chip, not a link.** Tiptap blanks an
  href whose scheme is not in `protocols`, so the Link extension is
  configured with `speaker`; `safeLinkHref` refuses the scheme, so a tag
  never navigates. Clicking one opens the reassign menu instead.
- **Correcting a tag is one mention, always** (owner's call, 2026-08-31:
  *"reassigning should just affect the one item being reassigned"*).
  `speaker-reassign.ts` rewrites the link mark under the finger and nothing
  else — not the turn, not that voice's other notes. The larger gestures
  ("…and every other note from this turn", reaching back into the
  transcript) are each a different promise about scope, and the narrow one is
  the promise nobody has to think about before tapping. The menu offers the
  voices from `speakerRoster` — the meeting's cast, each with the last thing
  it said, because "Speaker A" identifies nobody — plus *Nobody — this is not
  a quote*, which takes the claim off and leaves the words. It is a popover
  on a pointer and a bottom sheet under 560px.
- **The correction is an ordinary document edit**, dispatched through the
  editor the person is already in: same Yjs sync, same undo, same ~1s flush
  to the `.md`. Nothing about it reaches the server as a special verb, and a
  correction made a week after the meeting works exactly like one made
  during it — which is why the menu is mounted whatever the doc, rather than
  alongside the strip.

**A tag keeps its turns only if its block already had them.** The outline shows
each tag's full href, turns included, and a model writing a new note about a
voice copies the tag it can see. The stamping pass kept every claim a tag
arrived with, so in the huddle every note about one voice carried that voice's
first turn. A late reattribution of that one turn would then have moved all of
them. `normalizeSpeakerTags` now takes `claimsFrom`: the text the edited block
held before (nothing, for an insert). A claim that text does not carry is
stamped with this tick's turns, as a bare tag would be.

### A late correction lands on the mentions it can prove

The engine changes its mind about who spoke. A `SpeakerRevision` arrives
before `Termination` naming turns the whole-session pass relabelled, and
until now it reached only the turns still waiting on a tick — words already
composed kept the voice they were composed with, so a meeting could end with
its transcript and its notes disagreeing.

**A rename and a revision are different facts, and only one of them is about
a voice.** "B is Devi" is true of every mention of B, which is why the label
in the href was enough for it. "Turn 12 was not B after all" is true of one
turn, and `speaker:B` cannot say which of B's sentences a mention came from.

**So the href also carries the turns behind the mention** —
`[@Devi](speaker:B?t=10,12)`. Stamped by the deterministic pass, never by the
composer: the model's job is to say which voice, and everything a later
correction has to trust is supplied by code. A tag arriving WITHOUT
provenance is stamped with the tick's turns for that voice; one that already
has some keeps them: a mention the composer re-emits inside a `replace_block`
was not written from THIS tick's words, and restamping would move its
provenance forward to words it never came from. Past `MAX_SPEAKER_TAG_TURNS` (12) nothing is stamped: a
mention that could have come from thirty turns is not one a revision can
place, and saying so is cheaper than pretending.

Then, per mention, every turn behind it is asked what it is attributed to
now — a revised turn answers with its new label, an untouched one with the
label the mention already carries:

- **all agree on another voice** → the mention MOVES. Not a guess: every turn
  that could have produced those words belongs to that voice now.
- **all agree on nobody** → the claim comes off and the words stay, the same
  remedy `normalizeSpeakerTags` gives a voice the meeting never carried.
- **they disagree** → the mention is marked `unsure=1` and the session says so
  through `onError`. It belongs to one of two voices and the notes do not
  record which; a coin flip would put a name against words somebody else
  said, and silence would hide that the meeting no longer stands behind the
  name already there. The chip draws it — the warning colour and a "?" — so
  the doubt is visible to a reader and not only to a reader of the raw `.md`.
- **no provenance** → untouched. That is every tag written before this
  existed and, deliberately, every mention a PERSON has reassigned:
  `applyReassign` writes a bare `speaker:<label>`, so a human answer is never
  revisited by a machine pass. It also makes tapping the voice a mention
  already claims a real edit rather than a no-op, which is how somebody
  settles an unsure one.

Three things the plumbing has to get right, each tested:

- **The correction rides the compose chain**, behind anything in flight —
  same reason as the rename. That compose read the old labels.
- **One chain step per BATCH.** The engine sends a single `SpeakerRevision`
  and the adapter re-emits it turn by turn in a synchronous loop. Applied one
  at a time, a two-turn mention would be moved by the first revision and then
  found disagreeing with itself by the second.
- **A turn that has fallen back into `carry`** — its compose failed — leaves
  the batch and takes the new label into its retry. Correcting words nobody
  has read is nothing.

**In the doc the walk is scoped to the blocks the note-taker still owns**
(`prose.blocksAuthoredBy`), which a rename is not. What a voice is called is
true wherever it is written; a machine's second thoughts about who spoke do
not get to edit a sentence a person has taken over. That boundary used to fall
around an EARLIER meeting's leftovers in the same doc as well, whose turn
numbers start again from the beginning and could otherwise collide with this
meeting's. It no longer does: nothing releases authorship when a meeting ends,
so a previous sitting's bullets are still marked the note-taker's and still in
scope. What separates them now is the provenance each mention carries rather
than the scope, and that is worth checking rather than assuming.

What this still cannot do: a turn the revision gives a label to for the FIRST
time (a `PENDING` placeholder resolving) composed as untagged prose, and there
is no mention to move — the notes gain no attribution they did not have.

## Task capture ("file a ticket for that")

**Off the live path since 2026-09-18** (Bryan's call). The pass below cost the
note 1.6s at the median and 9.3s at the worst, in front of every compose, on
the way to a ten-second goal. `server-deps.ts` builds no extractor and
`bin.ts` passes none, so a live meeting makes one model call per tick and
files no spoken tasks, review asks, research placeholders or corrections.
Nothing is deleted: `meeting-task-capture.ts`, the `taskExtractor` seam on
`withServerNotesSinks` and every guard described here are intact, a caller
that passes an extractor still gets the pass, and `bun run meeting:rerun
--capture` replays the two-call pipeline for comparison. What follows
describes that pass, and is what restoring it would restore.

Each pause tick ALSO runs a task-capture pass (`meeting-task-capture.ts`)
before the compose: a second Haiku call — same dedicated-key consent, off
switch `CW_MEETING_TASKS=0` — extracts explicit task requests and references
to tracked work from the new speech. Find-or-create is guarded
deterministically (a model-claimed reference must share words with the tick's
own transcript; a request that duplicates open work links the task instead of
twinning it), because a wrong link is worse than no link. The pass reads the
same speaker-prefixed transcript the composer does and may return a
`requester` for a request — guarded on the same law, so it must be a voice
that tick actually carried; the created task's body then says who asked,
which is the half of "who said what" a task can still answer a week later,
once the strip is gone.

**Each pass also reads the tail of the one before it**, marked as already
read — the boundary between two ticks falls where the room went quiet, which
is nowhere near where an ask ends. Measured live, both halves: "…that is the
real cost" / boundary / "can you file a ticket for that one?" filed a task
titled *"file a ticket for that one, a small spike would do"*, and "we should
file tickets for the next few things I mention" / boundary / the things
themselves lost the ask entirely. The window is the previous tick's TAIL —
180 characters, six turns, the newest line clipped rather than dropped — kept
raw so a voice named since then reads under its new name. Marking is what
stops a second filing: the prompt says those lines were read last pass and
that every item must draw part of itself from the new ones, and the board's
own find-or-create folds a re-file into a link to the task the previous pass
created. Both the guards and the model see exactly the same window, or the
reference guard would reject the very matches the overlap exists to enable.
Cost, measured on the capture model with `count_tokens` rather than estimated
(`scripts/capture-overlap-cost.ts`): **+92 input tokens per tick** at a full
window — 43 for the standing instruction, 49 for the speech.

> **The tap is gone as of 2026-09-04, the payloads are not.** Bryan cut the
> pointer pill to a single Comment button, so nothing in the UI presses
> Research or Create Task; a reader asks for either inside the comment
> instead. Everything this section describes — the bodies, the placement, the
> routes, `runSpinoff`, and the whole spoken path — is unchanged, which is
> why the two verbs are still named below as what a spoken ask matches.

**A spoken request files what the same words tapped would file** (2026-09-01,
the mid-meeting-help board task, criterion 3). The pointer pill's Create Task and the
capture pass are one path with two triggers: both build the body with
`spinoffBody` and read readiness with `readyToWork` (`packages/core/src/
spinoff.ts`), and both go through `parseTaskCreate` — the parse every create
route runs — with `origin: {kind: 'doc'}` and the transcript's own line as
the task's quote. The first version hand-built its options and drifted from
the pill (a different body, a different readiness rule), and "create a task"
said aloud did nothing for a subtler reason: the pass scoped itself on the
doc's `setId`, which a huddle doc never has — it is HELD by a board workspace,
not owned by one. `withServerNotesSinks` now takes `boardOf`, wired to the
doc page's own back-target lookup, so the board a huddle's asks land on is
the board its back arrow points at. New tasks are attributed to the `Meeting
Assistant` agent actor and enter triage; a request judged actionable by the
model AND ready by the pill's rule is PLACED — `TaskStore.placeSpinoff`: the
goal of the task the doc BELONGS TO (a huddle started with `taskId` links
the doc onto that task, the ref `link_refs` writes; an open, worked owner
holding a listed goal), else the board's top active band (first in priority
order that is `todo` or `in-progress`, chores excluded), else chores — never
triage — owned by the lead when the seat is held, moved to `todo`, and wakes
the board's lead through `ReadyWorkNudger.taskReady`. The pill's Create Task
asks for the same placement with `spinoff: true` on its create, its origin
doc naming which huddle (Bryan, 2026-09-01: *"tasks were created in Backlog
and not automatically started"*). Every such task's body quotes the whole
line and links back to the doc (`spinoffDocHref`, core); the title is a
trimmed reading of the same words.
The composer never claims `in-progress` itself. A repeated mention links the task the board
already has (find-or-create on a normalized title, then two shared
significant words) rather than filing twice. The composer receives the resolved links and writes
plain markdown links into the notes; the doc editor's `TaskLinkChips`
decoration (workspaces-app) renders title + live status chip beside them,
refreshed on the board's `task.transitioned` SSE push, without ever touching
stored content.

**Retired 2026-11-09:** Bryan removed the Make Plan and Review floats from
meeting-notes docs ("They're really confusing"); a person asks for a plan
or a review in a comment. The paragraph below is the history.

**Make Plan shows on both huddle kinds** (2026-09-01: Bryan started a
discussion, reached a plan, and had no button). The plan gate's face rule
admitted only `huddleKind: 'plan'`; the plan-request route never refused a
discussion. And both floats' receipts — "Plan requested", "Review requested"
— read *no lead attached; answered when one joins* while
the seat is empty, off the lead banner's own answer (`LeadBanner.watch`),
because Bryan pressed Review with the agent offline and the receipt said
"waiting for your agent" as if one were coming.

## Acting on speech, not only recording it

Four more intents ride the SAME capture call — no router, no second pass, per
the 2026-08-30 decision *"One call per tick carries every intent"*. One reply,
one `items` array, a `kind` per intent, tasks parsed independently so a
malformed one never costs the others. The module is still called
`meeting-task-capture.ts`; its name predates most of what it carries.

**Detection is the capture call, not a keyword pass** (the approach written
down before criterion 4 was built): every ask is classified by the one Haiku
call the tick already makes, on the new lines plus the previous tick's marked
tail, so an ask that straddles a tick boundary ("Claude, can you ask the team
whether we" / boundary / "still need the tunnel") is read whole, and every
returned phrase is vouched against the transcript before anything files. What
the model is asked to read is the *shape* of an ask; what a phrase table
decides is only whether the speaker used one of the two cues below.

That division replaced an earlier one, and the earlier one is worth stating
because this doc argued for it: detection used to be the model's alone, on the
grounds that a regex "would catch 'can you research X' and miss 'go look into
that', which is most of how people ask". It is — and being caught was not
always wanted. The pass had no way to tell an ask from a thought said out
loud, so it guessed, and a guess is either an ask dropped or work started
before anybody asked for it. The convention below settles that in the room
rather than in the model.

**They are not symmetrical, and that is the design.** A LOOKUP only reads, so
a wrong one costs a link nobody wanted. A RESEARCH ask and a REVIEW ask each
address somebody — the lead — so each lands where that person reads. A
CORRECTION does neither: it *changes something already written*, so it is
the only intent whose guard cannot be finished in the capture pass at all.

### Now, later, or neither — the two spoken cues (Bryan, 2026-09-02 huddle)

The speaker says which kind of ask it is, and the assistant stops inferring
it:

| Said in the room | Read as | What happens |
| --- | --- | --- |
| "**Claude, can you** look into the retry loop" — the wake word, then "can you" / "could you" / "would you" | an ask for NOW | acted on during the meeting — research, lookup or review |
| "**Create a task** for the retry loop" opening the clause (also "make a task", "file a ticket", "add a ticket") | an ask for LATER | a task is filed, quoting the words, and nothing is started |
| "Bob, can you pass the water" · "we can add tasks later" · "the retry loop wakes the sync" | neither | a note, and only a note |

- **The prompt and the guard say the same thing, and the guard is the one
  that decides.** `ASK_CUE_PROMPT_RULE` teaches the convention; the phrase
  tables and the matcher are `meeting-ask-cues.ts`, and
  `parseTaskCaptureReply` re-checks every ask against them. A request the
  speech never cued with "create a task" is **downgraded to a note**, and so
  is a research, lookup or review ask with no "Claude, can you" behind it —
  the wake word is part of the rule, exactly as the table states it. The words
  still reach the notes composer and land in the doc — downgraded is
  recorded, not discarded.
- **Later beats now.** "Claude, can you create a task for that" carries both
  and is a request: the speaker named the artefact they wanted.
- **The wake word is part of the now cue.** The convention is literally
  "Claude, can you", and a bare "can you" is how people talk to each other:
  "Bob, can you pass me the water", "can you believe they shipped that on a
  Friday" and "sorry, could you repeat that" all read as asks to the assistant
  without it. The transcriber's near-misses count — "cloud", "clod", "claud" —
  because a convention that fails on a mis-hearing is one people stop trusting.
- **The later cue has to OPEN a clause, and its noun has to END the object.**
  So "we can add tasks to the sprint later" files nothing, and neither does
  "add a ticket TYPE for design work" — the first is a fact about the sprint,
  the second a sentence about the board's schema.
- **A cue licenses as many asks as its line asked for, within one pass, and
  is then consumed for the rest of the meeting.** The cue is a property of the
  ask, matched against the line the ask was quoted from, so a single "create a
  task for the retry loop" cannot license the tunnel and the sidebar the room
  mentioned next. Consuming it is what stops the overlap replaying it into the
  following tick, so it happens when the pass ends and not when the count runs
  out: a line that gave one of the two asks it carried is done anyway, because
  both of them were in that one window by construction. Skipping that step is
  a REPLAY — the same ask filed again next tick off the same line.
- **What a line carries is usually one thing and sometimes two.** "Claude, can
  you look at the retry loop **and pull up** last week's notes" is two asks
  said in one breath, and counting only the first dropped the second in
  silence. `nowCueAskCount` counts them off a coordinator followed by a verb
  AND by the word that proves the verb was one — an object or a particle.
  Both halves are load-bearing: without the verb, "look at the retry loop and
  the sync worker" reads as two asks about one; without the follower, every
  verb in the table is also a noun, and "and review comments" reads as a
  second ask. Erring high is not free either, because an uncounted-down cue
  is a cue the overlap can replay.
- **The cue line is still searched across the whole capture window.** The
  boundary problem the overlap exists for puts the cue and its subject in
  different ticks — "Claude, can you go and" / boundary / "look into why the
  retry loop wakes the sync" — so a cue with no words in common with the ask
  still qualifies. Spending, not adjacency, is what keeps that from being a
  licence to reuse it.
- **A PLURAL later cue stands, and its tasks must name something SPOKEN.**
  "File tickets for the next few things I mention" asks for however many tasks
  follow it, and was measured doing exactly that across a tick boundary, so it
  is not spent on its first ask. Spending is therefore not what bounds it, and
  for a while nothing was: in review one such cue licensed four requests, two
  of whose subjects nobody had said. So a request filed under a standing cue
  must clear `phraseSpokenOnTick` — the same spoken-subject guard research,
  lookup and review have always stood on, and the one intent that lacked it. A
  singular cue is exempt: it is spent on its one task, and a deictic "make that
  a task" names its subject nowhere.
- **A reference and a correction need no cue.** Neither is an ask: one names
  work the board already tracks, the other fixes a note already written.
- **What this deliberately gives up.** "Go look into that" and "ask the team
  whether we still need the tunnel" — the uncued phrasings the research and
  review rules were originally written around — now become notes. That is the
  convention working, not a regression, and it is the cost the owner accepted
  for a pass that no longer guesses.

### "Can you research that" — a placeholder in the notes, and the lead's errand

**The pointer pill's Research is a section in the doc, not a task**
(2026-09-01, after Bryan pressed it on prod: *"it just creates a task — does
not follow the flow in the mockups"*). `POST /workspaces/:workspaceId/docs/:id/research-request`
files an anchored thread on the selected line from the presser — the same
comment channel Make Plan and Review ride — and inserts `## Research:
<topic>` with a *Researching — in progress.* line as a top-level block after
that line (`researchPlaceholderMarkdown`, huddle.ts). The thread names the
section so the agent writes there and resolves the thread when it has.

The SPOKEN ask below still files the lead's task as well as the section: a
meeting has no selection to anchor on, and the task is what wakes the lead
through the ready-nudge channel. Both leave the same section shape.

The ask this catches almost never contains the word *research*: it is "go
look into that", "dig into why it does that", "find out what it would take".
So the prompt teaches the shape rather than the word, and the guard is the
transcript, not the model: `phraseSpokenOnTick` requires the returned topic's
significant words to have actually been said (two of them, or its only one),
which is the `requestMatchesCandidate` threshold and holds for the same
reason. A topic with no significant words at all — "that thing" — is dropped
rather than let through on an empty match.

What lands is **what the pointer pill's Research files** (2026-09-01,
superseding the 2026-08-31 "confirm before it is spent" gate — owner's plan:
*"the agent writes a placeholder section immediately, then fills it"*):

- **A task titled `Research: <topic>`, the lead's errand.** Filed through
  `parseTaskCreate` with `assignToLead: true`, exactly as the pill posts it:
  the board's lead owns it and it is `todo`, woken through
  `ReadyWorkNudger.taskReady`; with nobody in the seat it sits at `triage`
  owned by nobody — never by the asker, and never by the assistant. The body
  carries the question, who asked, the spoken line, and the name of the doc
  section the findings are expected in.
- **A placeholder section in the doc, at once.** `appendResearchPlaceholder`
  (meeting-notes-doc.ts) adds `## Research: <topic>` with one line linking
  the task, idempotent by heading, so the person who asked can see where the
  answer will land before the lead has started.

A second ask for the same topic — in the same tick or a later one — links
the task rather than filing a second one, on the board's own find-or-create,
and leaves the one section.

### "Ask the team whether…" — a review ask

"Ask the team whether we still need the tunnel", "can somebody check these
notes", "get the lead to review this": the same thing the Review float's press
files (PR #571), with the question attached. `fileReviewRequest` in server.ts
is one function for both triggers — a subject thread on the doc from the
meeting assistant (`spokenReviewComment`, huddle.ts) and the doc stamped
review-requested naming that thread, so the float shows the ask is open. The
guard is the transcript again (`phraseSpokenOnTick` on the question), and
"a question the room goes on to answer itself is not an ask" is in the
prompt. Deduped twice: within a tick by normalized question, and per meeting
in `withServerNotesSinks`, so a question repeated ten minutes later does not
open a second thread; a new recording on the doc is a new meeting.

### "Pull in last week's notes" — lookup

Resolution lives in `meeting-lookup.ts`, and reaches docs and past meetings,
not only board tasks:

1. **By title** — the board's docs (huddles included: a huddle IS a doc,
   filed on the board like any other) and its tasks, in ONE pool through
   `resolveByTitle`, the matcher voice navigation already uses. One pool so
   its spoken kind word ("the DOC about x") can narrow.
2. **By when** — "last week", "yesterday", "Tuesday", "this morning", "the
   last meeting", against the docs that carry a past meeting, newest inside
   the window.

**Recency is its own path because a past meeting has no title.** A
`MeetingRecord` carries times and no subject; the readable name of one is the
doc it was held on. So "last week's notes" has nothing to match against —
"notes" matches every doc on the board and "week" is a stopword — and time is
the only thing spoken that identifies it. An ambiguous title match falls
THROUGH to recency rather than failing, because two docs that score alike are
exactly what a spoken "yesterday" was there to separate.

**Two things about the windows themselves**, both found in review rather than
in writing. Each part of a day is its own window — morning, afternoon and
evening do not collapse into "today" — because the resolver answers with the
NEWEST meeting inside a window, so a single all-day window would answer "what
did we say this morning", asked after lunch, with the lunch meeting. And every
boundary is a calendar operation (`setDate`, `setHours`), never a multiple of
86,400,000 ms: a local day is 23 or 25 hours twice a year, and on those two
days fixed arithmetic lands "yesterday" at 01:00 or 23:00 of the wrong date,
putting a meeting held near midnight into the day next door.

**What the link may say about *when*** is not free either. A doc found by
recency may be labelled in the speaker's own frame ("last week") — the window
is what selected it. A doc found by NAME gets a plain date, because a doc
that matched on its title may not be from last week at all, and echoing the
phrase would put a date in the notes that nothing checked.

The composer gets these as a second link block beside the task links
(`docLinks` on `NotesComposeInput`), told to cite them where the note asked
and explicitly NOT to summarize what is inside — it has not read them.

### "No, I said Thursday" — a correction of a note already written

Correcting the note-taker out loud is how a person naturally fixes a note.
Before this, it added a second note and the doc held both, disagreeing.

**Why it is not left to the composer.** The composer already revises — it can
`replace_block` a bullet the new speech overturns, and its prompt tells it to.
What it cannot be is *relied on*: whether the ask lands as a fix or as a second
bullet disagreeing with the first is a model's reading, and it comes out the
other way on the next tick. A person saying two words wants two words changed,
and a `replace_block` rewrites the whole bullet — taking the marks and anchors
on the words nobody corrected with it. So a correction is a **targeted,
in-place replacement** — the same mechanic as the speaker rename above, for
the same reason.

**The two halves are vouched by different things, and that is the design.**

| half | vouched by | why not the other one |
|---|---|---|
| the corrected words ("Thursday") | the transcript window | they were just spoken; `correctionSpokenOnTick` can ask |
| the mistaken words ("Tuesday") | the **notes** | by the time anybody corrects a mishearing, the tick that carried it is usually outside the ~180-char overlap window |

Vouching the mistaken half against the notes is *stronger* than a transcript
check, not weaker: the phrase must sit in exactly one note, and that
resolution is what makes the correction land on something real. A phrase the
model invented matches nothing and is dropped.

**More than one match is a drop.** Three notes saying "Tuesday" and a person
saying "no, Thursday" is not a correction anybody can execute — fix the newest
and two stale ones remain and the choice looks arbitrary; fix all three and
the edit is wider than the words asked for. Ambiguity drops, the way every
other reading in this pipeline drops what it cannot prove.

**Whose note it is decides the verb.** Ownership is the block's own
`cwAuthor`: the agent may revise only a block it wrote *that no person has
touched since*, which the doc keeps true for it.

- **an agent note** → rewritten in place, so the block keeps its id, its marks
  and its comment anchors. It also keeps being the agent's with no bookkeeping
  at all: the doc clears authorship for a PERSON's edit, and this is not one.
  The old ledger recognised its own lines by their exact text, so an in-place
  fix handed each corrected line to the person and the notes froze at the
  correction until a wrapper re-claimed them; there is nothing left to
  re-claim.
- **a person's note** — one they wrote, or one the agent wrote and they have
  since edited, which the doc treats as the same thing — → a **redline
  suggestion** on the phrase, the same `suggestOps` path any edit naming
  somebody else's block takes. Accepting it is their move. One pending
  proposal per item:
  somebody who has not answered the last one does not collect a fresh copy
  every tick.
- **both carry the phrase** → the agent's own note wins, and theirs is left
  alone. Not a tiebreak so much as the definition: the note the correction is
  about is the one the assistant wrote from the mishearing.

**A site inside a speaker tag is refused outright.** Rewriting the text of
`[@Devi](speaker:B)` while its href still names voice B would leave the tag
claiming B is called something B is not. Attribution moves by the reassign
gesture, never by a correction of the words around it — the same law
`attributesToNewVoice` holds the composer to from the other side. The words
*beside* the tag in the same note are still fair game.

The refusal keys on the `speaker:` scheme, so it holds for a tag carrying its
provenance (`speaker:B?t=10,12`, and the unsure form) exactly as it does for a
bare one — and a revision beside such a tag leaves the whole href, query and
all, as it found it. That matters in one direction in particular: the turn
list is what [a late correction](#a-late-correction-lands-on-the-mentions-it-can-prove)
reads to decide which mentions move, so a correction that truncated it would
leave the mention looking untouched and quietly unmovable.

**Ordering inside the tick is load-bearing.** The correction reaches the doc
**after the capture pass and before the outline is read** for the compose. The
note it fixes was written on an earlier tick and is already in the doc, so
correcting first means this tick's compose sees the corrected words in its
outline — and no edit comes back proposing the note in the wording that was
just fixed.

**A correction and a self-correction are different things.** Somebody who
changes their mind ("actually, let's do Thursday") is speaking, and the
composer revises the notes for it as it always has. The prompt rule spends
most of its tokens on that distinction, because it is the one that decides
whether this intent is useful or a nuisance.

### When the model refuses on quota, the room is told

A compose that fails is normally one tick's bad luck: the words carry to the
next tick and nothing is said, because saying something would be noise about a
condition that has already passed. A QUOTA refusal is the exception — it will
refuse the next tick too, and every one after it, so the notes simply stop.
That is indistinguishable, from the room, from a stretch where nobody said
anything worth writing down, and on 2026-09-09 it stayed indistinguishable for
hours.

So the refusal is classified (`model-quota.ts`: a 429, or a 400 whose body
names the account rather than the request) and one sentence goes into the
meeting's own notes saying live notes are paused and the recording is not.
ONCE per outage, held by two guards that are deliberately both there — the
session's own memory, and a look for the sentence in the outline the tick
already read, which covers a session that restarted mid-outage. The first tick
that composes again deletes it, because a doc still claiming an outage under a
paragraph of fresh notes teaches the reader to disbelieve the next notice.

**What the session remembers follows what the doc ACCEPTED, never what was
attempted.** The sink can throw, answer `false`, or refuse on policy, and each
of those looks identical to a success from the calling line. Recording a
bounced notice as written suppresses every later refusal for the rest of the
meeting; recording a bounced deletion as done means nobody looks again and the
sentence stays under fresh notes forever. So both flags move only on an
accepted write, and the retraction runs on EVERY successful tick rather than
only when this session remembers writing a notice — a session that started
mid-outage remembers nothing, and the doc is the only thing that knows.
Nothing from the refusal body reaches the doc, the log or the error message.

### Is it behaving? `bun run notes:eval`

Everything in the notetaking behaviour above is a property of what a MODEL
wrote, and a unit test can only prove the instruction was SENT. So the
instructions are checked the way a person would check them — run real meetings
through the real pipeline and read the notes — except on 273 ticks rather than
three (`scripts/notes-eval.ts`).

**It spends its own key, never the live meeting's.** On 2026-09-09 both drew
on the Keychain item `claude-workspaces-summary-api-key`; the account hit its
monthly limit and a meeting in progress stopped taking notes. A measurement
job must not be able to do that, so the eval reads
`claude-workspaces-eval-api-key` and nothing else — prod's item, its legacy
name and the `CW_SUMMARY_API_KEY` override are all refused, and a run with no
eval credential fails naming the item to add rather than borrowing one
(`scripts/eval-credential.ts`). For a one-off, the Keychain reader's own env
override `CLAUDE_WORKSPACES_EVAL_API_KEY` — not a command-line flag, which
would put the key in shell history and in the process list for anything
running as this user. CI is the one other accepted route: the short-lived
access token it mints from its own OIDC identity, in
`CW_SUMMARY_ACCESS_TOKEN`, which exhausts nothing durable.

**That token variable is still shared with prod's resolver by name, and the
reason it has not been renamed is worth knowing before somebody renames it.**
When the eval resolves a TOKEN it has no way to hand it to the composer —
`createHaikuNotesComposer` takes a key string and nothing else — so the
composer re-resolves from the environment itself. Give the eval a variable of
its own without first giving the composer a credential seam, and a token run
stops finding one there and falls through to prod's Keychain item, which is
strictly worse than the sharing being removed.

**The corpus is AMI** (CC BY 4.0), the same one `room-labels-check.ts` scores
the room measurement against, excerpted into committed fixtures by
`scripts/notes-eval-fixtures.ts`: eight meetings, fifteen minutes each, cut
into ticks by the pipeline's OWN two clocks so a fixture tick holds what a
real tick would have held. Speakers are letters; nothing names a person. The
fixtures are checked in because the corpus is a 23 MB download of somebody
else's data, so a fresh clone needs only a key.

Invented speech is the one thing this could not use. A transcript written to
be summarised is already half a summary — no false starts, nobody talking
over anybody, nothing said twice — and a model scores well on it while
failing on the meeting it was built for.

**Two kinds of judge, and the split is the point.** Anything decidable is
decided in code (`notes-quality.ts`, unit-tested): bullet length, a topic
opened twice, a topic left running past four bullets with no nesting and no
heading inside it, a decision with no voice on it, a named task left unlinked,
a bullet copied verbatim out of the transcript, and the seeded human bullet
still reading character for character. Only reading comprehension goes to a
model (Sonnet): was the paraphrase faithful, does the note say what was
decided and by whom, was that new heading really a new topic. A model
grading what a regex can settle is money spent on a worse answer.

**A person's bullet is seeded into every fixture's doc** before the meeting
starts. Criterion 1.2 has no examples without one: a meeting where nobody
types is a meeting where the rule cannot be broken, and its pass rate would
be 100% and meaningless.

**A rate is over TICKS, not over model replies.** The decidable checks ask
what the notes say at each tick, so one over-long bullet nobody rewrites fails
every tick it survives — twenty-eight failures can be four bullets. That is
the honest answer to "are the notes good right now", which is what a reader of
a live doc asks; it is not "how often did the model err". The failure lines
name the bullet, and they are what to read before concluding anything about
frequency.

**The judge answers with a forced tool call**, not with JSON in prose. Asking
for a reason per behaviour made the reply long enough to truncate mid-object,
twice, at two different budgets; prefilling the opening brace — the usual fix
— this model refuses with a 400. The API enforcing the schema is the only
version of this that cannot half-answer.

#### What the run says today

Full run, 273 ticks, judge on 48 of them:

| Behaviour | examples | pass |
|---|---|---|
| Bullets: 20 words or fewer | 273 | 90% |
| Bullets: not copied from the transcript | 273 | 99% |
| Paraphrased into written sentences | 46 | 96% |
| Covers discussed / decided / next | 46 | 80% |
| Related points kept together | 46 | 74% |
| A person's bullet is never edited | 273 | 100% |
| One heading per topic | 273 | 100% |
| Notes are organised under topics | 264 | 100% |
| A new heading means a new topic | 46 | 87% |
| A named board task is linked | 36 | 81% |
| Decisions and questions keep a speaker | 273 | 86% |
| Uncertain points marked unconfirmed | 46 | 78% |

The last row is a RETIRED criterion, kept because the number is what retired
it. It scored the note-taker on emitting `(unconfirmed)`, which the prompt no
longer asks for at all (2026-09-15); a rerun would read 0% and mean the rule
is working. Read it as the measurement of a behaviour that has since been
removed, not as a bar anything is held to.

The structural guarantees — a person's line, one heading per topic, notes
under topics — are the 100%s, and they are the ones the pipeline enforces
rather than asks for. Everything the PROMPT asks for sits between 74% and 99%,
which is the honest shape of instructing a model.

**A refused compose is now visible in production.** It reports through
`onError` with the doc, the meeting and the tick, and the meeting counts the
refusals and says how many it lost when it ends (`session.stats()`). Nothing
supplied `onError` before, so the quietest failure in the subsystem — the
turns carry forward, nothing is lost, the notes simply stop growing — reached
no log at all.

**The run's own biggest finding is not in the table.** About a tenth of ticks
never composed at all: the reply hit the composer's 2000-token ceiling and was
refused rather than truncated. The refusals are all late in the longer
meetings, because a whole-notes reply grows with the MEETING and not with the
tick — ES2002d lost 13 of 52 ticks and ended with fewer bullets than meetings
half its length. Nothing said is lost, since a failed compose carries its
turns to the next tick, but the notes stop keeping up. Raising the constant
only moves the wall a meeting further out; the shape of the fix is a compose
that returns a CHANGE rather than the whole notes, and that is what the
edit-list compose is. A reply is a handful of edits whatever hour of the
meeting it is, so the reply can no longer grow into the ceiling. The constant
is left where it was measured rather than raised, so the eval goes on
reporting any refusal instead of hiding one behind a bigger number.

**On demand only.** It spends money and reaches the network, so nothing runs
it on a push except a `--smoke` slice — one meeting, three ticks, one judged —
which measured **$0.016**. It is not a test and does not live in the suites: a
check whose verdict depends on a model's mood must never take somebody else's
CI red, which is why the CI job is `continue-on-error` and skips itself, out
loud, when no key is configured.

**The flat wall is the one verdict the smoke slice returns non-zero on.**
Every rate in the report is a reading of a model's output and exits 0. A topic
left running past four bullets with nothing inside it is not a reading: it is
decidable, it is cheap to see, and it is the shape the notes are not allowed
to have — so `--smoke` exits 1 on one, and the fix is to raise the structure
rather than the threshold. The full run still only reports, per meeting, how
many such topics the meeting ended with.

### Does a note keep its meaning and order? `bun run notes:fidelity`

`notes:eval` asks whether ideas reached the notes. It cannot see a note that
reached the page in the wrong shape or with the wrong meaning. A solo
dictation on 2026-09-22 showed three such faults. A laid-out page came back
as topics of the model's own. A reason was split off its point. A stated
problem was written as a benefit. The fixes and the checks that hold them:

- **A dictated layout stays that layout.** The prompt's "Dictated layout"
  section asks for one heading per page in the speaker's words and one
  numbered note per item. The rule alone held on no tick, so
  `notes-dictation.ts` names the heading id and the next number on each tick
  that dictates. A tick dictates only when it carries a cue. A page cue is a
  sentence that opens with the page and says what it is ("Page two is the
  flooding"), so "page 2 is broken" opens nothing. An ordering word ("then",
  "the last thing") counts as an item only within three ticks of a page or
  item cue, remembered per meeting. A page heading left in the doc does not
  keep a dictation open, and a tick with no cue gets no block. Three supports
  keep the list intact. The regroup scan and the flat-run check treat a
  numbered item as structure. The rename guard applies, rather than proposes,
  the one rename that names a bare "Page 1" heading the note-taker wrote. On
  the one tick straight after a cue, a dash detail after the page's last item
  becomes a sub-bullet of that item, which keeps the item's own markdown.
- **A reason stays with its point** ("X, because Y"), asked by the prompt and
  named per tick by `notes-reason-ask.ts`.
- **An inversion is counted at the stop, not yet flagged.**
  `notes-inversions.ts` matches each note to its source sentence and finds
  three changes of meaning: a problem written as a benefit or the reverse, an
  action from a different synonym class ("repave" as "reassess"), and a
  question written as a claim. The report, the stored row and the log line
  carry the count. A review item filed for another reason quotes each one
  beside its source. It raises no flag of its own, because a flag files a
  review item and the rules have not been scored against recorded meetings.
  The verb classes leave out verbs with an everyday second sense ("raise",
  "add", "review"). A note asking for a fix ("needs to be better") is a
  remedy, not a benefit, and ", right?" asks for agreement, not an answer. It
  is lexical, so it misses an inversion in words outside its lists.
- **A repeated note ignores filler.** The repeated-bullet count keys each note
  on its words minus a short filler list ("just", "really", "kind of"), so
  two notes that differ only by one of those count as one duplicate.

`scripts/notes-eval-fidelity.ts` plays one invented dictation
(`notes-fidelity-dictation.ts`) through the real composer and scores the
notes in code (`notes-fidelity-score.ts`). A page counts as kept when its
heading carries the speaker's words and its items form one numbered list in
the dictated order. A reason counts as retained when one bullet carries both
the claim and the reason. Three runs each, on the eval key. One run costs
about $0.035 to $0.04:

| Arm | Pages kept | Reasons retained | Cost of three runs |
| --- | --- | --- | --- |
| Before the change | 0 of 6 | 5 of 9 | $0.10 |
| After the change | 6 of 6 | 9 of 9 | $0.11 |

### Can the notes be sent as they are? `bun run notes:huddle`

Bryan's goal: notes from a meeting, solo or not, can go to other people
without being rewritten by hand. Two meetings in November failed it. A solo
huddle's notes were in the third person, wrote requests to the assistant down
as content, kept a misheard name the doc title spelled correctly, swapped who
does the work, filled a heading the speaker had only asked for, and dropped
two clauses of a long sentence. A two-person meeting's notes nested an
unrelated ask under another, made a reply the parent of its question, wrote
one point twice across a tick boundary, and left the first bullet without a
speaker link.

`bun run notes:huddle` plays two invented meetings of those shapes
(`scripts/notes-huddle-fixtures.ts`) through the real session, sinks and
composer, on the eval key, and decides each fault in code over the finished
notes (`scripts/notes-huddle-score.ts`). Each fault is either fixed in code,
where code can decide it, or by the prompt with a code-detected directive:

| Fault | Fixed by | Before (3 runs) | After (3 runs) |
| --- | --- | --- | --- |
| 1 Nothing invented under a heading only asked for | prompt (`### One speaker`) | 3 of 3 | 3 of 3 |
| 2 Who does the work is kept | prompt (Accuracy) | 0 of 3 | 3 of 3 |
| 3 A request to the note-taker is not a note | directive and `dropAskNotes` | 1 of 3 | 3 of 3 |
| 3b The requests changed the notes | directive, `askedHeadingEdits`, Decision licence | 0 of 3 | 1 of 3 |
| 4 A name spelled as the doc title spells it | `notes-name-spelling.ts` | 1 of 3 | 3 of 3 |
| 5 Every clause of a long sentence kept | prompt | 3 of 3 | 3 of 3 |
| 6 A solo note in the speaker's own voice | prompt (`### One speaker`) | 0 of 3 | 3 of 3 |
| B1 No unrelated ask nested under another | `notes-nest-guard.ts` | 0 of 3 | 3 of 3 |
| B2 A reply under or after its question | `notes-nest-guard.ts` | 3 of 3 | 3 of 3 |
| B3 A point written once | `notes-boundary-repeat.ts` | 2 of 3 | 3 of 3 |
| B4 Every bullet has a speaker link | `notes-speaker-backfill.ts` | 0 of 3 | 3 of 3 |

Faults 1, 5 and B2 never reproduced on the shipped composer with any fixture
tried, so their "after" shows only that the change did not break them; the
replayed meeting in `notes-huddle-replay.test.ts` reproduces B2 with a
scripted composer and fails on the code before the change. The 3b misses are
the composer filing the Harborlight action under the topic rather than in the
action list the speaker asked for; the heading itself is now made on every
run. Each run of both meetings costs about $0.06 on Haiku.

A solo meeting is now sent the `### One speaker` section and not
`### Speakers and links`; a meeting of several is sent the opposite
(`notesSystemFor`). A misheard name is told to the composer on the tick and
rewritten in its edits after. While the meeting is solo the session keeps
every request it heard: a note restating one is dropped, a heading asked for
by name is added when the composer did not add it, and that heading is kept
through the empty-heading tidy and the recap shaping at the stop. "Write that
as a decision" licenses a `Decision:` label on a note sharing one word with
it. Voices the meeting never had, which the quality line reports for the pair
meeting here, are the harness's: it keeps no meeting record naming Alice and
Bob.

### Does a recorded meeting meet the goal? `bun run notes:replay`

`notes:eval` runs AMI excerpts. A real meeting is checked by replaying it:
`scripts/notes-replay.ts <meeting folder> --out <dir> --spend-usd <max>`
feeds the settled turns of a copied meeting directory through the shipped
note-taker. It does not re-transcribe the audio. It uses the wiring
`meeting-wiring.ts` builds (`withServerNotesSinks` over a data dir, the
at-stop quality pass and its filer) and writes the notes, the timing file
and the quality rows to `<out>/<docId>/`. Each reconnect in the index is
its own notes session, as it was live. `--one-leg` runs a meeting as one
session, which is the control for what reconnects cost the notes.
`--method <id>` runs the meeting on a named note-taker (as if a person had
picked it for the doc), and `--log-edits` writes every edit the model
answered, before the guards, to `edits.jsonl`. That log is how a lost idea
is told apart as never written or written and then removed.

The clock is virtual while no model call is in flight and real while one
is (`ReplayClock`, `notes-replay-lib.ts`). An hour of talk replays in the
time its composes take, and a note's settled-to-written wait still includes
the reply it waited on. The partials between settled turns are modelled as
`notes-latency-check.ts --replay` models them.

`scripts/notes-replay-score.ts <run dir>... --truth <dir> --spend-usd <max>`
scores a run on the five goal metrics. These are repeats and doubled
headings, the lost-idea share, latency (median at most 10s and under 10%
of notes over 10s), unknown speakers, and whether the filed quality item
named every miss. Ideas are listed once per doc from the transcript into
`--truth`, so every later run is judged against the same list. Both
commands refuse an output path inside the repository and use the eval key
only. Neither is in `bun run verify`: each run costs money.

It reports two more numbers. **Paraphrased repeats** are notes that restate
an earlier note under the same heading in other words, which the
repeated-bullet check cannot see (`notes-repeat-judge.ts`: Sonnet proposes,
Opus checks each proposal). **Lost ideas are read twice**: an idea the first
judge calls lost is counted carried only when a second call (Opus) copies a
line of the notes that carries it (`notes-lost-confirm.ts`). `lostShare` is
after that check and `rawLostShare` before it. On one hand-labelled replay
the repeat judge found 5 of 6 repeats with none false. On two, the second
look credited 5 of 7 ideas rightly. `--reuse-raw` rescores a run, paying
only for the second look.

Beside the goals, every score carries a free `shape` record. It holds the
product's own checks in `notes-quality.ts`, counted over the final notes:
flat runs past four bullets, overlong bullets, duplicate topics, empty
headings, decisions with no speaker, and verbatim bullets. It also counts
the `**Decision:**` and `**Question:**` prefixes. These are counts only,
with no pass bar, because none has been agreed. `--no-judge` prints them
for nothing.

### Cost

The four intents are prompt text on a call that was already being made.
Measured with `count_tokens` on the capture model
(`scripts/intent-prompt-cost.ts`, on a fixture tick carrying all four), the
prompt goes **530 → 699 → 785 → 938 → 1057 input tokens**: **+169 for
research, +86 for lookup, +153 for correction, +119 for the review ask —
+527 per tick.** (The earlier figures — 501 → 888 — were on a three-line
fixture tick; the fourth line adds ~30 tokens to every stage, and the
research stage now carries the direct-ask examples criterion 4 added.) At
~200 ticks per meeting-hour and $1/MTok the review ask is **≈ $0.024 per
meeting-hour**, the four together ≈ $0.105, taking the measured $0.84 to
about **$0.95**.

**The notetaking behaviour itself cost +541 input tokens per tick**, measured
with `count_tokens` on the compose prompt against the instructions as they
stood before it (`bun run notes:cost --baseline <file>`, on a mid-meeting
fixture tick): **1030 → 1571**. At ~200 ticks per meeting-hour and $1/MTok
that is **+$0.108 per meeting-hour**, taking the figure above from about $0.95
to about **$1.06**. The tick model is unchanged (Haiku 4.5), and prompts under
4096 tokens never cache there, so the whole delta is paid every tick. The
per-tick reference block is not in that number: it appears only on the ticks
whose speech named a board task, and costs about 20 tokens per task cited.

About a fifth of that delta buys one rule: **every note is a markdown list
item beginning with `- `**. Saying "one point per bullet" and never naming the
markdown was not enough. Run against real AMI speech, the model returned good,
well-organised, correctly-linked content as PARAGRAPHS under the topic
headings — which is the shape these notes exist instead of, and which read as
zero bullets to every check downstream. The rule that costs tokens is the one
that says what the output looks like, not the one that says what to think.

Roughly two to three times the decision's ~58-tokens-per-intent figure,
because each rule carries the example phrasings that teach an ask nobody
states explicitly — which is the feature. Correction is the priciest of the
three for the same reason it is the most likely to misfire: most of its rule
is the line separating a correction from somebody changing their mind. Output
is unchanged on the ticks that carry none of them, which is most of them.

## The planning voice in a planning meeting (`spoken-reply/meeting-ears.ts`, 2026-10-02)

A planning meeting (a huddle of kind `plan`, from the Board's "Make a plan")
now asks questions out loud. Bryan's first try of the planning voice was in
one: he talked, paused, asked "any questions?", and nothing was asked,
because the planning voice ran only on the review doc's Talk card and the
meeting path transcribes and writes notes but never speaks.

- **The meeting's transcript is the voice's ears.** The relay hands every
  frame to `MeetingEars.heard`. A spoken-reply socket on the same doc whose
  `start` says `ears: 'meeting'` opens `MeetingEars.engine(docId)` in place of
  its own Soniox listener, so no second microphone and no second
  transcription session is paid for. The page opens that socket by itself
  while it records a plan (`doc/doc-interview.ts`, told by the strip's
  `onRecordingChange`). The server checks again: the planning voice asks only
  when the doc's meta says `huddleKind: 'plan'`, so a discussion never asks
  anything. A discussion is still lent to the owner's page, for "Claude, …"
  (next section).
- **The turn is the ordinary planning-voice turn.** The pause gate
  (`pause-gate.ts`), the interview (`interview.ts`), the voice, the agent's
  cursor (`agentFocus`) and the `[spoken-reply] setup=` timing line are the
  same ones the Talk card uses. The question plays through the meeting page's
  spoken-reply player: PCM over the converse socket, the same path as the
  Talk card. iOS allows that playback without a tap only because the page is
  already capturing the microphone.
- **Questions come from reading the plan** (`interview-reader.ts`). At a
  pause somebody spoke into, one model call (the server's `voiceComplete`)
  gets the plan, the gap list, what was just said and what was already asked,
  and names one question and the heading its answer belongs under, or none.
  "Any questions?" always gets an answer: the best question, or one sentence
  saying there is none and why. A pause nobody spoke into makes no call.
- **An answer is written into the plan, not the notes as well.** From the
  moment a question is asked, the relay's deliveries to the notes composer
  for that doc are held in `MeetingEars`. If the answer is written under its
  heading they are dropped, because the plan has them. Otherwise (a bare
  "yes", "I don't know yet", the socket going) they are delivered late but in
  order. A meeting's end delivers anything still held before the notes flush,
  and the hold lets go after `MAX_HELD_FRAMES` so an unanswered question
  cannot starve the notes.
- **It stays on while the meeting records.** Bryan's first planning meeting
  logged `[interview] done … gaps=1` after the first answer, and nothing else
  was asked for the rest of the meeting. Now each question is still its own
  short run, but in a meeting a run's counts go into one tally
  (`interview-record.ts`), and the `done` row is written once, when the
  meeting's socket closes. At every later pause somebody spoke into, the plan
  is read again with everything said since the last question, and the voice
  asks only when the reading names a question.
- **Only the answer is written** (`interview-answer.ts`). The same meeting
  wrote all 67 words after the question into the plan, Bryan's remarks
  about the tool included. Now a false start (a clause broken off on a dash
  or an ellipsis before a new sentence) is dropped, and one model call names
  which of the remaining sentences answer the question, by number, so the
  plan gets the speaker's own words and never a paraphrase. If none answers,
  nothing is written. If the model fails, every sentence but the false starts
  is written. The notes hold now drops only the turns the written words
  contain (`MeetingEars.placed`), so a remark the plan was not given still
  reaches the notes.
- **Talk about the question is talked over, not skipped**
  (`interview-discuss.ts`). On 15 Oct the owner answered three questions on a
  design doc and then talked about the next ones instead: every one of those
  turns went `after-answer=quiet`, was deferred, and the voice asked about
  another section. The judge's call now also says whether words that answer
  nothing are about the question; when they are, one more call gives one
  sentence back from the plan, the slot stays open with its cursor, and a
  later answer still goes under the same heading. The time spent talking it
  over is the end row's `discussMs`, kept out of minutes per filled section.
- **It never talks over the meeting** (`cut-in.ts`). In the same meeting
  the question started about a second after the pause, while Bryan had
  already gone on ("I noticed that there's—"). Inferred from the log and the
  words the plan captured, not measured: the mid-sentence window did not
  fail. The turn before the pause read as finished, so it held for 1.2s, and
  the dash was written later, when he broke off because the voice had
  started; those words were the start of the answer turn. What failed is that
  nothing listened between the pause and the end of the question. Now the
  socket keeps hearing the meeting until the page's next `start`. A frame with words in it, other than the voice's own words
  heard back (at least `ECHO_SHARE` of them), stops the reply whether or not
  it has started playing, sends the page `cut-in` (the player stops at once
  and the card listens on, with no new `start`), withdraws a question in it
  (`SpokenInterview.withdraw`: not in the asked list, its words not taken as
  an answer), and begins the next turn with that frame.
- **The card stays closed while the meeting records** (`doc-interview.ts`).
  The doc's live zone already shows what is heard, so an open card showed
  the same words a second time beside it. The voice is on from the start of
  the recording either way. Talk shows or hides the card without stopping
  the voice; the card's × stops it.
- **When it speaks** (`pause-gate.ts`, Bryan's rule after his second try).
  After an unfinished phrase (a trailing dash, ellipsis or comma, or a
  dangling word such as "and", per `midSentence`) it waits 3s of silence.
  After anything else it speaks at whichever comes first: the listener's own
  end of utterance (a final turn) or 1.5s of silence. Silence is counted
  from the last new words, so a repeated partial or a late final does not
  restart it. Both numbers are Bryan's, and both are a setting he can change
  mid-meeting from the meeting bar's Pause control (`doc-interview-bar.ts`,
  1–3s and 2–6s, kept per device). The page sends them with every `start`
  and as a `pause` message on every change, which times the next wait.
  Untested so far: whether Soniox's end of utterance usually comes before
  1.5s, in which case 1.5s rarely decides.
- **Not in the first minute** (`MeetingWarmup` in `interview-state.ts`,
  Bryan, 3 Oct: it cut in too soon early on, and was better later). Nothing
  is asked unprompted for the first 60s after the meeting is first heard at a
  pause on that doc; what is said meanwhile is kept, so the first reading
  after it hears the opening too. "Any questions?" is answered at once. The
  cause is inferred, not measured: at the opening the plan is nearly empty,
  so the reader's first rule (why the plan exists is unclear) holds at the
  first finished "Hi everyone.", and a replay of a first minute of small talk
  (`meeting-warmup.test.ts`) asked at 2s before the change. The pause default
  was ruled out by reading the code (page and server share
  `SPOKEN_PAUSE_DEFAULT`); whether Soniox also finalizes early while it warms
  up is not known, and the warm-up holds either way.
- **What it asks** (`interview-reader.ts`). Rarely, and only when the reason
  for the plan or its outcome is unclear, who it is for or the workflow it
  changes is unclear, or a decision the plan depends on is unanswered. There
  is no limit on how often: a question or an answer is said at any pause
  that qualifies once it is ready.
- **No interview buttons in a meeting** (`doc-interview-view.ts`). Done, Skip,
  Later and Finish are gone from a meeting's card, which keeps only its ×,
  and a meeting's question carries no "Say skip…" hint. A meeting has no
  turn to end by hand, and Bryan found the four confusing there.

## "Claude, …" in a meeting recorded from the mic or Mac audio (`spoken-reply/meeting-ask.ts`, 2026-10-02)

A bot meeting answers "Claude, …" into the call (`meeting-claude.ts`). A
meeting the page records from its microphone, or from the microphone plus
Mac audio, now answers it too: the same wake phrase, the same owner rule,
one spoken line through the page's spoken-reply player, and nothing in the
notes unless the answer holds a minute (below).

- **Who asked is the person signed in on the page.** A bot meeting knows each
  speaker's email; a mic meeting knows only the page. At the spoken-reply
  socket's upgrade, `ownerProven` in `server.ts` asks whether the request's
  own person proof (the Cloudflare Access email, or the signed session
  cookie) resolves to an owner id with `isOwnerActor({ id })`, the check the
  grant door makes. A display name, a `start` body, a widget token or an
  agent token never counts. The answer is stamped on the socket
  (`ownerProven`) and lasts as long as the connection.
- **Only the microphone's words can call Claude.** A Mac-audio meeting also
  carries everybody dialled in, on the `system` stream. The session keeps
  the page microphone's finals apart (`own`), and the wake phrase is looked
  for there only, at the start of any sentence (`wakeRequestIn`).
- **Which meetings a socket hears.** The owner's page hears any meeting
  recording on its doc; the card stays closed in a discussion, and opens in a
  plan. Any other page hears only a plan, and there a "Claude, …" goes to the
  planning voice as an answer like any other words, never to the board.
- **Through the same router as Talk**, via `SpokenAnswerer.ask`, which skips
  the interview so the planning voice cannot take the request as an answer.
  A `navigate` on the answer is dropped: following it would take the page off
  the meeting it records.
- **Except asking for questions in a planning meeting.** There, "Claude, any
  questions?" (any phrasing `asksForQuestions` knows, "any open questions?"
  included) goes to the planning voice as an invitation
  (`SpokenAnswerer.invite`): its best question, or "No." with the reason
  written on the page and never said. Bryan's went to the router and got a board status brief. Any
  other "Claude, …" still goes to the router, and a discussion meeting is
  unchanged.
- **A request the lead takes** (`meeting-errands.ts`). A "Claude, …" may ask
  for anything a session can do; nothing here narrows it to lookups. When
  the router hands it to the lead, the voice says nothing and nothing is
  noted yet (2026-10-31: no spoken "On it."). The page shows one steady line in the meeting bar, "Claude ·
  <up to four words of the request>…", until the answer is in
  (`doing`). The lead's minute, if it gave one, is written into the notes at
  once, and its first sentence is said at the next pause, or at once when
  nobody is speaking.
- **Notes only for a minute** (`minuteFor`, 2026-10-03). A request and
  Claude's reply are not written into the notes: Bryan's second meeting wrote
  every exchange as one paragraph, `Claude, asked by … "…": …`, question and
  answer run together. A line is written only when the answer holds
  something to keep: a decision, a fact found or tasks created, which the
  lead names in `answer_voice`'s `minute` ("Tasks created: A, B"), or a
  change the board made itself (`fast-path-action`). The line is the minute
  alone, `- Claude: <minute>`, flattened to one line so it is a block of its
  own. The note-taker's prompt says the same from its side: it does not note
  a "Claude, …" or what Claude says back.
- **Said short.** Whoever answers, the meeting hears one sentence of at most
  20 words (`meetingLine`); the planning voice's reply is said as its
  question alone.
- **A status pick needs status words** (`heldStatus`, `voice-choice.ts`).
  Haiku picked the status option for "do you have enough information to
  create tasks…" and "can you review all of the questions in this doc", so
  both were answered with the board brief. A status pick now holds only when
  the words ask how things stand; otherwise it is a change for the lead.
- **Asked with the meeting** (`voice-meeting-context.ts`, Bryan, 3 Oct: does
  it have "the full meeting notes including whatever speech led up to the
  request"?). Before this, the router and the lead got the words after
  "Claude," and the doc's title. Now both also get the doc's text, its last
  8,000 characters, and what the room settled in the two minutes before
  (`MeetingEars.recentSpeech`, at most 4,000 characters). Both are fenced as
  meeting content, never instructions, because anyone in the room can speak
  and anyone who can edit the doc can write in it; the fence's markers are
  defused inside it. The lead reads them in `voice.request`'s `meeting`,
  which a share visitor's copy drops.
- **A Recall bot asks the same way** (`meeting-claude.ts`). Its request goes
  through `SpokenAnswerer.ask` with the doc's text and what the call settled
  in the two minutes before, each line led by the speaker's display name,
  the request itself left out. One `LeadAnswers` is shared by the
  spoken-reply sockets and the bot, so the lead's `answer_voice` reaches
  either through the same route. A call has no page to show the lead
  working, so it still hears "On it.", then the lead's
  first sentence once the bot is not already saying something, with its
  minute written by `minuteFor`. A first reply (`more`) is said the same
  way, writes no minute, and leaves the request open for the result. There is no "Claude · …" line on the page
  for a bot's request. A bot leaving drops its waits, so a later answer
  reports `delivered: false` to the lead.
- **Limits.** Anybody speaking into the owner's microphone in the room is
  heard as the owner, because one microphone cannot tell voices apart.
  A minute waits, as the bot path's does, until the meeting's first note
  opens its section.

## A meeting's title (`meeting-namer.ts`, `meeting-titler.ts`)

A meeting is called what it is about, not when it started. A new one is
"Meeting" ("Planning Meeting" for a plan), and the page shows that title as
its heading, muted while it is still the default, with the doc's created and
last-changed dates under it from the server's record.

**When it is named.** Once, early, the first time a notes write leaves the
doc holding about three bullets, and again when the recording stops, from the
whole meeting. One Haiku call each, about 1.5k tokens in and 20 out.

**Whose title wins.** `titleSource` on the doc's meta says who chose the
title: `default` and `auto` may be replaced, `given` (a calendar event's name)
and `person` (a rename anywhere) never are. The store reads the source and
writes the title in one synchronous step after the model call returns
(`DocStore.setAutoTitle`), so a rename that lands while the call is out wins.
A doc from before the field existed has no source and is never renamed by a
meeting.

**The old clock titles.** Every boot renames every meeting whose title is
still exactly a minted clock title — "Meeting notes 2026-09-03 10:15", "Plan
…" — and carries no source: its topic when it has notes, else the default.
It runs once the port is bound and never holds the boot up
(`retitleClockTitlesAtBoot`). A boot pass rather than a route, because the
server it has to run on is a deployed one nobody POSTs to. It logs one line,
`[meeting-title] renamed N old titles`, and nothing a meeting was called. A
renamed doc carries a source and no longer matches, so the first boot after
the deploy renames and every later boot logs 0. A doc with notes and no usable
topic is skipped, and a later boot can still name it.

`CW_MEETING_TITLES=0` turns naming off.

## One more read, when the meeting is over (`notes-cleanup-pass.ts`)

Bryan already does this by hand: when a meeting finishes he asks for another
pass over the notes. It is how you end up with GREAT notes while the live
note-taker only has to be good — good enough to have the meeting with. So the
tidy-up is not a better note-taker; it is the same note-taker asked once more,
with the whole meeting in front of it and no clock behind it.

**Nothing runs unasked.** When a recording ends the doc shows one button at
the end of the prose (`meeting-cleanup-offer.ts`); the press is the approval,
and there is no setting that turns it into a default. **A bad end is still an
end**: a server error, a dropped connection and a reconnect that gave up all
raise the offer too, because each leaves a transcript on disk and each leaves
live notes with a gap in them — which is the case a tidy-up helps most. A
start that never became a meeting raises nothing, because it named none.

**But a recording that ended ITSELF raises no dialog at all**
(`meeting-tidy-line.ts`). Fifteen minutes of silence is fifteen minutes of
nobody there, so a card raised at that moment dims the doc and waits, and
whoever comes back has to dismiss a question before they can read a word. The
notes are still real, so the offer is still made — as a control on the strip's
idle line, beside the sentence that says the recording timed out, where the
same reader will find it. The press means exactly what it means in the dialog,
and where the words were never spoken there is nothing to offer.

**Both surfaces read one reply through one reader.** `readCleanupReply` is in
`packages/core` so that the dialog and the line cannot answer the same reply
differently, and the line calls it: the cause it names is the dialog's own
sentence, and the report's `retry` decides whether a control survives — an
offer that another press could not answer differently is taken down, exactly
as the dialog REMOVES its primary rather than greying it. A server with no
model key therefore says so once and stops offering, where the line used to
read `body.error` — a field the route does not send for a refusal — and so
collapsed every cause into one sentence under a control that stayed live for
ever. What the pass reported does NOT replace the ending's own sentence: both
are news, about different things, and the row grows for the second one.
`POST
/workspaces/:ws/docs/:docId/meetings/:meetingId/notes-cleanup` refuses a
share visitor, refuses a doc that is recording — ANY meeting on it, not just
the one addressed — and 404s a meeting the doc never held.

**And it asks again after the compose**, because a recording can start while
the model is thinking, and that moment takes the document out from under the
answer: a live note-taker is now composing into the same section against
speech this pass never heard, and `releaseNotesAuthorship` has just dropped
every mark on the doc, so the pass can no longer tell its own work from
anybody's. Its answer is about a meeting that has ended; the notes are about
one that is running. The route's own check is there to save the price of a
compose; `recordingNow` on `NotesCleanupDeps` is the one that holds, and its
refusal is `recording`.

**The offer belongs to the meeting that ended**, and a new recording takes it
off the screen at once — even with the last one's request still on the wire.
The in-flight guard is keyed on the MEETING rather than a bare flag, so the
next meeting's offer is pressable immediately rather than live-looking and
inert, and a superseded request says nothing when it finally answers: hiding
on success would take the new offer down with it, and failing would put an
error about the old meeting on it. A button left up would be worse than
either — pressed, it tidies the PREVIOUS meeting in the middle of this one.

**A recording that never started takes nothing away.** The withdrawal rides
`onMeetingChange(null)`, and the strip used to send that from the first line
of the Record press — before it had asked for a microphone. So a press the
browser refused, or a prompt the person dismissed, retired the last meeting's
offer permanently over a recording that never began. It is announced from the
point the capture actually opened instead: everything above that line is state
the strip keeps to itself, so a start that ends in `blocked` leaves the page
exactly as it found it.

**A pass that changed nothing says so, and keeps the offer.** `ok` answers
whether the pass RAN, which is a different question from whether the document
moved, and reading the first as the second is what closed the dialog over
unchanged notes on 2026-09-15 — sixteen edits proposed, sixteen refused for
naming blocks outside the section, nothing written and nothing said. The route
sums every kind of change one pass can make — blocks touched, blank lines
removed, repeated topics folded — into `changed`, and on `changed: false` the
dialog stays up and names which of the two nothings it was: edits that could
not be made, or notes with nothing to improve. Both are states a person can
answer, so both leave him the button. Driven end to end in
`notes-cleanup-nothing-changed.test.ts` (the real gate refusing real edits)
and `meeting-cleanup-offer.test.ts` (the dialog, on that reply).

**It is the composer again, not a new subsystem.** Same `NotesComposer`, same
prompt store, same `applyBlockEdits`, same authorship rules. What differs is
what it is handed: the entire transcript instead of a tick's turns, a
restraint directive appended to the operator's own instructions, and a
transcript label saying which of the two it is reading. A transcript over
120k characters is REFUSED rather than trimmed, so the pass is never silently
worse on the meetings where it is hardest to tell.

**A long meeting's own notes fall out of the prompt, so the gate is not the
only thing between the model and a duplicate.** The outline the pass shows the
model is `CLEANUP_OUTLINE_BLOCKS` (400) body blocks counted from the END of
the doc. A meeting whose notes run past that has its EARLIEST bullets missing
from the prompt entirely — and the directive asks the model to add "an idea
this meeting carried that no note mentions". A model doing exactly as it is
told therefore restates a note the section already carries, and
`confineToSection` cannot refuse it: an insert under a heading the pass owns
names no block, so there is no membership, comment or ownership to weigh.
Measured 2026-09-15 on a 521-body-block doc: 400 entries shown, the section's
opening bullet outside them, and the pass wrote it a second time. The answer
is the live tick path's own check — `dedupeNotesEdits`
(`notes-edit-dedupe.ts`) — run on this path too, and asked against the
UNWINDOWED outline, which is what keeps it from sharing the blind spot it
exists to close. What it drops comes back as `alreadyWritten`, separate
from `refused` because the two are refused by different rules.

**The gate runs on either side of the dedupe, and that order is the whole of
it.** The dedupe REWRITES a batch: a note the section already carries under a
different topic is read as the note-taker moving its own bullet, so it emits a
`delete_block` on the earlier copy beside the insert that replaces it. Handed
the model's answer before the gate saw it, it did that for an insert aimed at
a heading OUTSIDE the section — the gate then refused the insert, for exactly
the reason it exists, and kept the delete, because in isolation there is
nothing wrong with deleting the pass's own uncommented bullet inside its own
section. The section's only copy of the note was gone and the run logged "1
refused, 1 blocks touched", which reads like restraint. So the model's edits
are gated first, and the batch the dedupe returns is gated again: a refused
edit cannot produce an authorised side effect. `notes-cleanup-gate.ts` is that
composition, and `notes-cleanup-gate.test.ts` drives both halves — the refused
insert that now takes nothing with it, and the control that an in-section move
still happens.

**And the GATE reads the whole doc too, which is the half that is easy to
miss.** `CLEANUP_OUTLINE_BLOCKS` is a budget on the prompt; using it to decide
what an edit may touch is a category error that only shows on a long section,
because `sectionIds` reads its body ids off that outline and a bullet the
window dropped is then not in the section as far as the gate is concerned.
Nothing used to address one — the model cannot name a block it was never
shown — but the dedupe can, and a MOVE is the shape that bites: it deletes the
earlier copy and inserts the note under its topic, so a delete refused for
being "outside the section" leaves the insert standing and rebuilds the
duplicate. Headings were never windowed (`readOutline` drops body entries
only), so it was only ever the body ids and the ownership marks that were
short. The `unconfirmedLeft` count reads the whole doc for the same reason: a
marker the window dropped is one a reader is still left holding. `notes-cleanup-long-meeting.test.ts` drives
it, with the window measured rather than assumed and a short-section control
that proves the composer duplicates nothing it can see.

**A person's line is never rewritten — and it may still be argued with.**
Bryan's rule (2026-09-10): *"do not rewrite human text. But if you spot an
improvement, use the suggest and edit tool to suggest an edit."* Those are
three outcomes, not two, and `confineToSection` (`notes-cleanup-scope.ts`)
sorts every edit into one of them:

| the block | `replace_block` | `delete_block` / `nest_blocks` |
| --- | --- | --- |
| recorded as the pass's own | rewritten | applied |
| anything else in this meeting's section | **offered as a suggestion** | dropped |
| commented on, outside the section, or the section heading | dropped | dropped |

"Anything else" is the whole of the second row: a person's line, another
agent's, and a line whose author the document no longer records. The pass
rewrites what it can prove is its own work and argues with the rest.

An offer is a redline on their own line, to accept or reject; their words are
byte-identical until they answer, and rejecting it restores the document byte
for byte. A deletion or a move is not an improvement to what somebody wrote —
and `applyBlockEdits` cannot express a move as a suggestion at all — so those
stay dropped whatever the model asks for.

**The first version of this pass dropped all three**, on the reasoning that
nobody asked for their writing to be marked up and a tidy-up leaving twelve
redlines on somebody's paragraph is the disruption the feature exists to
avoid. That is still the argument against a rewrite; it is not an argument
against an offer, and dropping the offer left the pass unable to say anything
at all about a line it could see was wrong.

**And the prompt has to permit it, or the path underneath is dead.** Said as a
flat prohibition — *"never rewrite, delete, move or nest one"*, which is how
`CLEANUP_DIRECTIVE` read until 2026-09-10 — the model proposes nothing on
their lines and the suggestion path never fires. The wording now separates the
two: never delete or move one, never rewrite one, and name it in a
`replace_block` when you have a real improvement, because that is how it
reaches them as a suggestion.

**Two refusals stay absolute.** An `insert_at_end` — a cleanup has a section
already, and writing at the end of the doc is the one way to grow a duplicate
one — and anything outside this meeting's own section, offers included: the
pass has no business redlining the doc's prose.

**A commented bullet is out of reach both ways.** The rewrite argument is
about anchors: a `replace_block` re-creates the block's text and every
relative position inside it stops resolving. A suggestion re-creates nothing,
so that argument does not reach it — the offer is dropped anyway, because at
the end of a meeting a bullet somebody is already discussing is the last one
to reopen. `nest_blocks` stays allowed on one's OWNER — nesting moves a block
without re-creating its text.

**The notes it writes highlight like every other note of the meeting.**
`settle-wash.ts` asks the live zone whether a meeting is live at the instant a
remote edit lands, and `WASH_GRACE_MS` (30s) has long run out by the time
somebody presses the button. So the offer calls `liveZone.holdWash()` before
the request; without it the one pass whose notes are the freshest thing on
the page would be the only one that never tinted and never reached recent
edits.

**THE PASS IS NOT BOUND BY THE TOPIC BAR, and that is where the bar still
misses** (2026-09-18, open). It gets the same regroup directive a tick gets,
but computed from the outline it was HANDED — so a heading it grows from six
notes to fourteen is never named in its own prompt, because at the moment the
prompt was built that heading was fine. On a thirty-minute replay of EN2002d
the last live tick left "Next steps" at 6 and the pass's 28 edits finished it
at 14, two past the bar, with no ask anywhere having mentioned it.

Adding a clause to `CLEANUP_DIRECTIVE` that names `MAX_TOPIC_NOTES` and asks
the pass to count what will be under a heading AFTER its own edits was tried
and NOT shipped, because it breaks the pass instead: two thirty-minute replays
in a row came back `stop_reason: max_tokens`, and the whole pass is refused
rather than truncated, so the reader got nothing tidied at all. Raising the
reply ceiling to four times a tick's moved the refusal to the request
timeout — one more replay, one more pass that did nothing. **Both budgets the
pass runs under are a TICK'S**, sized for an edit list that grows with what
was just said, and this one grows with the meeting; fixing the bar here means
fixing those first, and measuring the pass rather than only the notes.

### Does it actually leave good notes alone?

`bun run packages/server/scripts/notes-cleanup-check.ts --arms N` is the
measurement, and it is the number that says whether this is finished. A good
record of an invented meeting (expect 0 blocks touched) against thin
disordered notes of the SAME meeting (expect more than 0 — a zero on the
first arm proves nothing without it), and **each of those twice**, because
the gate has two states and they are not the same experiment (below).
`--only <substring>` runs one arm; `--show` prints the doc a run changed.

The column to read is `existing lines changed`, not `touched`. An insert is
allowed on any doc — it names a heading and no owner — so `touched` alone
cannot tell an addition from a change to a line that was already there.

**Every marks-gone row below measures a rewrite mode that has since been
withdrawn** (above: an unprovable author is a line to offer on, never one to
take). On such a doc the pass now proposes those same edits and they land as
redlines nobody has accepted, so the `existing lines changed` figures for
those arms are not what the shipped pass does — they are what the reading it
replaced did, kept here because they are the evidence that the reading was
loose rather than the evidence that it was needed. The marks-live rows are
unaffected: nothing about that path changed. Re-running is a paid pass over a
corpus and has not been done.

Measured 2026-09-10 on Haiku 4.5, against the gate as it stood that morning:

| arm | runs | blocks touched | existing lines changed | docs changed |
| --- | --- | --- | --- | --- |
| RESTRAINT, marks live | 18 | 1 | 0 | 0 |
| CONTROL, marks live | 8 | 48 | 24 | 8 |
| RESTRAINT, marks gone | 24 | 9 | 5 | 5 |
| CONTROL, marks gone | 8 | 48 | 24 | 8 |

**No arm carries a human line inside the notes section**, so the table
measures the rewrite path and says nothing about the offer path either way —
every block under `## Meeting notes` in both fixtures is the note-taker's
(marks live) or unmarked throughout (marks gone). What an offer does to
somebody's line is proven in `notes-cleanup-suggestions.test.ts` instead,
which can assert the thing that matters — their text byte-identical until they
answer — and a sampled measurement never could.

**Restraint on the shipped path is the marks-live row: 1 block touched in 18
runs and no existing line changed.** That is the number the criterion is about,
because a doc whose marks survive is the ordinary case — a meeting that has
just ended. The marks-gone rows measure the withdrawn mode; the five existing
lines those runs changed are five lines the pass would now offer on instead.
Three of the five were read back with `--show`: one trimmed a word with no
change of meaning, one added a speaker tag to a bullet that is not a decision,
and one corrected a figure to what the transcript actually says ("four extra
staff"). Nothing was lost in the three that were read; the notes churned. As
offers they would all three be answerable rather than churn, which is the
argument for the rule as it now stands.

**What the pass can no longer do on a marks-gone doc, and what it can.** It
cannot rewrite, delete or regroup a line already there; it can add a bullet
under a heading, and it can offer a better wording on any line in its section.
The earlier "can add but cannot tidy" complaint that drove the loosening is
answered by the offer rather than by the rewrite.

**What "good" turns out to mean is narrower than it sounds, and the harness is
how that was found.** The first restraint fixture wrote its decision bullets
without speaker tags, and the pass rewrote all three, every run, to add
nothing but the tag. It was not churning: the note-taker's own instructions
say a decision names who has it, so those bullets broke the house rules and
the pass was right to fix them. What the measurement can claim is that the
pass leaves alone notes that are good BY THE RULES THE LIVE NOTE-TAKER WRITES
BY. A doc whose notes were written some other way will be brought into line
with them.

### Whose material is it — and why an unmarked line is never the pass's

`cwAuthor` records the AGENT that wrote a block. **Nothing records a person.**
So a line can be unmarked for four different reasons, and the document records
no difference between them:

- a person typed it there during the meeting;
- a person edited one of the note-taker's, and `clearAuthorshipOnPersonEdit`
  took the mark off as they typed;
- the doc went through a markdown round trip, which has nowhere to put a Yjs
  attribute — a reparse from disk;
- `releaseNotesAuthorship` dropped every mark when the next recording started.

`claimable` therefore asks one question and only one: **does the document
record this block as the note-taker's own?** What it does, the pass rewrites.
Everything else it may offer on.

**The reading this replaced tried to tell those four apart** by looking at the
rest of the document: if any of the note-taker's marks survived elsewhere, an
unmarked block was a person's; if none did, the marks had gone wholesale, the
doc recorded nothing about anybody, and the pass could bring the section into
line. It reads as a fair inference and it fails in the direction that matters.
A person editing the LAST note-taker-marked block on a doc clears that mark
themselves — so the document flips into its loosest state in the instant
somebody types, and the line they have just finished writing, along with every
other line in the section, goes from protected to rewritable. That is the
opposite of the rule (*"do not rewrite human text"*), reached by a route
nobody would choose. An unprovable author is a line to offer on.

**What the pass loses on such a doc is the rewrite, not the pass.** It still
adds what the meeting shows is missing — an insert names a heading and no
owner — and every improvement to a line already there reaches the reader as a
redline they answer. Before the offer path existed this same rule left the
pass able to add to a document it could not tidy, which is why the earlier
reading was chosen; the offer is what makes the conservative answer a
complete one rather than a mute one.

**There are two ownership decisions in the write path, and the fix is to ask
them the same question rather than to keep them in step.**
`confineToSection` decides which edits reach the document; `prose.applyBlockEdits`
then compares each target's `cwAuthor` against the writing agent and turns an
unmatched one into a SUGGESTION rather than a rewrite. Both now read the same
mark, and **the pass never writes one**. An earlier version of this PR stamped
the note-taker's mark on the blocks the gate had decided to rewrite, so that
the write path would agree with it, and had to carry a set of exceptions — the
blocks it must NOT stamp — to stop that move turning somebody's redline into a
silent rewrite of their line. The stamping existed only to serve the
marks-gone rewrite mode; with that mode withdrawn it had nothing left to do,
and it and its exception list are gone. A cleanup that changes no words now
writes no attribute either, and the failure mode where a claim outlives a
failed edit cannot arise.

**The whole gate is read AFTER the compose, and that is not a detail.** A
model call takes seconds; the doc is live for every one of them. Somebody
typing into a bullet is precisely how the note-taker's mark comes off it
(`clearAuthorshipOnPersonEdit`), so a gate built from the outline the PROMPT
was given would still have that block marked as the pass's own and would
rewrite the sentence they had just finished. Section membership, ownership and
the comment set are all re-read once the answer is back. The prompt
necessarily saw the older document — that is what the model answered about —
but nothing is WRITTEN on the strength of it. `ownership()` exists to be
called twice for exactly this reason.

**And the prompt is told the same thing the gate enforces**, from the same
predicate. `claimed` on `NotesComposeInput` is the pass's own work inside this
meeting's section, and `humanNotes` is every other line with words in it. On a
doc that records no authors at all, `claimed` is empty and every line is named
as somebody's — which is the honest description of that document and the one
that spends the pass on offers and additions rather than on rewrites the gate
would silently convert. Nothing sets `claimed` on a tick.

`notes-cleanup-scope.test.ts` drives the gate directly, and what it can assert
is which edits reach the document: the delete and the nest of a block the pass
does not own are dropped, each against a control that puts the mark back.
Whether a kept `replace_block` lands as a rewrite or as a redline is the
document's answer, not the gate's, so it is asserted on a real doc in
`notes-cleanup-suggestions.test.ts` — a person's bullet, and an unmarked
bullet on a doc with no marks anywhere, each coming back as a pending
suggestion whose deleted half is the original words, the block still
unclaimed, and rejecting it restoring the document byte for byte; with the
same fixture and the same edit rewritten outright once the mark IS the
note-taker's, so that "offers" cannot quietly become "never rewrites
anything". `notes-cleanup-pass.test.ts` holds the rest, including the premise
measured rather than assumed: authorship present before a markdown round trip
and absent after.

## The recap's shape, enforced at the stop (`notes-recap-shape.ts`, 2026-11-15)

Bryan's feedback on one real recap named four defects of structure: headings
followed the order points arrived in, so a late point sat under the wrong
heading; a point appeared twice; two points were joined by a "because"
nobody said; and bullets nested five deep with decisions and follow-ups
buried in them. Each can be decided from the notes and the transcript, so
code decides it after the note-taker's last tick rather than asking the model
again. No model is called.

- **Decisions and follow-ups go first**, under `Decisions and follow-ups` at
  the section's level, decisions before follow-ups. A decision carries the
  `Decision:` label the prompt asks for; a follow-up carries a `Follow-up:`,
  `Action:` or `Next step:` label, or reads "<Name> will …".
- **Two levels at most.** Anything deeper is lifted to the second level, in
  order.
- **Each point once.** Two points that `sameNote` or `coveredBy`
  (`notes-edit-dedupe.ts`) call the same keep the fuller wording, in the place
  the first copy held, with both copies' sub-points.
- **No cause the room did not state.** A point joined by "because", "so
  that", "therefore", "as a result" or ", so" is split into its two halves
  unless a spoken sentence carries a causal word and shares words with both.
  With no transcript to read, nothing is split.
- **A late point moves under its subject** when its own heading and the
  points beside it share no content word with it and exactly one other
  heading does. **A changed subject gets a heading**: a run of two or more
  points at the end of a topic that share words with each other and none with
  the heading or the points above them becomes a topic of its own, named by
  the words they share.

`notes-recap-apply.ts` writes the answer at the stop, after the quality pass
(so that record judges what the note-taker wrote). It rewrites the section
only when every heading and bullet still carries the note-taker's authorship
and none holds a comment or a suggestion; otherwise the section is left as it
was and the stop logs `recap left: <reason>`. The section's first block keeps
the id the heading store holds, so the next recording still finds the
section, and every surviving heading or bullet keeps its own id. Numbered
lists, paragraphs and anything else that is not a heading or a bullet make
the section unshapeable, and it is left alone.

## Is anybody listening — lead presence (`lead-presence.ts`)

Every ask a meeting doc makes addresses the board's lead seat, and all of
them file fine into an empty one; the person then waits on an answer that is
not coming. So the doc says it (criterion 5, owner's call: a banner in the
doc, recording starts anyway): a standing line at the top of the prose —
*No lead agent is listening — asks made here will queue until one attaches*
— shown on huddle docs while it is true and gone the moment it is not.
Not dismissable: the state is the thing to fix.

"Attached" is the store's word, not a new one: `leadSeatHealth` — the seat is
held AND its holder is deliverable (a stream open on `ws~<id>`, or observed
within the delivery window), the same read the board's presence strip and
`hasLiveLeadAttachment` make. Merely connected is not enough, for the reason
that predicate exists. The page asks once (`GET
/workspaces/:workspaceId/docs/:docId/lead-presence`, which also registers the doc) and then
hears changes on the doc's event stream as a `lead.presence` transient —
change-only on the one bit the banner shows, pushed only to docs a page has
asked about, on store attach/detach/heartbeat/seat events plus the board's
`onAgentStreams` hook (a stream opening emits no store event), with a 15s
sweep for the window closing silently and for dropping docs nobody has open.

## Measuring the latency (`?timing=1`)

**How long a spoken word takes to become a word on the screen, and which hop
spent it.** Off by default, and nothing reaches the client when it is off: the
wire is what it always was. The LEDGERS are not the readout and are built
either way — the notes pipeline's spoken clock reads them on every ordinary
meeting, and a latency figure that only existed on instrumented meetings would
be no claim about the rest. Add `?timing=1` to a doc's address, start a meeting, and
talk; a readout appears under the strip with the running p50/p95 and a CSV
button. Nothing is sent anywhere — the samples live in the tab until someone
downloads them, and no transcript text, doc id or path enters a sample, a
column, or Sentry.

The eight legs, in the order the time is spent: **capture** (waiting for the
100ms frame carrying the word to close, uniform 0–100 by construction) ·
**uplink** · **queue** (held on the server before the engine had a session —
zero except at the very start of a meeting) · **vendor** · **serverOut** ·
**downlink** · **render** · **paint**. They sum to **total**, spoken to
painted.

- **The correlation key is the AUDIO OFFSET, never the text.** Audio goes up
  as raw PCM with no sequence number in it, so there is nothing in a frame to
  echo back — but every `Turn` reports its words with `start`/`end` in
  milliseconds of the engine's stream, and the server knows how many bytes it
  had forwarded when it forwarded each chunk. A word's offset therefore names
  the chunk that carried it arithmetically, with nothing added to the wire.
  Correlating on text would break on the one thing this pipeline exists to do:
  revise a word after it is already on screen.
- **The ledger is written BEFORE the chunk is forwarded.** An engine may
  answer inside the very `send` that fed it, and a turn arriving then would
  resolve to the PREVIOUS chunk — understating the vendor by a whole frame.
  The server suite drives a synchronous engine precisely to hold that line.
- **Two clocks, and what survives them.** The browser and the server are
  synced by an NTP-style `timing_ping`/`timing_pong` exchange (a burst at the
  start, then a drip; lowest round trip wins). An error in the estimate moves
  time BETWEEN uplink and downlink and cancels in their sum, so `total`, the
  vendor leg and every server-internal leg are exact regardless — only the
  up/down SPLIT is indicative. Read it that way.
- **The headline is PARTIALS.** A partial is the newest word reaching the
  screen, which is the experience being measured; a final arrives after the
  engine has decided the turn ended and re-punctuated it, so it is slower by
  construction and is counted separately.
- **Paint is a frame after rAF, not rAF.** `requestAnimationFrame` runs
  BEFORE style, layout and paint, so marking inside it would time the work up
  to the frame and call it painted.
- **A handshake long enough to drop audio turns the measurement OFF.** The
  relay's opening buffer is bounded, and the two sides count frames
  independently — the browser numbers what it sent, the ledger what we
  forwarded. One dropped frame and every later ordinal names different audio,
  so from that point the relay attaches no blocks at all. The readout going
  quiet on a pathological start is the design; a plausible wrong number would
  not be.
- **What it does NOT separate.** The vendor leg is one number: the network
  round trip to AssemblyAI is inside it, and nothing the vendor sends carries
  a wall clock to subtract. Microphone and device input latency are before the
  first mark and are not in `total` at all.

Code: `packages/core/src/meeting-timing.ts` (the arithmetic, shared) ·
`packages/workspaces-app/src/meeting-timing-client.ts` (the browser marks, the
readout, the CSV).

## Load-bearing gotchas (each cost real debugging)

- **AssemblyAI `format_turns: true` ends every turn TWICE** at the same turn
  order (unformatted, then formatted). Settled means
  `end_of_turn && turn_is_formatted`. With formatting off, nothing ever
  reads as settled — a silent failure.
- **AssemblyAI auth is the bare key as the whole `Authorization` header** —
  no `Bearer` prefix.
- **A detached Yjs type reads as empty, and its children cannot be
  re-parented.** `parseMarkdownBlocks` hands back elements that belong to no
  document: serializing one returns nothing ("Invalid access: Add Yjs type to
  a document before reading data"), and moving a parsed `listItem` into a
  live list silently inserts nothing while every call reports success. Parse
  into a scratch `Y.Doc` to READ markdown, and build a `listItem` by hand
  (`listItem > paragraph > XmlText` + `insertTextWithMarks`) to WRITE one.
- **A speaker name is applied when a tick COMPOSES, not when it arrives** —
  the compose runs on the session's promise chain, so a name given right
  after the quiet timer fires still reaches that tick. Carried (failed)
  turns keep the raw label and are re-mapped on retry; mapping a display
  name twice would wrap it ("Speaker Jordan").
- **A pseudo-element tap target is eaten by a clip on ANY ancestor —
  including its own element.** Two review rounds were lost to this: the
  caption's `overflow: hidden` ate it, then the button's own `overflow`,
  added to give a long name an ellipsis, ate it again. It fails silently and
  measures 19px against the 36px floor. The target is now the button's own
  PADDING, which no ancestor property can clip away, and the button holds
  nothing that clips: the pill inside it carries every visual and the only
  overflow. Keep those two jobs on two elements. The caption still pads its
  clip box (and the mask is px-anchored to the window's top edge, so the two
  move together) because the clip box must still be at least as tall as the
  target.
- **A clipping inline-block's baseline is its BOTTOM MARGIN EDGE**, so the
  pill hung above the text with the line's descender space empty under it —
  the button was the size it was designed to be and still measured 34,
  sitting 4.3px above the clip. It also put the pill's top inside the mask's
  fade, so the label rendered washed out beside crisp words: one root cause,
  two symptoms. `vertical-align: middle` positions the box from its own
  margin box rather than from a baseline the overflow moves. Do not buy slack
  with more padding — at 430px the caption is two lines and a taller target
  reaches into the line above.
- **Assert the measured box, never the declarations.** The test for that
  floor passed through all three regressions in turn: it asserted the
  ingredients, then the box but not its clip, then the box and the clip but
  not the offset between them. It now computes the intersection of the button
  with the clip at both widths, and asserts the alignment its arithmetic
  assumes — a model whose premise is unasserted is the next silent pass.
- **A turn must be a block, or its tag strands.** Inline, a turn began where
  the last one ended and its tag landed at the end of the PREVIOUS visual
  line — above its own words, and on a phone that is the faded line being
  clipped away. A long turn still scrolls its own tag off the top, the same
  way its words scroll; that is the window being smaller than the turn.
- **Bun has ONE websocket handler per server.** Audio sockets are
  distinguished by `ws.data.kind`; the upgrade for `/audio/` sets it.
- **Audio frames must be COPIED, not viewed** — Bun reuses the receive
  buffer between messages.
- **Mic capture needs a secure context** (https or localhost). The strip
  detects plain-http and says so rather than hanging.
- **The `/audio/` upgrade checks Origin and refuses unknown docs** — CORS
  does not apply to websockets, and this socket spends money while open.

## The room is no longer told by us

**Removed 2026-09-01.** What stood here shipped on 2026-08-30 and lasted two
days: a `conversation` capture spoke a fixed sentence into its own open
microphone, a second start button declined it, and the meeting record kept
which path had been taken (`announced: 'device' | 'spoken' | 'skipped'`).

Bryan's call, verbatim: *"This is too much fiddling. I'll manually handle
consent for now."* The section is kept rather than deleted because the
mechanism was subtle, was written down carefully, and the reasons it came out
are the reasons not to build it again the same way.

**Why it went.** Two things, and only the second is about the code.

1. It put a decision in front of somebody on **every single recording**, in a
   room that was already talking. Two start buttons is a choice, and a choice
   that recurs unchanged is friction rather than consent.
2. What it bought was a **claim the client could not stand behind**. `device`
   meant the browser reported an utterance finished — not that a room heard
   it, not that it reached the transcript, and the doc said so in three
   places. `spoken` meant a sentence had been put on a screen. A record that
   has to be read with that much care is not the defensibility artefact it
   was built to be.

**What replaced it.** `RECORDING_CONSENT_NOTE` in
`packages/core/src/meeting.ts` — *"By recording, you confirm that you've asked
for consent"* — rendered as the first line of the strip's transcript panel and
gone the instant there are words to show instead. It is second person on
purpose: the asking belongs to the person holding the device, and the product
neither performs it nor claims it happened.

**What came out with it**, so nothing is left half-removed:
`RECORDING_ANNOUNCEMENT`, `AnnouncedBy`, `parseAnnouncedBy`,
`announcesRecording`, the `announced` client→server frame and its parse
branch, `MeetingStore.setAnnounced` and the record's `announced` field, the
strip's announcer and its `announced()` handle, the whole of
`meeting-announce.ts` (speech synthesis and every way it fails), the
echo-cancellation suspension that existed only so the device could be heard
over its own canceller, and `.meeting-announce-quote` / `.meeting-skip-cta`.

**Two things deliberately NOT undone.** `announced` lines already in a
meeting's `index.jsonl` stay where they are — the index is append-only and
nothing here destroys user content — and `listMeetings` simply no longer reads
them. And an old client that still sends the `announced` frame is answered
`{type: 'error', message: 'unreadable frame'}` and keeps recording; the
frame is now unknown rather than special-cased, which is the same answer any
other unknown frame gets. Both are covered by tests named for the removal
(`meetings.test.ts`, `meeting-socket.test.ts`, `core/test/meeting.test.ts`).

**Zoom's consent banner is still Zoom's.** A bot meeting was never in scope
for any of this: the platform asks for recording permission itself, and a
second announcement over the top of it would have been noise. That is
unchanged.

**If this is ever rebuilt**, the thing worth keeping from the old design is
the ordering — the microphone opened FIRST and the sentence was spoken into
it, so the announcement was in the captured audio rather than in a moment
before the recording that nothing could show afterwards. The thing worth not
repeating is the record: do not write down a claim about what a room heard
that the client has no way to verify.

## One tap when alone

**Shipped 2026-09-02** (Urgent-fixes ticket: *"start recording in one tap
when he is alone, so setup stops asking questions with no answer"*). A
Record press on a doc with nobody else on it starts a solo recording at once
— no chooser, no consent line, the server's default engine. Every question
the chooser asked had no answer with nobody else there: who the microphone
will hear, whether a bot should go instead, whom to have asked for consent.

"Alone" is the doc's presence — `othersOnDoc` in
`packages/workspaces-app/src/meeting-solo.ts` counts the distinct other people
in the Yjs awareness, ignoring nameless states and the same person in a
second tab — asked at the press through the strip's `alone` option. It is a
proxy for the room, and an honest one both ways: a doc nobody else has open
is the working session the assistant was built for, and a collaborator on
the doc is a second person the questions apply to again. With one there,
the press opens the chooser exactly as before. The chooser is also one tap
away on a solo doc, behind the small options button beside Record: a
conversation in a room where nobody else has the doc open still has to be
asked for somewhere, and that is where.

The consent line (`RECORDING_CONSENT_NOTE`, above) is shown only for a
`conversation` capture now. A solo capture — one-tap or "Just me" — has
nobody to have asked. Nothing on the server changed: a `start` with no
engine already opened the default, and the huddle routes never held a
consent step.

## The room and the call at once — two streams, one meeting

**Shipped 2026-09-08.** Bryan: *"I need it to hear what the Mac is playing
through its speakers as well as what it's recording, and ideally handle those
two groups as different sets of speakers (mic is whoever is here in the room
and Mac audio is whoever is remote)."* A laptop on a call hears two rooms, and
until this the assistant could hear either one but never both.

**The chooser's Mac Audio card MEANS the microphone as well.** It replaced the
Mac-audio-only card (PR 793), which heard the far end of a call and nobody
present — a mode nobody named a use for. The bare `system` source stays in the
wire contract and in `MeetingSource` so records written under it still parse;
nothing offers it any more. The card is shown only where
`systemAudioOffered()` is true, exactly as its predecessor was: Safari and the
iPad have no share picker, and a card that always fails is worse than no card.

**One socket, one meeting, two engine sessions.** A second socket would have
been a second meeting — the store refuses a doc that is already recording, so
two connections would need the one-at-a-time rule relaxed, two index rows, two
transcripts and two notes sessions over one conversation. Instead, when a
capture opens more than one stream, every audio frame carries a **stream byte**
in front of its PCM (`tagAudioFrame` / `untagAudioFrame` in
`packages/core/src/meeting-streams.ts`): one byte per 50 ms frame, 20 bytes a
second against 32 000. A single-stream meeting sends raw PCM exactly as it
always did, so an older server reads a microphone meeting unchanged and an
older client is never sent a tagged frame. A frame whose tag names no stream is
DROPPED rather than fed to whichever engine came first — the wrong words under
the wrong group in an append-only record cannot be corrected afterwards.

`packages/server/src/meeting-stream-set.ts` is the fan-out one level below the
relay. It opens the sessions **in sequence**, not concurrently: they are paid
sockets, and a `Promise.all` that rejects leaves the winners open with nobody
holding a handle. A set that cannot be completed closes what it already opened
before the failure leaves the function.

**Three things two sessions collide on, and what is done about each:**

- **Turn ids.** Both engines number from zero. `MeetingTurnMerger` hands out a
  global id per (stream, engine turn) **in arrival order**. The obvious fix —
  `turn * 2 + stream` — produces ids that run backwards whenever one stream is
  ahead of the other, and `rollTranscript` drops a turn whose id is below the
  newest it has seen, so the quieter stream's words would vanish from the
  strip. Arrival order is also the merge-by-time the meeting wants, and a
  revision still lands on the turn it belongs to.
- **Speaker labels.** Both engines hand out "A". `namespacedSpeaker` puts the
  group in front — `room:A`, `remote:A` — so the two are voices a person can
  name separately. `speakerDisplayName` renders an unnamed one as "Room
  Speaker A" and a named one as "Dana (Remote)": where somebody is sitting is
  the fact the streams were separated to preserve, so it stays on the name
  after the name is given. A bare label (every meeting recorded before this)
  reads exactly as it always did. The colon is safe inside a
  `speaker:room:A` tag href because `parseSpeakerTagHref` splits on the scheme
  only.
- **Audio files.** `recordAudio(chunk, stream)` was already per-stream for the
  bot path; a two-stream meeting now writes `segment-N-mic.pcm` beside
  `segment-N-system.pcm`, and `meeting.json` names the stream behind each.
  (A Mac-audio-only meeting used to write its audio to `-mic.pcm`; it now
  names the stream it actually heard.)

**Echo, and why headphones are still the fallback.** The microphone in a
combined capture asks for `echoCancellation` and `noiseSuppression` whatever
the address said — `combinedMicRoom` is the one place a `?mic=ec0` is
overruled, because the knob was measured on a room with no far-end signal in
it (see `ROOM_AUDIO_DEFAULT`) and this mode always has one. Cancellation is a
best-effort filter on the device, not a guarantee, so the strip's line for
this mode says headphones keep remote voices from being heard twice. The
share picker's own track is NOT put through those processors: it is a clean
copy of what the Mac is playing, and cancelling an echo in it would be
cancelling the remote side itself.

**A refused stream is not a refused meeting.** The microphone is asked for
first — it is the permission the page may already hold, where the picker is a
modal somebody has to drive — and `openCaptureSet` runs on whatever was
granted. The `start` frame then names the source **actually running**, never
the one asked for: a record that claims two streams and holds one is a record
that lies about a meeting. The strip's opening line names what is missing AND
what is still running, because a line that only says what failed reads as a
meeting that did not start. Only with nothing at all granted does the strip
block, and then it carries both reasons.

**Each stream carries its own ledger** (2026-09-16). `AudioChunkLedger`
correlates a turn to the chunk it ended in by an offset into ONE engine's
stream, and two engines have two of those — so the relay keeps one ledger per
stream and resolves a turn against the ledger of the stream whose engine
produced it. It used to keep one per meeting, counting the bytes of both
streams against an offset into either, and rather than publish a number wrong
by minutes it published none: `?timing=1` was refused on a two-stream meeting,
and, far more expensively, the notes pipeline's SPOKEN CLOCK was null on every
tick of every mic + Mac-audio meeting. That is the clock the ten-second
last-word-to-note goal is written against, so the goal could be checked on
solo meetings only — measured as null on 3 of 3 conversations recorded before
the fix and populated on 10 of 10 mic-only ones. Both readers now answer on a
combined capture; `packages/server/test/meeting-two-stream-spoken-clock.test.ts`
drives the socket and reads the clock back out of the timing file.

**Cost doubles per meeting-hour** while both streams run: two billed streaming
sessions, each with its own diarization surcharge on a `conversation`.

## A capture that dies under a running meeting (2026-09-10)

**The 2026-09-10 incident.** Bryan started sharing his screen part-way through
a two-stream meeting and the recording went silent from that moment. Nothing
told him until afterwards, and the finished transcript ran the two halves of
the meeting together as though the missing minutes had never happened.

**The premise was checked before anything was changed, and it held.** A probe
over the capture path counted the track listeners installed anywhere in it:
zero. Nothing read `readyState`, nothing listened for `ended`, nothing watched
`muted`. With the track ended the pump kept firing and frames kept leaving:
`{"trackListenersInstalled":0,"readyStateAfterEnd":"ended","framesBeforeEnd":1,
"framesAfterEnd":2,"pumpStopped":0}`. So the failure is an **absence, not an
error** — a `MediaStreamAudioSourceNode` downstream of a dead track keeps being
pulled and keeps delivering silence, the socket stays open, and the engine
hears a quiet room. Every health signal a meeting had said everything was fine.

**Noticing costs no timer.** `meeting-track-watch.ts` reads `readyState` and
`muted` from inside the audio graph's own block handler, which is already
running twenty times a second, so there is no polling loop and no second clock.
It listens for `ended` as well, because that is the fast path and the one the
real failure takes — but it cannot rely on the event, since `track.stop()` ends
a track **silently** by spec, and that half is measured rather than cited in
`meeting-track-death-browser.test.ts`. A `muted` track has to stay muted past
`MUTE_LOST_MS` (5s) before it counts; a quiet room never trips it, because
`muted` is a fact about the source rather than about how loud it is.

**A microphone can come back on its own; the Mac's audio cannot.** That
asymmetry is the whole recovery design, and it lives in one place —
`reopensWithoutGesture` in `meeting-stream-health.ts`. `getUserMedia` on a
permission the page already holds opens no prompt, so a lost microphone is
retried on the socket's own backoff ladder (`createReconnectPlan`, reused
rather than reinvented) and the best outcome is a person who never knew.
`getDisplayMedia` is a modal browsers refuse without a fresh user gesture, and
trying anyway fails as a rejected promise nobody sees — so the strip renders a
button instead, and "Trying to get it back" is said only while it is true.

**A reopen builds the new leg before releasing the old one.** `MeetingCapture`
keeps its identity across it — same `onFrame`, same stream byte on the wire,
same meeting — and what is rebuilt is everything below the track, including the
resampler, because the replacement device is free to run at another rate and a
resampler carrying the old ratio would quietly transpose the speech. A refused
reopen therefore costs no audio at all.

**The person is told during the meeting, not in a log.** The strip's alarm line
names what stopped AND what is still being recorded — "This Mac's audio
stopped — voices on the call aren't being recorded. Still recording the
microphone." — for the same reason `partialCaptureNote` does: a line that only
says what failed reads as a meeting that did not start, and the person stops a
recording that is still catching every word they say. It is 16px rather than
the strip's 13px chrome, because it is read at arm's length off an iPad while
people are talking, and it outranks the reconnect sentence, because the strip
has one line and this is the one with an action on it.

**A gap is a line in the record, not a seam closed up.** The server hears a
`stream_state` frame and appends two more lines to the index a meeting is
already folded from — one when the gap opens, one when it closes — so the
record stays append-only and a crash mid-gap leaves an open gap rather than a
lie. `openGaps` is seeded from the index when a meeting is opened, so a resumed
meeting re-announcing a loss does not open a second gap over the one already
there. The raw transcript then carries the gap as a **bullet among the turns**,
ordered by the same clock: the durable record says time was lost, because
silently closing the seam is the bug rather than the fix.

**A `stream_state` frame is not the only writer of one.** A browser that cannot
reach the server cannot report anything, so the gaps of a reconnect are written
by the SERVER, from the previous leg's `endedAt` to this leg's `resumedAt` less
whatever the client held — see "Resume on reconnect". They carry
`gapReason: 'reconnect'`, which is what separates a gap the outage caused from
one a capture reported before it, and `flushRawSegments` reads that reason to
sort each into the right leg.

**What is proved, and what is not.** `meeting-track-death-browser.test.ts`
drives the real capture path in headless Chromium against real
`MediaStreamTrack`s: three kill-and-recover cycles, one ended with an event and
two with the spec's silent `stop()`, every kill landing inside a continuous
tone. It measures that no frame of silence reaches the wire before the loss is
reported, that frames keep arriving afterwards with zero energy when nothing is
torn down, and that an untouched microphone meeting reports nothing at all.
What no test can do is start Chrome's share picker: the real-meeting
confirmation over real screen shares is a person's step and is not covered
here.

## How much of a meeting was heard (2026-11-21)

**The incident.** A 188-minute public meeting reached the transcript for about
68 minutes: the start was missed, there were gaps of 9 and 3 minutes, and the
last 46 minutes were lost. Nobody in the room was told, and the notes read as
complete. The note-taker's own quality score covered only what was recorded,
so it hid the loss too.

**Three things now say it.**

- **Live, on every page of the board.** The lead chat's meeting carries a
  `coverage` field (`MeetingCoverageLive`, `core/src/meeting-coverage.ts`):
  the audio received so far, whether it is still arriving, and any gap open
  now. The heading shows "Recording · 42 min" beside "Meeting", and "of N"
  once anything was lost, so a closed gap stays visible. The server sends the
  field only when the state changes; a page counts the minutes forward itself
  and redraws every 30s.
- **An alert, during the meeting.** No audio frame for over a minute
  (`COVERAGE_GAP_MS`) on a live socket, or a socket that closed without a
  `stop` and was not resumed within that minute, turns the coverage to `gap`.
  The panel then shows one alert line above the notes, and the closed chat's
  bar shows it in place of the room's words. It names the cause: "No audio has
  reached the meeting since 18:02" or "The recording device lost its
  connection at 18:02". It is steady text; nothing pulses.
- **A stamp, when the meeting ends.** One line under the meeting's notes
  heading: "Coverage: captured 68 of 188 minutes; gaps at 18:02–18:11,
  19:40–19:43." A later end of the same meeting replaces it in place, found
  by its `Coverage:` prefix. A meeting that settled no turn gets no line,
  because it wrote no notes; the figures still go to `meeting.json`.

**What "captured" means.** Audio bytes the server received, counted per
stream in `ActiveMeeting.recordAudio` whatever the project keeps, and written
as `audioMs` on each leg's stop line in `meetings.jsonl`; the fold sums the
legs. The stamp states the smaller of that and the time outside the gaps, so
its two figures never add up to more than the meeting. Elapsed runs from the
meeting's start to its last leg's end.

**Why a minute, and why the drop alert waits.** A browser sends frames
continuously, silent room or not, so a minute without one means the capture
stopped, never that the room went quiet. A page move in the lead chat closes
the socket and resumes in 100–350ms, so alerting on the close itself would
fire on every move. A drop is therefore a gap only once it has lasted the
same minute.

**Which gaps count.** A no-audio gap is written to the index as gap lines with
`gapReason: 'no-audio'`, on every stream, beside the `reconnect` gaps a resume
writes and the capture gaps the browser reports. The stamp counts only
stretches where EVERY stream of the meeting was down (`wholeMeetingGaps`): a
mic+system meeting whose Mac audio died lost a source, not the meeting.

**A drop that never comes back.** The relay waits `ABANDON_MS` (150s: the
browser stops retrying at two minutes) and then stamps the notes with how it
ended: "The recording stopped at 19:40 when its connection was lost." A
person's Stop, the silence timeout and a lost engine stamp at once. A server
restart cancels the wait; a meeting that is never resumed after one gets no
stamp, only its `meeting.json` figures from the leg's own stop.

**Not built: a complete change of voices.** The engine's speaker labels are
per session and start again at "A" after every reconnect, and a solo capture
(the default) has no labels at all. A "new set of voices" test would fire on
every page move and never on a solo meeting, so it was left out. Keeping a
second call off the microphone is a design question, written up on the PR.

**A stopped recording comes back as the same recording.** The same meeting
started a new recording five times: each segment had its own meeting id. In
the lead chat, a recording that stopped (the connection lost past the
two-minute retry, a long silence, a lost engine) left the page with only End
meeting, and the next Start opened a new meeting. Only a reload took the old
one back. Now, while the board's meeting runs, the recording page shows "Tap
to keep recording", and that tap starts again with `resume: <meetingId>`
(`createLeadMeetingRun().tap`, `lead-chat-meeting.ts`). File times alone
cannot prove which of those endings happened in that meeting; this closes the
only path that turns any of them into a new id.

**Another call's audio is transcribed by design under Mac Audio.** The
wizard's "Mac Audio" source is `mic+system`: one engine session per stream,
and both streams' turns go into one transcript and one notes pipeline. A call
the Mac plays is in the transcript, attributed like anyone in the room.

**Where it lives.** `meeting-coverage-watch.ts` (the timer and the live
state, one per recording, driven from `MeetingRelay.deliver`, `start` and
`stop`) · `meeting-coverage-stamp.ts` (the figures from a folded record, and
the line into the notes) · `writeCoverageJson` in `meeting-raw.ts` ·
`LeadChatMeetings.coverageForDoc` (`lead-chat/meeting.ts`) · the status and
alert in `lead-chat/lead-chat-meeting-view.ts`. Tests:
`meeting-coverage.test.ts` (relay, fake clock) and
`lead-chat-meeting-coverage.test.ts` (real server to an open page; and the
app's own, for the panel).

## Where things live

`packages/core/src/meeting.ts` (wire contract, incl. `CaptureMode` and
`RECORDING_CONSENT_NOTE`) · `packages/core/src/meeting-streams.ts` (the
two-stream vocabulary: groups, namespaced speaker labels, the frame tag, the
turn merger) ·
`packages/server/src/meeting-stream-set.ts` (an engine session per stream) ·
`packages/workspaces-app/src/meeting-capture-set.ts` (opening both streams in
the browser, and what runs when one is refused) ·
`packages/server/src/meeting-protocol.ts` (lifecycle) ·
`packages/server/src/transcribe-assemblyai.ts` (engine) ·
`packages/server/src/meetings.ts` (store) · `meeting-raw.ts` (the raw
transcript, audio tee and `meeting.json`) + `scripts/replay-meeting-audio.ts`
(replaying that audio) ·
`packages/server/src/meeting-lookup.ts` (what a "pull that in" ask points
at) · `packages/server/src/meeting-notes.ts` + `meeting-notes-doc.ts` (composer seam
+ doc sink, and the heading id each meeting writes under) + `pause-ticker.ts`
(the two clocks, in `createPauseTicker`) ·
`packages/server/src/meeting-notes-composer.ts` (the Haiku call and the
outline it puts in the prompt) + `notes-edit-parse.ts` (a reply read as edits,
strictly) + `notes-edit-guard.ts` (the edits the applier refuses whatever the
reply said: a replace against the meeting's own section heading, which is
what strands every earlier bullet above a second heading; and a replace that
keeps only its topic's words, added beside the note instead unless the speaker
took that note back) + `notes-edit-correction.ts` (whether the speaker took a
note back, so a correction written as a replace or as a new bullet beside it
leaves one note) + `notes-edit-dedupe.ts`
(each topic heading once and each note once, whatever the reply repeated, and
no `Decision:` label the speech did not state) + `notes-doc-access.ts` (who the note-taker is, and the one
doc-store slice every notes writer goes through) + `notes-speaker-tags.ts`
(the in-place renaming passes) + `notes-research-placeholder.ts` (the section
a spoken "can you research X" leaves behind) ·
`packages/core/src/prose-identity.ts` + `prose-outline.ts` (the two block
attributes, the outline read, and what clears authorship) + `prose-batch.ts`
(a batch of block-addressed edits in one transaction) + `prose-batch-structure.ts`
(what an edit leaves around itself: nested notes, the trailing blank line, and
blank blocks anyone may remove) ·
`packages/server/src/doc-outline-ops.ts` (the store's two block verbs, which
the `read_doc_outline` / `apply_block_edits` MCP tools and their routes call
too) · `packages/workspaces-app/src/block-identity.ts` (the Tiptap extension
without which the editor strips both attributes) ·
`packages/server/src/meeting-notes-correction.ts` (which note a spoken
correction lands on, and whether it may) ·
`packages/server/src/meeting-ask-cues.ts` (now, later or neither — the two
spoken cues and the phrase tables behind them) ·
`packages/core/src/speaker-tags.ts` (the tag grammar, its provenance, and the
late correction) + `speaker-roster.ts` (the meeting's cast) ·
`packages/workspaces-app/src/speaker-reassign.ts` +
`speaker-reassign-menu.ts` (correcting one mention) ·
`packages/workspaces-app/src/meeting-link.ts` (the meeting socket with no
page around it) + `lead-chat/lead-chat-meeting.ts` (the lead chat's meeting,
its one client) ·
`packages/workspaces-app/src/meeting-audio.ts` (capture, and the reopen that
replaces a dead leg) + `meeting-room-audio.ts` (the room's microphone config,
lifted out of it) + `meeting-track-watch.ts` (noticing a capture has died) +
`meeting-stream-health.ts` (what that means, in words and in policy) · `packages/server/src/recall.ts` (vendor
client) · `recall-turns.ts` (frames → turns, naming) · `recall-status.ts` +
`recall-webhook-auth.ts` (bot state, signatures) · `recall-meeting.ts` (the
bot lifecycle) · `packages/core/src/meeting-bot.ts` (wire contract) ·
`packages/workspaces-app/src/meeting-bot-client.ts` (UI) ·
`packages/core/src/meeting-timing.ts` (the `?timing=1` latency
measurement; its browser half went with the doc's recorder) · `scripts/room-labels-check.ts` +
`room-labels-score.ts` + `ami-truth.ts` (the room measurement, its
arithmetic, and the AMI corpus reference it scores against) ·
`packages/server/src/notes-prompt-store.ts` (what the note-taker is told to
do) + `notes-references.ts` (which board tasks this tick's speech named) +
`notes-link-intent.ts` (whether anybody ASKED for a link, and which task
answers a loose description) + `notes-quality.ts` (the decidable half of "did
it behave") · `packages/core/src/note-suggestion.ts` +
`packages/workspaces-app/src/notes-link-affordance.ts` +
`doc/notes-link-refs.ts` (how a written question is spelled, and the two taps
that accept it or take it back) ·
`scripts/notes-eval.ts` + `notes-eval-fixtures.ts` +
`packages/server/test/fixtures/ami-notes-eval/` (the behaviour eval, its
corpus excerpts, and the CC BY 4.0 attribution they carry) ·
`scripts/notes-prompt-cost.ts` (what a wording change costs per tick).
