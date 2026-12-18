/**
 * The Review Item CONTRACT: every shape a declaration, its answer, its
 * revisions and its verdict are stored in, and nothing that acts on them.
 *
 * The verbs live in `review-item.ts`, the quality gate in
 * `review-item-check.ts`, the defensive readers in `review-item-wire.ts` —
 * and all three are written in terms of these types. They were declared
 * alongside the verbs until this split, which meant the gate and the readers
 * imported the module that imports THEM: a cycle that only stayed harmless
 * because a type-only import erases at build time.
 *
 * Types only, on purpose. This file emits no JavaScript, so a module may
 * depend on the contract without depending on anything that runs; the
 * runtime surface is unchanged because `review-item.ts` re-exports every
 * name below, and `packages/core/src/index.ts` re-exports that.
 */

import type { ReviewAccessChange } from './review-access.ts';
import type { ReviewRefusalKind } from './review-refusal.ts';

/**
 * Two shapes, not three.
 *
 * Bryan named three — a structured decision; a brief review of a short piece
 * of text or mockup; a request to go review some links — and then said of the
 * last two: *"The last two are roughly the same thing."* He also gave them one
 * spec: a markdown summary under 150 words, inline links where needed, and one
 * open-ended markdown answer. So they differ in what the author puts in the
 * summary (an excerpt, or a link), not in anything this module, the API or the
 * card would do differently.
 *
 * Splitting them anyway would add a discriminator that changes no behaviour —
 * a second spelling of one value, which this codebase has already been bitten
 * by (see "A second spelling for the same value makes accidental duplicates
 * reachable" in docs/process/learnings.md). If a mockup later needs its own
 * embed, that is an additive field on `review`, not a third shape.
 */
export type ReviewShape = 'decision' | 'review' | 'secret' | 'grant';

/**
 * One secret a `secret` item asks for: what to call it, and the name it is
 * stored under.
 *
 * The value is not here and never will be. It travels from the reader's field
 * to the store down a path with no branch into this record — see the secrets
 * door in `routes/task-review-items.ts` — and what comes back is the
 * `service`, which is the only half an agent ever holds. That asymmetry is
 * the whole feature: the person hands over the value, the agent is handed a
 * name.
 *
 * `service` is also the STORE KEY, so its alphabet is narrow on purpose
 * (`isSecretServiceName`): it is interpolated into a command's argv, and a
 * name that could carry a space or a dash-leading flag is a name that could
 * carry an argument.
 */
export interface ReviewSecretField {
  /** What the reader is being asked for, in their words. The field's face. */
  label: string;
  /** The name the value is stored under, and the only part of this an agent
   *  is ever told. `[A-Za-z0-9._-]`, 1–64 characters. */
  service: string;
}

export interface ReviewOption {
  /** Stable within the payload. Records WHICH candidate an answer came from;
   *  the answer itself is always the verbatim words, never the id. */
  id: string;
  /** Bold 1–3 words, per the spec. This is the button face. */
  label: string;
  /** Up to 50 words of markdown — what picking this one costs. */
  detail?: string;
}

/** What an unanswered item is holding up — see `ReviewPayload.blocks`. */
export interface ReviewBlocks {
  what: string;
  hours?: number;
  /** The goal of the stopped work, stamped by the server at filing from the
   *  item's task (`withBlocksGoal`). The lead still ranks; this tells it what
   *  the wait costs. */
  goalId?: string;
}
/**
 * The payload an agent attaches to a comment.
 *
 * A TITLE AND A DETAIL, and nothing else. This carried two more authored
 * fields — a required `why` (line 2 of the row) and an advisory `lookFor`
 * ("what to review for") — from the first cut until 2026-08-25. Bryan, having
 * asked for their removal twice: *"I asked to get rid of this. It imposes a
 * structure that's too rigid and leaves not enough room to manouevwd. Title
 * and detail is enough."*
 *
 * The structure was the defect, not the length of it. Three prescribed slots
 * told every author how an ask had to be SHAPED before they knew what it was,
 * and the card then rendered all three as one markdown body anyway (see
 * `reviewItemBodyMarkdown`) — so the split bought the reader nothing and cost
 * the writer a form to fill in.
 *
 * The words already written under the old shape are not lost, and old callers
 * are not refused: `readReviewPayload` folds a legacy `why` / `lookFor` into
 * `detail`, on the write path and the read path alike.
 */
export interface ReviewPayload {
  shape: ReviewShape;
  /** The row title: what needs review. */
  headline: string;
  /**
   * The body — the ask's real context, markdown, inline links included. Aim
   * for ~50 words on a `decision` (context before the options), ~150 on a
   * `review`; both are targets, not gates, and only the sanity ceiling
   * (`REVIEW_LIMITS.detailMaxWords`) refuses. One field because it plays one
   * role; the card renders all of it, so the words here and the words the
   * reader sees are the same words.
   */
  detail?: string;
  /** `decision` only, at least two — a "choice" of one is a statement. */
  options?: ReviewOption[];
  /**
   * The part of a mock this ask is about, as HTML, rendered under the body in
   * a sandboxed frame — never in the page's DOM. Rules and rendering are
   * `review-item-excerpt.ts`.
   */
  excerpt?: ReviewExcerpt;
  /**
   * `secret` only, one to six — the fields the reader fills in.
   *
   * A secret item is NOT a decision, and the difference is structural rather
   * than a matter of labelling: a decision offers a closed set to choose
   * between, and the gate refuses one with fewer than two options because a
   * choice of one is a statement. A secret item offers no choice at all — it
   * has fields, and one field is an ordinary ask. So it gets its own shape
   * rather than a decision wearing a costume.
   *
   * `detail` carries the sentence saying why the value is needed, exactly as
   * it does on the other two shapes. The reader is about to hand something
   * over; the ask has to say what for.
   */
  secrets?: ReviewSecretField[];
  /**
   * `grant` only, one to twenty — the exact `permissions.allow` lines the
   * owner is asked to allow until the task closes, each like
   * `Bash(git push --force-with-lease:*)`. Approving the card in the browser
   * writes these lines and no others into the owner's user settings; closing
   * the task removes them. What a line may be is `permission-rule.ts`.
   *
   * Like a secret ask, a grant card is never answered in words: the answer
   * route refuses it, and ownerOnly is forced true on read.
   */
  allowRules?: string[];
  /**
   * The work that is STOPPED until this is answered — set by an asker that
   * sits idle until the reply. The lead's rank still places it; among the
   * items the lead has not ranked it leads, under the one line "Stopped until
   * you answer: <what>", and its push says so. `hours` is how long the asker
   * expects to stay stopped, when it can say. Read by `review-blocks.ts`,
   * which drops a malformed value.
   */
  blocks?: ReviewBlocks;
  /**
   * Only the BOARD'S OWNER may answer this one. Absent — which is every item
   * filed so far — means anybody on the board may.
   *
   * The flag an ask carries when answering it does something on the owner's
   * machine rather than on the board: running a command, handing over a
   * credential. A Regular User is a participant on a board (see
   * the share-scope rows of the server's route table), and that is the right
   * default for work; it is the wrong default for an ask whose answer the
   * owner's own machine then acts on.
   *
   * `true` or absent, never `false`. A field with three states is a field two
   * readers can disagree about, and the absent state already means the same
   * thing the third one would.
   *
   * FORCED TRUE on a `secret` item, by `readReviewPayload` — which is both
   * the write path's normalizer and every read path's reader, so an item
   * stored before this rule existed still comes out owner-only. A secret ask
   * whose flag could be omitted would be a secret ask a Regular User could
   * answer, and the flag is what the server's refusal reads.
   *
   * Enforced server-side by `requireOwner` in the answer route — the flag is
   * what the check reads, and hiding the composer is not the enforcement.
   */
  ownerOnly?: true;
  /**
   * The ONE human this item is for: a person on the board, or the whole team
   * (`id: 'all'`, kind `team`), whom every human member sees in "For you"
   * until one of them answers. Set by the server from the filer's
   * `assignee` (an id, email or name) or, absent that, from the one person
   * the comment tags. ABSENT on every item filed before assignees existed,
   * and absent reads as the team — `reviewAssignee` is that rule, and it is
   * the migration (Bryan, 29 Oct: "by default adding all review items at the
   * time of migration to the team using tag @all").
   */
  assignee?: ReviewAssignee;
  /**
   * The STEP the answer lets the asker take — `push`, `jira`, `send` — when
   * it names one. A board whose `requireOwnerFor` lists the step files the
   * item `ownerOnly`, whatever the filer sent (Bryan, 29 Oct).
   */
  step?: string;
  /**
   * The option id a person's answer came from, stamped when they answered by
   * tapping rather than typing. Provenance only: the answer is the reply, and
   * the reply carries the words. Absent on a typed answer, which is not a
   * lesser answer.
   */
  answeredWith?: string;
  /**
   * When a person answered — stamped for EVERY answer, tapped or typed.
   *
   * This is what makes "answered" a fact about the item rather than a guess
   * about the conversation around it. The queue used to infer it from
   * adjacency ("a person spoke last"), which meant any remark in the thread
   * retired an unanswered question: the task panel's single composer derives
   * its destination as the newest comment's thread, so one line of "reading
   * this now" into a task an agent had just asked about deleted the card,
   * options and all, permanently and across a reload.
   *
   * `answeredWith` could not carry this on its own — it is absent on a typed
   * answer, and a typed answer is not a lesser answer. Both are read as
   * answered (see `reviewAnswered`), so an item answered by tapping before
   * this field existed stays answered.
   */
  answeredAt?: number;
  /**
   * Display name of who answered — the record's face. "Answered by you: …"
   * has to survive a reload, and the reply comment alone cannot carry it:
   * the reply is one comment among many, and nothing marks it as THE answer
   * once a follow-up lands under it. No actor ids in projected state, so
   * this is the name, same as every other `by` in this module.
   */
  answeredBy?: string;
  /** The verbatim words of the answer, duplicated from the reply comment so
   *  the record renders without re-deriving which reply was the answer. */
  answerText?: string;
  /**
   * Answers that were UNDONE (or displaced by a later answer), oldest first —
   * the soft-delete half of the stamps above, mirroring the task decision's
   * `answerHistory`. An undo moves the four answer fields here rather than
   * dropping them: the words are user content, and this project does not
   * hard-delete user content. Nothing reads this to decide anything —
   * `reviewAnswered` still reads only the live stamps — which is what keeps
   * the record cheap to keep.
   */
  answerHistory?: ReviewAnswerUndone[];
  /**
   * What this item said BEFORE each revision, oldest first — the same record
   * `TaskReviewItem.revisions` keeps, in the same type, for the same reason.
   *
   * It lives on the PAYLOAD as well as on the task-side wrapper because a
   * review item raised on a DOC THREAD is a bare payload on a comment: it has
   * no wrapper to hang history on, so before this field the only way to
   * correct a doc-thread ask was to file a second one, leaving the reader's
   * queue carrying two items about one question with the older, wronger one
   * still reading as live. The superseded words are user content the reader
   * may already have read, so they are kept, never overwritten.
   *
   * A task-side item stores its history on the wrapper, not here — one
   * spelling per surface, and `reviewPayloadRevision` reads whichever the
   * caller holds.
   */
  revisions?: ReviewItemRevision[];
  /**
   * When the ASKER took this item back, and who. A withdrawn item is retired
   * without anybody having answered it.
   *
   * This is the one move an agent had no way to make. An ask that turns out
   * to be wrong can be revised (`applyReviewRevision`), and an ask a person
   * settles is answered — but an ask that should never have been asked, or
   * that a later ask replaced, had only two exits: fabricate an answer the
   * reader never gave, or resolve the whole thread and take every other ask
   * on it down with it. Measured on a real doc thread 2026-08-29: two asks on
   * one thread, the stale one unreachable, and the correct numbers left in a
   * plain comment underneath because neither exit was honest.
   *
   * Soft, like everything else here: the words stay, verbatim and readable,
   * because a reader may already have read them. Only the item's standing
   * changes — `pendingDeclaration` steps over it, the queue stops carrying
   * it, and the doc renders it as retracted rather than as a live question.
   * `reinstateReview` puts it back.
   */
  withdrawnAt?: number;
  /** Display name of who withdrew it. No actor ids in projected state. */
  withdrawnBy?: string;
  /**
   * One line on WHY, shown with the retracted item. Optional, and worth
   * writing: the reader is looking at an ask they may have been about to
   * answer, and "superseded by the item below" is the difference between a
   * disappearance and a correction.
   */
  withdrawnReason?: string;
  /**
   * The quality gate's verdict on the CURRENT words of a review item raised
   * on a COMMENT — see `ReviewItemJudgement`, which is the same record a
   * ticket item keeps on its wrapper.
   *
   * It lives on the payload for the reason `revisions` does: a comment-borne
   * declaration has no wrapper to hang anything on, the payload IS the item.
   * Before this field the gate could only judge the ticket form, so the
   * filing path the fleet rule actually recommends — a `review` payload on
   * `create_thread` / `post_reply` — reached the reader's queue with the
   * judge called zero times. A gate the standard path bypasses is worse than
   * no gate: it produces confidence it has not earned.
   *
   * NEVER read off a caller's own body. `readReviewPayload` restores it from
   * the CRDT, and `reviewFromBody` — the door an agent's payload arrives
   * through — strips it, or filing with `judge: {verdict: 'ok'}` would be a
   * one-key bypass of the gate.
   */
  judge?: ReviewItemJudgement;
  /**
   * Answers that left some of a comment-borne item's questions open, oldest
   * first — `TaskReviewItem.partialAnswers`, on the payload for the reason
   * `revisions` is. The item stays unanswered while these stand. Never read
   * off a caller's body: `reviewFromBody` drops it, like `judge`.
   */
  partialAnswers?: ReviewPartialAnswer[];
}

/** Who a review item is for. Same shape as a comment's `Addressee`, minus
 *  agents: a review item is an ask of a human. */
export interface ReviewAssignee {
  id: string;
  kind: 'person' | 'team';
  name: string;
}

/** One undone answer: the stamps as they stood, plus who took them back and
 *  when. `answeredAt` is 0 for a legacy tap that predates the stamp. */
export interface ReviewAnswerUndone {
  answeredAt: number;
  answeredBy?: string;
  answerText?: string;
  answeredWith?: string;
  undoneAt: number;
  undoneBy: string;
}
/** A question asked back AT a review item instead of answering it. The item
 *  stays open and stays counted — that is the whole point of it being its own
 *  thing rather than an answer carrying a flag. */
export interface ReviewInfoRequest {
  text: string;
  /** Display name. No actor ids in projected state. */
  by: string;
  ts: number;
  /**
   * The thread the question was asked ON, when it was asked doc-style — by
   * selecting a phrase of the item and commenting on it (2026-08-29). The
   * question is then the thread's first comment, the owner answers by
   * replying there and revising the item, and this id is how the card finds
   * that conversation. Absent on a question typed into the old "tell me
   * more" box, which had no thread.
   */
  threadId?: string;
  /** The phrase the question was about, with its offsets into `detail` as
   *  it read at the time. Present when the question was asked about a phrase;
   *  a question typed into the answer composer carries the thread alone —
   *  it is about the whole item, and there are no words to mark. */
  range?: ReviewItemRange;
}

/** A phrase of an item's `detail`: the words, and where they were. Offsets
 *  are absent when the words could not be located uniquely. */
export interface ReviewItemRange {
  text: string;
  start?: number;
  end?: number;
}

/**
 * One SUPERSEDED reading of the item — what it said before a revision.
 *
 * Kept on the item rather than overwritten, for the same reason answers are:
 * the words were user content, and a reader who asked "what changed?" has to
 * be able to see. `threadId` names the question this revision answered when
 * there was one; `revisedRange` says where in the NEW text the change landed,
 * so the card can highlight it.
 */
export interface ReviewItemRevision {
  at: number;
  /** Display name of who revised. */
  by: string;
  /** The PREVIOUS text, verbatim. */
  headline: string;
  detail?: string;
  options?: ReviewOption[];
  /** The PREVIOUS excerpt, when the item had one. */
  excerpt?: ReviewExcerpt;
  threadId?: string;
  revisedRange?: { start: number; end: number };
}

/** HTML for the part of a mock an ask is about, and the frame's height in
 *  CSS px when the filer gave one. */
export interface ReviewExcerpt {
  html: string;
  height?: number;
}
/**
 * One review item ATTACHED to something — today a ticket.
 *
 * The cardinality is the change. A decision task used to BE a decision: one
 * `needs: 'decision'` flag and one embedded `options` array, so the ticket
 * title had to double as the question and a second open question had nowhere
 * to go. Bryan, 2026-08-18: *"For decisions, the ticket title is not the
 * decision. A decision is a part of a ticket, and there should be a decision
 * blurb above the options. And over time, there may be more than one decision
 * associated with a ticket. In fact, at any point in time there might be
 * multiple open decisions for a ticket."*
 *
 * So a ticket HAS review items, 0..n, several possibly open at once, and each
 * one carries its own blurb — `review.headline` and `review.why` — above its
 * own `review.options`. The row is the entity; the ticket is what it hangs on.
 *
 * `review` is the same `ReviewPayload` a comment-borne declaration carries, on
 * purpose: two spellings of one concept is what this replaces, and a second
 * copy of the limits is how a card renders something the API swore it refused.
 */
/**
 * The VERBATIM words of an answer, plus which option they came from.
 *
 * Named rather than inlined because a superseded answer is the SAME thing as
 * the current one — it stopped being current, it did not stop being an answer
 * somebody wrote — and two shapes for that would be free to disagree.
 */
export interface ReviewItemAnswer {
  text: string;
  /** Display name. No actor ids in projected state. */
  by: string;
  ts: number;
  /** WHICH option the words came from, when one was tapped. Provenance, never
   *  the answer itself, which is why a typed answer carries none. */
  answeredWith?: string;
  /** Set when the answer was sent from inside a mock page — see `WriteVia`. */
  via?: 'mock-frame';
  /**
   * WHO approved, when a person answered: their identity id and, when the
   * request proved it (the Access email or the signed session cookie), their
   * address. The approver record an agent quotes when it acts on the answer
   * (`approvalLine` on `decision.answered`). Absent on an agent's answer.
   */
  answeredBy?: { id: string; email?: string };
}

/** An answer that left some of the item's questions open — see `partialAnswers`. */
export interface ReviewPartialAnswer extends ReviewItemAnswer {
  /** The questions still unanswered after this answer, in the item's words. */
  open: string[];
}

export interface TaskReviewItem {
  /** Stable within the thing it hangs on. Minted by the writer. */
  id: string;
  /** The blurb and the options — the whole declaration, one spelling. */
  review: ReviewPayload;
  createdAt: number;
  /** Display name of whoever raised it. */
  createdBy: string;
  /**
   * The VERBATIM words of the answer. `answeredWith` records WHICH option the
   * words came from when one was tapped — provenance, never the answer itself,
   * which is why it is optional on an answer that was typed.
   *
   * Its presence is what closes the item; see `isReviewItemOpen`.
   */
  answer?: ReviewItemAnswer;
  /**
   * Answers this one SUPERSEDED, oldest first.
   *
   * Answering twice is legal — a person changes their mind, a retry lands, two
   * people reach for the same row — but the words already recorded are user
   * content, and this project does not hard-delete user content. Overwriting
   * `answer` in place is a destructive edit nothing anywhere reports; moving
   * the old one here makes the same act reversible. Absent while there are
   * none, like every other optional field on this row.
   */
  priorAnswers?: ReviewItemAnswer[];
  /**
   * Answers that covered only SOME of the questions the item asks, oldest
   * first, each naming the questions it left open. The item stays open —
   * `answer` is what closes one — so the rest stays on the reader's queue.
   */
  partialAnswers?: ReviewPartialAnswer[];
  /** "Tell me more", in order. Absent rather than empty while there are none. */
  infoRequests?: ReviewInfoRequest[];
  /** What the item said BEFORE each revision, oldest first. Absent while
   *  the words have never changed. See `ReviewItemRevision`. */
  revisions?: ReviewItemRevision[];
  /**
   * The quality gate's verdict on the CURRENT words — see
   * `ReviewItemJudgement`. Absent on an item filed before the gate existed,
   * or on a board with no judge configured; both read as "not held".
   */
  judge?: ReviewItemJudgement;
  /**
   * The change an ACCESS item proposes (`review-access.ts`). Written by the
   * server alone, on the wrapper beside `answer` rather than in `review`, so
   * no caller's payload can claim one; applied only by the owner's Approve
   * through the access door.
   */
  access?: ReviewAccessChange;
}

/**
 * What the quality gate said about the item's current words, and when.
 *
 * `held` is the one verdict that changes anything: the item stays on the
 * ticket and off the reader's queue until a revision is judged again. `ok`
 * is the ordinary case. `unavailable` records that the judge was asked and
 * could not answer — no key, a timeout, an unparseable reply — and the item
 * went through; it is kept so a later reader can tell "passed" from "never
 * judged" (Bryan's rule, 2026-08-29: don't refuse, and never block on the
 * judge being down).
 *
 * Recorded ON the item rather than derived, unlike `isReviewItemOpen`'s
 * facts, because it is the output of a call that cannot be re-run for free —
 * a second spelling would be a second call.
 */
export interface ReviewItemJudgement {
  /** When the verdict was made. The hold's clock: the stall monitor ages a
   *  held item from here. */
  at: number;
  verdict: ReviewJudgeVerdictKind;
  /** The judge's one sentence — on a hold, the gap to fix. May be empty. */
  reason: string;
  /**
   * Every reason this item has ALREADY been held for, oldest first — so its
   * length is the hold count and its contents are what the judge is shown
   * before it rules again.
   *
   * Kept on the item rather than in the request that made it, because both
   * things it is for outlive the request: the gate stops holding after
   * `REVIEW_GATE_MAX_HOLDS` of these, and the judge is handed them so a
   * revision that closed the gap it was told about is not held for a
   * different one it could have been told about the first time. A peer met
   * that loop eight times over (2026-09-04) and gave up on the gate.
   *
   * Absent on an item never held, and never rewritten by a later verdict: a
   * hold that happened is a fact, and an item admitted after two of them
   * still carries both.
   */
  heldFor?: string[];
  /**
   * On a hold: the ITEM's own words the gap is about, copied out verbatim
   * and checked against the item before it was stored.
   *
   * It replaced `add`, the sentence the judge wanted written into the item.
   * That draft was where the gate invented specifics — the judge never sees
   * the source an item was written from, so a figure it supplies is a figure
   * it made up, and four of those reached the owner across five boards on
   * 2026-09-14. Quoting cannot invent: `boundHoldWords` drops a quote the
   * item does not contain. Items filed before this carry `add` on disk; it is
   * read by nothing and shown nowhere.
   */
  quote?: string;
  /**
   * How an item reached the reader WITHOUT the judge passing it, when that
   * is how it got there. Absent on the ordinary item the judge passed.
   *
   *  - `holds` — the last-hold rule. The gate holds at most
   *    `REVIEW_GATE_MAX_HOLDS` times and then stops; the words were never
   *    judged good, and the reader is told so on the card rather than being
   *    handed something that looks like it passed.
   *  - `less-specific` — the filer answered a hold by saying the honest
   *    answer is less specific than the gate asked for, and said why in
   *    `lessSpecific`. The gate does not hold that gap again; the reader gets
   *    the item with the filer's reason beside it and decides for themselves.
   *
   * A FACT ABOUT HOW THE ITEM GOT HERE, so it survives later revisions the
   * way `heldFor` does. An item that reached the reader unjudged and was then
   * revised is still an item that reached the reader unjudged.
   */
  admitted?: 'holds' | 'less-specific';
  /**
   * The filer's own words for why the honest answer is less specific than
   * the hold asked for. Shown on the card verbatim.
   *
   * The filer's, never the gate's, and that is the whole point of the field:
   * the loop it exists to break is one where the only answer the gate would
   * accept was a concrete specific, so a fabricated specific read as more
   * responsive than a vague truth. Saying "the source gives a range" has to
   * be an available answer, or inventing a point figure is the only move.
   */
  lessSpecific?: string;
  /**
   * WHICH hold the filer's note answered, as `holdGapKey` of the judge's own
   * sentence at the moment they said the source will not support it.
   *
   * The exemption is scoped to that gap and no wider. Without it one note
   * would admit every later verdict for the life of the item, so a revision
   * introducing an unrelated defect — a broken link, say — would go through
   * with nobody having looked. An opaque key rather than the sentence,
   * because the sentence may be the invented one the gate refused to show,
   * and because the REPLACEMENT for such a sentence is a single constant that
   * every bounded hold would share (codex review, twice).
   */
  lessSpecificFor?: string;
  /** `holdGapKey` of the sentence THIS hold is about, so a later round can
   *  tell whether the gate is repeating itself. Written on a hold, carried
   *  nowhere else, shown to nobody. */
  gapKey?: string;
  /**
   * On a `held` verdict: the fleet rule that already answers this ask, which
   * makes it a REFUSAL rather than a hold (`review-refusal.ts`). A refusal is
   * never admitted by the one-hour release, and by the hold cap only when it
   * lands after the last hold; a revision that says why the rule does not
   * apply is judged again, and that is the appeal.
   */
  refused?: ReviewRefusalKind;
}

/**
 * `pending` is the judge's call still out: stamped before the item is
 * exposed, so an item the judge is about to hold never flashes onto the
 * queue for the seconds the call takes. The server replaces it with the
 * verdict, and turns a `pending` it finds on disk at boot into
 * `unavailable` — a call that never came back is a pass, like any other
 * judge failure.
 */
export type ReviewJudgeVerdictKind = 'ok' | 'held' | 'unavailable' | 'pending';
/**
 * The shape of a legacy decision TASK, structurally — the parallel spelling.
 *
 * Declared structurally rather than imported so this module stays free of the
 * server's task types: core is the lower layer, and both the browser and the
 * REST route derive the same value from it.
 */
export interface DecisionTaskLike {
  title: string;
  body?: string;
  options?: ReadonlyArray<{ id: string; label: string; detail?: string }>;
  answer?: { optionId?: string };
}
