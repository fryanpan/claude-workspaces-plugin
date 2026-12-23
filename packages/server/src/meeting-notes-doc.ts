/**
 * Where composed meeting notes LAND: the block-addressed edits a tick
 * produced, applied to the meeting's own doc, plus the server-side glue that
 * joins the composer to the doc and the project to the composer.
 *
 * THE WRITE GOES THROUGH `DocStore.applyBlockEdits`, THE SAME VERB EVERY OTHER
 * AGENT USES. Not the filesystem — a meeting doc is a live bound doc and a
 * file write would be clobbered by the next flush — and no longer a private
 * merge of its own either. The note-taker is an agent editing a doc with the
 * operations the MCP block tools and the HTTP edit routes call; it has no
 * pathway nobody else has.
 *
 * THE SECTION IS NOT FOUND BY ITS HEADING TEXT ANY MORE, AND THAT IS THE FIX.
 * It used to be re-located per write by searching for a heading reading
 * "Meeting notes". A person renaming that heading orphaned the section, so the
 * next tick found none and opened a SECOND one below the first — one of the
 * four failures a real meeting produced. The session remembers the BLOCK ID of
 * the heading it opened, learned from the outline after its first batch lands.
 * An id survives a rename, so the rename is now a non-event.
 *
 * Authorship, not a ledger, decides what may be replaced. `applyBlockEdits`
 * writes directly into a block still marked as this agent's, and turns an edit
 * naming anything else into a suggestion — including one of the agent's own
 * blocks that a person has since touched, because the doc clears the mark the
 * moment they do (`clearAuthorshipOnPersonEdit`). The ownership ledger, the
 * merge planner and the ledger's file on disk all existed to answer that
 * question from beside the doc, and could lose track of a block the browser
 * re-created. They are gone.
 *
 * A RENAME REWRITES THE NOTES ALREADY WRITTEN, and does it as a TARGETED
 * replacement rather than a re-compose (owner, 2026-08-29: "rewrite them" — he
 * does not want the same person reading as "Speaker B" above a rename and by
 * name below it). `relabelNotesSection` and `retagSpeakerInNotes` in
 * `notes-speaker-tags.ts` change only the tokens this agent wrote, in place,
 * in blocks it still owns. A two-word correction must cost no more than two
 * words: expressed as block edits it would re-create every bullet it touched
 * and take the reader's comment anchors with them.
 *
 * A SPOKEN CORRECTION IS THE SAME SHAPE AND A DIFFERENT SUBJECT. "No, I said
 * Thursday" fixes the WORDS of a note rather than the name of a voice, and it
 * arrives from the capture pass rather than from a gesture — but it is the
 * same targeted in-place edit (`applyNotesCorrection`). What it adds is the
 * question a rename never has to ask: whose note is this? A rename sweeps only
 * names the agent itself wrote; a correction changes what a note SAYS, so it
 * may rewrite only the agent's own and must propose on anybody else's. That
 * resolution lives in `meeting-notes-correction.ts`.
 *
 * AND THE ENGINE'S OWN LATE CORRECTION IS A THIRD KIND OF EDIT.
 * `reattributeNotesSection` does not change a name; it moves a MENTION from
 * one voice to another, because AssemblyAI's end-of-session pass decided a
 * turn belonged to somebody else. Which mentions move is read off each tag's
 * own provenance rather than off the voice.
 */

import {
  contentKind,
  formatDollars,
  formatPerHour,
  perHour,
  prose as proseNs,
} from '@claude-workspaces/core';
import type { prose } from '@claude-workspaces/core';
import { readRenamedEnv } from '@claude-workspaces/core/env-names';
import { tracked, trackedNested } from './held-sizes.ts';
import { docLookupUrl } from './meeting-lookup.ts';
import { correctNotesSection } from './meeting-notes-correction.ts';
import { type NotesDocMint, createNotesTargets } from './meeting-notes-target.ts';
import {
  type MeetingNotesDeps,
  type MeetingNotesOptions,
  type NotesCorrection,
  type NotesCorrectionResult,
  type NotesMeetingSummary,
  type NotesProjectContext,
  type NotesReattribution,
  type NotesRelabel,
  type NotesUpdate,
  type NotesWriteNoWords,
  type NotesWriteRefusal,
  type TickScheduler,
} from './meeting-notes.ts';
import {
  type ResearchFiled,
  type ReviewAsk,
  type TaskCaptureBoard,
  type TaskCaptureLookup,
  normalizedTitle,
  runTaskCapture,
  taskCaptureUrl,
} from './meeting-task-capture.ts';
import { type MeetingTitleStore, createMeetingTitler } from './meeting-titler.ts';
import { meetingTimingPath, readTranscript } from './meetings.ts';
import { dropBoundaryRepeats } from './notes-boundary-repeat.ts';
import { commentedBlockIds, sectionIds } from './notes-cleanup-scope.ts';
import { recordMeetingCost } from './notes-cost-store.ts';
import { foldDetailsIntoItem, itemFirstLine } from './notes-dictation.ts';
import {
  NOTES_AUTHOR_ID,
  type NotesDocStore,
  applyNotesBlockEdits,
  readNotesOutline,
  releaseNotesAuthorship,
} from './notes-doc-access.ts';
import { editCarriesWords, repairNotesEditAddresses } from './notes-edit-address.ts';
import { bulletNotesEdits } from './notes-edit-bullets.ts';
import { dedupeNotesEdits } from './notes-edit-dedupe.ts';
import { guardNotesEdits } from './notes-edit-guard.ts';
import { retagNotesGroups } from './notes-group-tags.ts';
import { notesTopicLevel } from './notes-heading-level.ts';
import {
  type NotesHeadingStore,
  type NotesSectionClaim,
  createNotesHeadingFileStore,
} from './notes-heading-store.ts';
import { stripInventedLinks } from './notes-invented-links.ts';
import {
  LEGACY_TRANSCRIPT_HEADING,
  dropLegacyTranscriptSection,
} from './notes-legacy-transcript.ts';
import { readNotesMethod } from './notes-method-store.ts';
import { guardNestEdits } from './notes-nest-guard.ts';
import { stripPendingClauses } from './notes-pending-clauses.ts';
import { createNotesQualityFiledFileStore } from './notes-quality-filed-store.ts';
import { type NotesQualityFiler, createNotesQualityFiler } from './notes-quality-filing.ts';
import {
  type NotesQualityPassResult,
  amendWithJudgedCoverage,
  runNotesQualityPass,
} from './notes-quality-pass.ts';
import type { NotesQualityBoard } from './notes-quality-review.ts';
import { applyRecapShape } from './notes-recap-apply.ts';
import { type NoteReference, referenceDate } from './notes-references.ts';
import { appendResearchPlaceholder } from './notes-research-placeholder.ts';
import { resolveSchemeLinks } from './notes-scheme-links.ts';
import { lastClaimedHeadingIndex, notesSectionFits } from './notes-section-fit.ts';
import { tidyNotesSection } from './notes-section-tidy.ts';
import { dropAskNotes, sameHeading } from './notes-solo-asks.ts';
import { addVoiceToNote, tagUntaggedNotes } from './notes-speaker-backfill.ts';
import {
  reattributeNotesSection,
  relabelNotesSection,
  retagSpeakerInNotes,
} from './notes-speaker-tags.ts';
import { type NotesDroppedEdit, createNotesTimingLog } from './notes-timing.ts';
import { createNotesWrittenBlocks, recordMarkedBlocks } from './notes-written-blocks.ts';

export type { NotesDocStore } from './notes-doc-access.ts';
export {
  type RelabelNotesResult,
  reattributeNotesSection,
  relabelNotesSection,
  retagSpeakerInNotes,
} from './notes-speaker-tags.ts';
export { appendResearchPlaceholder } from './notes-research-placeholder.ts';
/** Enough names to inform the composer; few enough that a thousand-row board
 *  cannot flood the prompt. */
const MAX_CONTEXT_TASKS = 30;

/**
 * How much of the board the per-tick reference search may scan.
 *
 * Far larger than `MAX_CONTEXT_TASKS`, and for the opposite reason: nothing
 * here reaches the prompt unless a tick's words named it, so the cost of a
 * big catalogue is a string scan rather than tokens. The cap exists only so
 * a board nobody has ever archived cannot turn one tick into a linear walk of
 * ten thousand rows.
 */
const MAX_REFERENCE_ROWS = 500;

/**
 * How much of one row's prose the loose matcher may read.
 *
 * The catalogue is assembled once per meeting and held for its length, so
 * this is the only number keeping that read proportional to the meeting
 * rather than to the board. Generous against what the scorer can use: its
 * body signal is at full strength once four of the request's words appear,
 * and four content words arrive long before a thousand characters do.
 */
const MAX_REFERENCE_BODY_CHARS = 1_000;

/** The slice of `TaskStore` the context gatherer needs. `id` is here for the
 *  reference catalogue, which needs a URL and not only a name. */
export interface NotesContextTasks {
  listTasks(workspaceId: string): Array<{
    id?: string;
    title: string;
    status: string;
    kind?: 'task' | 'goal';
    /** The row's prose. Read by the loose matcher only — a spoken
     *  description matches what somebody wrote in the ticket far more often
     *  than the few words of its title. */
    body?: string;
  }>;
}

/**
 * Which heading each meeting doc's notes are under, by BLOCK ID.
 *
 * THIS IS THE WHOLE OF WHAT REPLACED THE OWNERSHIP LEDGER'S SECTION HALF, and
 * it is one map from a meeting's ids to a block id. The ledger existed to answer "which
 * section is mine, and which lines in it may I replace"; the second half is an
 * attribute on the block now, and the first is this.
 *
 * WHY A REMEMBERED ID AND NOT A LOOKUP. Every other way of finding the section
 * again is a guess a person can invalidate. Heading TEXT was the shipped
 * answer, and a person renaming the heading made the next tick open a second
 * "Meeting notes" below theirs. AUTHORSHIP cannot do it either — precisely
 * because a rename CLEARS `cwAuthor` on the heading, so the heading a person
 * has just retitled stops being marked as the agent's while remaining the
 * section the agent is writing into. A block id changes under neither, so the
 * memory of it is what makes a rename a non-event.
 *
 * PER DOC **AND** PER MEETING, because a section is what ONE recording wrote:
 * two meetings live on one doc must not be handed each other's heading. What
 * a recording does when it finds a section a FINISHED meeting wrote is a
 * different question, answered in `notes-section-fit.ts` — it continues it.
 *
 * AND IT IS NO LONGER MEMORY ONLY. It used to be: a restarted server
 * remembered no heading and opened a new section on its first tick, so a
 * lunchtime deploy split one conversation across two `Meeting notes`
 * headings. The id is written beside the meeting's own transcript now
 * (`notes-heading-store.ts`), and the map in front of it is a cache. Keying
 * on the meeting is what keeps the two cases apart: an id the store already
 * knows belongs to the recording that opened it, and a new recording carries
 * a new id no record answers to.
 */
/** What a heading memory is keyed by. Both halves are load-bearing — see the
 *  `NotesHeadingMemory` note on cross-wiring. */
export interface NotesMeetingIds {
  docId: string;
  meetingId: string;
}

export interface NotesHeadingMemory {
  /**
   * The heading this meeting is writing under, or `undefined` when it has
   * none yet — a meeting that has not ticked, or one whose heading a person
   * has DELETED, which are the two cases that should open a section.
   *
   * Checked against the outline every time rather than trusted: a remembered
   * id whose block is gone is worse than no memory, because every edit
   * addressed to it would fail with `unknown-block` for the rest of the
   * meeting.
   */
  headingId(ids: NotesMeetingIds, outline: readonly prose.OutlineEntry[]): string | undefined;
  /**
   * Learn the heading a batch just opened: the one heading in `after` that was
   * not in `before` and that this agent wrote.
   *
   * Level-capped at THE LEVEL THIS DOC WRITES SECTIONS AT, because the
   * sub-topics a tick writes under its own heading are the agent's and new as
   * well. The heading this meeting is writing under is the shallow one.
   */
  learn(
    ids: NotesMeetingIds,
    before: readonly prose.OutlineEntry[],
    after: readonly prose.OutlineEntry[],
  ): void;
  /**
   * Take an existing heading as this meeting's section — what
   * `notesSectionForMeeting` does with an empty one.
   *
   * A WRITE, not a return value, and that is the point: one bullet from now
   * the section is not empty any more, so a next tick that had to re-derive
   * the same answer would find nothing free and open the twin this exists to
   * prevent.
   */
  adopt(ids: NotesMeetingIds, headingId: string, prior?: ReadonlySet<string>): void;
  /**
   * What was ALREADY in the section when this meeting took it over — the
   * previous recording's minutes, or the lines a person had typed there.
   *
   * Empty for a meeting that opened its own section, which is every meeting
   * that is not continuing one, so a reader of this set behaves exactly as it
   * did before continuation existed. The end-of-meeting quality pass is the
   * reader: a meeting is judged on the notes IT wrote, and being handed the
   * last recording's repeated bullets would file a bad-notes item against a
   * meeting that wrote none.
   *
   * In memory only: a server restarted mid-meeting has forgotten what the
   * section held when the meeting started, and answers the empty set, which
   * reads the whole section exactly as it did before.
   */
  priorIn(ids: NotesMeetingIds): ReadonlySet<string>;
  /** This meeting is (re)starting: forget whatever it remembered, so it asks
   *  `notesSectionForMeeting` again where it writes. Another meeting's memory
   *  of the same doc is untouched — that is the whole reason the key carries
   *  the meeting id. */
  beginMeeting(ids: NotesMeetingIds): void;
  /**
   * Every section SOME meeting on this doc has claimed — this process's own
   * adoptions and opens, plus whatever the store holds from meetings that
   * have already stopped — each with the moment its meeting stopped, where
   * one was recorded.
   *
   * The durable half of "is this section a meeting's or the doc's own", and
   * the reason that question is not answered from authorship: starting a
   * recording releases every claim (`releaseNotesAuthorship`), so a finished
   * meeting's minutes read as authorless by design.
   */
  claimsIn(docId: string): ReadonlyMap<string, NotesSectionClaim>;
  /**
   * Every heading on this doc the note-taker has OPENED — each meeting's
   * section and every topic it wrote beside it.
   *
   * WIDER THAN {@link claimsIn}, AND FOR A DIFFERENT QUESTION. A claim says
   * whose a SECTION is, so it holds one heading per meeting and feeds the
   * continuation window. This says which headings are the minutes rather than
   * the document's own material, so a walk that would stop at the meeting's
   * second topic can carry on over it — topics are siblings at the section's
   * level since PR 1048 removed the container.
   *
   * IN MEMORY ONLY, deliberately. The durable record beside a meeting holds
   * its section, which is what a restart needs to avoid opening a second one;
   * a forgotten topic costs a repeat check its reach, which is the failure
   * this doc had before any of it existed rather than a new one.
   */
  topicsIn(docId: string): ReadonlySet<string>;
  /**
   * This meeting has STOPPED.
   *
   * What turns its section from "that meeting's, do not write here" into
   * "the doc's minutes, carry on under them" for the next recording. Written
   * beside the meeting's transcript, so a recording started after a restart
   * reads the same answer.
   */
  endMeeting(ids: NotesMeetingIds, at?: number): void;
}

/**
 * The section this meeting writes under: the one it remembers, else an
 * existing EMPTY one it may take over.
 *
 * CALL THIS, NOT `headingId`, ANYWHERE THE ANSWER DECIDES WHETHER A SECTION
 * IS OPENED.
 *
 * IT READS ITS OWN OUTLINE FOR THE ADOPTION HALF, and does not judge that off
 * the `outline` it is handed. Emptiness is invisible in a headings-only
 * outline — every section looks empty in one — and one of this function's two
 * callers is a hop away from a reader that asks for exactly that. Trusting
 * the argument would mean adopting a section full of the last meeting's notes
 * and writing this meeting's minutes into it. The caller's outline is still
 * used for the cheap half (is the remembered heading still there), and the
 * store is read only when nothing is remembered — the first tick of a
 * meeting, which already pays for a section-open write.
 */
export function notesSectionForMeeting(
  memory: NotesHeadingMemory,
  ids: NotesMeetingIds,
  outline: readonly prose.OutlineEntry[],
  docStore: NotesDocStore,
): string | undefined {
  const held = memory.headingId(ids, outline);
  if (held !== undefined) return held;
  const free = reusableNotesSection(
    readNotesOutline(docStore, ids.docId),
    memory.claimsIn(ids.docId),
  );
  if (free === undefined) return undefined;
  // WHAT IS ALREADY UNDER IT is not this meeting's work, and the one reader
  // that must not mistake it for this meeting's is the quality pass. Read off
  // the same outline the answer was decided on.
  memory.adopt(ids, free, sectionIds(readNotesOutline(docStore, ids.docId), free).blocks);
  return free;
}

/**
 * The id of the LAST heading a meeting has claimed on this doc, when new
 * minutes may carry on under it — else undefined, and this meeting starts a
 * topic of its own.
 *
 * FOUND BY RECORD, NEVER BY WORDS. There is no reserved section to match on
 * (owner, 2026-09-15), so the only thing that says a heading belongs to the
 * minutes rather than to the document is that some meeting wrote it down.
 * `notes-section-fit.ts` is the test of whether that meeting is finished
 * enough for this one to continue under it.
 *
 * ADOPTION IS WHAT MAKES IT STICK. The caller records the answer in the
 * heading memory, so from the second tick on this meeting knows which heading
 * is its own — without that, the bullets THIS meeting had just written would
 * read as somebody's work on the next tick and it would start a second topic
 * anyway.
 */
function reusableNotesSection(
  outline: readonly prose.OutlineEntry[],
  claims: ReadonlyMap<string, NotesSectionClaim>,
): string | undefined {
  const at = lastClaimedHeadingIndex(outline, claims);
  if (at < 0) return undefined;
  return notesSectionFits(outline, claims) ? outline[at]?.id : undefined;
}

export function createNotesHeadingMemory(store?: NotesHeadingStore): NotesHeadingMemory {
  // KEYED BY DOC **AND** MEETING. Keyed by doc alone, two recordings into one
  // doc cross-wired: the second one's `beginMeeting` wiped the first one's
  // memory, so the first one's next tick either adopted the second's heading
  // or opened a third section under a doc that already had two.
  //
  // The map is now a CACHE over `store`, which keeps the same fact beside the
  // meeting's transcript. Without one the memory behaves exactly as it did:
  // remembered for the life of the process and no longer.
  const byMeeting = tracked('meeting-notes-doc.byMeeting', new Map<string, string>());
  // Every heading this PROCESS has seen a meeting take, per doc, with the
  // moment that meeting stopped once it has. Added to and never removed by
  // `beginMeeting`: which recording opened a section is a fact about the doc
  // that outlives the recording, and it is what says whether the next one is
  // continuing a finished meeting's notes or writing beside a live one's.
  const claimedByDoc = trackedNested(
    'meeting-notes-doc.claimedByDoc',
    new Map<string, Map<string, NotesSectionClaim>>(),
  );
  // Every heading the note-taker has OPENED on a doc, sections and their
  // sibling topics alike. See `topicsIn` for why this is not the claim map.
  const topicsByDoc = trackedNested(
    'meeting-notes-doc.topicsByDoc',
    new Map<string, Set<string>>(),
  );
  // A CLAIM IS ALWAYS RECORDED LIVE, INCLUDING OVER A FINISHED ONE. The
  // meeting claiming the heading is recording right now, and the heading it
  // takes over is its section until IT stops — otherwise a third recording
  // would read the previous meeting's stop, find the section continuable, and
  // write into a section a meeting is live in.
  const claim = (docId: string, headingId: string): void => {
    const held = claimedByDoc.get(docId);
    if (held) held.set(headingId, { headingId });
    else claimedByDoc.set(docId, new Map([[headingId, { headingId }]]));
  };
  // What each meeting found in the section it adopted, by meeting key. Only a
  // meeting that CONTINUED somebody's section has an entry.
  const priorByMeeting = trackedNested(
    'meeting-notes-doc.priorByMeeting',
    new Map<string, ReadonlySet<string>>(),
  );
  const keyOf = ({ docId, meetingId }: NotesMeetingIds): string => `${docId}::${meetingId}`;
  const present = (id: string, outline: readonly prose.OutlineEntry[]): boolean =>
    outline.some((e) => e.id === id && e.kind === 'heading');
  /** What this meeting is writing under, reading through to the store on a
   *  cache miss — which is every read of the first tick after a restart. */
  const remembered = (ids: NotesMeetingIds): string | undefined => {
    const key = keyOf(ids);
    const held = byMeeting.get(key);
    if (held !== undefined) return held;
    const stored = store?.read(ids);
    if (stored !== undefined) byMeeting.set(key, stored);
    return stored;
  };
  /** Forget it in both places. Used only where the heading is GONE from the
   *  doc: a remembered id whose block no longer exists would fail every edit
   *  addressed to it for the rest of the meeting. */
  const forget = (ids: NotesMeetingIds): void => {
    byMeeting.delete(keyOf(ids));
    store?.clear(ids);
  };
  return {
    headingId(ids, outline) {
      const id = remembered(ids);
      if (id === undefined) return undefined;
      if (present(id, outline)) return id;
      forget(ids);
      return undefined;
    },
    adopt(ids, headingId, prior) {
      byMeeting.set(keyOf(ids), headingId);
      if (prior !== undefined && prior.size > 0) priorByMeeting.set(keyOf(ids), prior);
      claim(ids.docId, headingId);
      store?.write(ids, headingId);
    },
    priorIn(ids) {
      return priorByMeeting.get(keyOf(ids)) ?? new Set<string>();
    },
    learn(ids, before, after) {
      const known = new Set(before.map((e) => e.id));
      // READ OFF THE DOC AS IT WAS BEFORE THE BATCH — the headings the batch
      // just added are the ones being judged, so letting them vote on the
      // level would let a sub-topic redefine what a section is.
      const topic = notesTopicLevel(before.length > 0 ? before : after);
      const opened = after.filter(
        (e) =>
          e.kind === 'heading' &&
          !known.has(e.id) &&
          e.author === NOTES_AUTHOR_ID &&
          (e.level ?? topic) <= topic,
      );
      // EVERY TOPIC IS RECORDED, NOT ONLY THE FIRST. The first is this
      // meeting's SECTION and the rest are its siblings, and until they were
      // written down nothing could tell them from the document's own headings
      // once `releaseNotesAuthorship` had run — which is how a paused meeting
      // came back and re-opened eight topics the doc already had. Recorded
      // here rather than as claims, because a claim answers whose a section is
      // and a second claimed heading would move the continuation window onto
      // the meeting's last topic (`topicsIn`).
      const topics = topicsByDoc.get(ids.docId) ?? new Set<string>();
      for (const e of opened) topics.add(e.id);
      if (topics.size > 0) topicsByDoc.set(ids.docId, topics);
      const held = remembered(ids);
      if (held !== undefined && present(held, after)) return;
      const first = opened[0];
      if (first) {
        byMeeting.set(keyOf(ids), first.id);
        claim(ids.docId, first.id);
        store?.write(ids, first.id);
      } else if (held !== undefined) forget(ids);
    },
    topicsIn(docId) {
      const out = new Set(topicsByDoc.get(docId) ?? []);
      // A SECTION IS A TOPIC TOO. One adopted rather than opened is claimed
      // and never passes through `learn`, so without this the walk would stop
      // at the heading the previous meeting continued under.
      for (const id of claimedByDoc.get(docId)?.keys() ?? []) out.add(id);
      return out;
    },
    claimsIn(docId) {
      const out = new Map<string, NotesSectionClaim>();
      // SEVERAL MEETINGS CAN HAVE CLAIMED ONE HEADING — that is what
      // continuing a section means — so the claims on it are folded into one
      // answer, and the fold is not "the last record wins".
      //
      // A heading is LIVE if ANY claimant has recorded no stop: one meeting
      // still recording under it is enough to make it that meeting's, and the
      // meeting it continued having stopped says nothing. Where they have all
      // stopped, the LATEST stop is the one the window is measured from,
      // because that is when the conversation this section holds last had
      // somebody in it.
      const add = (claim: NotesSectionClaim): void => {
        const held = out.get(claim.headingId);
        if (held === undefined) {
          out.set(claim.headingId, claim);
          return;
        }
        if (claim.endedAt === undefined || held.endedAt === undefined) {
          out.set(claim.headingId, { headingId: claim.headingId });
          return;
        }
        out.set(claim.headingId, {
          headingId: claim.headingId,
          endedAt: Math.max(held.endedAt, claim.endedAt),
        });
      };
      for (const held of claimedByDoc.get(docId)?.values() ?? []) add(held);
      for (const stored of store?.claimsIn?.(docId) ?? []) add(stored);
      return out;
    },
    endMeeting(ids, at = Date.now()) {
      const headingId = remembered(ids);
      if (headingId === undefined) return;
      const held = claimedByDoc.get(ids.docId);
      if (held) held.set(headingId, { headingId, endedAt: at });
      store?.finish(ids, at);
    },
    beginMeeting(ids) {
      // IN MEMORY ONLY, AND THAT IS THE RESTART FIX. A meeting id is minted
      // from the millisecond a recording started, so a session starting under
      // one the store already knows is the SAME recording coming back after a
      // restart — and it must find the section it opened rather than open a
      // second one. A genuinely new recording carries a new id, which no
      // record answers to, so it still gets a section of its own.
      byMeeting.delete(keyOf(ids));
    },
  };
}

/**
 * Docs already reported as keeping a `Raw transcript` section this process.
 * The condition is a property of the DOC, not of the tick, so a meeting that
 * ticks for an hour would otherwise say the same line sixty times.
 */
const legacyKeptReported = tracked('meeting-notes-doc.legacyKeptReported', new Set<string>());

function noteLegacyKept(docId: string): void {
  if (legacyKeptReported.has(docId)) return;
  legacyKeptReported.add(docId);
  console.log(
    `[meeting-notes] the "${LEGACY_TRANSCRIPT_HEADING}" section in ${docId} is not ` +
      "the old note-taker's, so it stays",
  );
}

/**
 * One line per edit the guard refused.
 *
 * NOT DEDUPLICATED, unlike the legacy-transcript line above. A refusal is a
 * property of ONE TICK's reply, not of the doc: the same model making the
 * same mistake twice in a meeting is the signal that the prompt rule is not
 * landing, and collapsing the two lines into one would hide exactly that.
 */
function noteGuardRefusal(docId: string, meetingId: string, why: string): void {
  console.log(`[meeting-notes] ${docId} meeting ${meetingId}: refused ${why}`);
}

/** One line per replace the guard turned into an insert. A different verb
 *  from a refusal on purpose: nothing was dropped, so a reader counting lost
 *  edits must not find this line among them. */
function noteGuardKept(docId: string, meetingId: string, why: string): void {
  console.log(`[meeting-notes] ${docId} meeting ${meetingId}: kept ${why}`);
}

/**
 * One line per tick whose words were recovered from a failed address.
 *
 * IT SAYS HOW MANY LANDED, not only how many were tried, because the repair
 * can itself fail — a doc whose section has gone takes neither batch — and a
 * line reading "2 notes re-addressed" over a doc that took none would be the
 * second lie in this file's history. `console.warn` rather than `log`: a
 * repair means the composer addressed something wrongly, which is worth
 * seeing in a quiet log even though the meeting kept its note.
 */
function noteAddressRepair(
  docId: string,
  meetingId: string,
  repaired: readonly string[],
  landed: number,
): void {
  console.warn(
    `[meeting-notes] ${docId} meeting ${meetingId}: recovered ${landed} of ` +
      `${repaired.length} note${repaired.length === 1 ? '' : 's'} whose address the doc ` +
      `could not honour — ${repaired.join(', ')}`,
  );
}

/**
 * One line per tick that composed a link it was never given.
 *
 * ONE LINE WITH A COUNT, not a line per link, and unlike a refusal it says
 * every URL it dropped: a tick that invents four addresses invented them from
 * one belief, and the addresses themselves are the evidence for whoever is
 * reading whether the compose prompt is drifting.
 */
function noteSchemeCitations(
  docId: string,
  meetingId: string,
  result: { linked: readonly string[]; dropped: readonly string[] },
): void {
  console.log(
    `[meeting-notes] ${docId} meeting ${meetingId}: dropped ${result.dropped.length} ` +
      `scheme citation${result.dropped.length === 1 ? '' : 's'} naming no row the tick was ` +
      `given — ${result.dropped.join(', ')}`,
  );
}

function noteInventedLinks(docId: string, meetingId: string, dropped: readonly string[]): void {
  console.log(
    `[meeting-notes] ${docId} meeting ${meetingId}: dropped ${dropped.length} invented ` +
      `link${dropped.length === 1 ? '' : 's'} — ${dropped.join(', ')}`,
  );
}

/**
 * Why a tick's edits did not reach the doc.
 *
 * NAMED RATHER THAN COUNTED, because "doc write skipped" was for weeks the
 * only thing production said about a meeting whose notes stopped growing —
 * and it covered four unrelated failures at once. `no-doc` is a lookup that
 * came back empty (an evicted or deleted doc); `not-prose` is a doc that is
 * not a notepad; `store-refused` is the store declining the batch outright;
 * `all-edits-failed` is every edit in the batch naming a block that is no
 * longer there; `guard-refused` is `notes-edit-guard.ts` emptying the batch
 * because every edit in it touched the meeting's own section heading. Only
 * `store-refused` and `all-edits-failed` are a compose worth retrying —
 * a guarded batch would be refused again — and no amount of reading the old
 * line could tell them apart.
 */
export type NotesWriteSkip =
  | 'no-doc'
  | 'not-prose'
  | 'store-refused'
  | 'all-edits-failed'
  | 'guard-refused';

/** What a tick's write came to: `null` when it landed, else why it did not. */
export type NotesWriteResult = null | NotesWriteSkip;

/**
 * Write one tick's edits into its meeting doc, through the shared
 * `applyBlockEdits` verb. A skip reason — never a throw — when the doc is
 * gone, is not prose, or the whole batch failed: a meeting on a vanished doc
 * still has its transcript file, and a flat doc is not a notepad.
 */
export function applyNotesUpdate(
  docStore: NotesDocStore,
  update: NotesUpdate,
  heading: NotesHeadingMemory,
  opts: {
    dataDir?: string;
    /**
     * The notes each meeting's previous write added, by `docId|meetingId` —
     * what a restatement across the tick boundary is compared against
     * (`notes-boundary-repeat.ts`). Absent, no such comparison is made.
     */
    recentWrites?: Map<string, ReadonlySet<string>>;
    /** The headings a solo speaker asked for, by `docId|meetingId`, kept
     *  for the tidy at the meeting's end (`notes-solo-asks.ts`). */
    askedHeadings?: Map<string, readonly string[]>;
    /** Every list item each meeting has added, by `docId|meetingId`: the
     *  notes a speaker backfill may tag (`notes-speaker-backfill.ts`).
     *  Recorded only alongside `recentWrites`. */
    meetingWrites?: Map<string, Set<string>>;
    /**
     * The applier's per-edit verdicts, handed back for the log.
     *
     * `all-edits-failed` used to be the whole answer, and it names a symptom
     * rather than a cause: five ops can fail five different ways and the line
     * read the same for all of them. A callback rather than a wider return
     * type because every caller of this function compares its result to a
     * string, and a tick whose write LANDED wants none of this.
     */
    onOutcomes?: (outcomes: readonly prose.BlockEditOutcome[]) => void;
    /**
     * Called when words from this batch are in the doc — an insert or a
     * replace that applied, or a note the address repair re-homed.
     *
     * A `null` result says the batch landed, not that it wrote a note: a
     * regroup lands too, including one applied beside a note the guard took
     * out of the same batch. The not-written notice needs the difference and
     * cannot get it from the edits it composed, which carry words either way.
     * A callback for the reason `onOutcomes` is one.
     */
    onWordsLanded?: () => void;
  } = {},
): NotesWriteResult {
  const doc = docStore.get(update.docId);
  if (!doc) return 'no-doc';
  if (contentKind(doc.meta.type) !== 'prose') return 'not-prose';
  // NO TRANSCRIPT IN THIS DOC (owner, 2026-09-03). A tick used to append the
  // meeting's own words here under `## Raw transcript`. It does not any more:
  // the notes are the shorter record a person has reviewed and edited, and
  // that is what both people and agents should be reading. A transcript is
  // unreviewed raw material, kept only to check exactly who said what and to
  // improve how we transcribe, so it belongs in the `-raw-transcript.md`
  // sister file beside the meeting's data dir. This call takes the section
  // back out of any doc that received one while the writer shipped; those
  // words are in that sister file, which is why removing them loses nothing —
  // and why it removes only the writer's exact fingerprint and never a
  // transcript a person put there themselves.
  const legacy = dropLegacyTranscriptSection(doc.ydoc, {
    boundPath: docStore.boundPathOf?.(update.docId),
    dataDir: opts.dataDir,
  });
  if (legacy === 'kept') noteLegacyKept(update.docId);
  // THE NOTES WRITTEN WHILE ONE VOICE WAS HEARD GET THAT VOICE'S TAG, on the
  // first tick that hears a second (`notes-speaker-backfill.ts`). Only the
  // notes THIS meeting wrote, before this batch: another meeting's notes in
  // the same doc carry the same author and are not this voice's.
  const meetingKey = `${update.docId}|${update.meetingId}`;
  if (update.untaggedVoice) {
    const mine = opts.meetingWrites?.get(meetingKey) ?? new Set<string>();
    const n = tagUntaggedNotes(doc.ydoc, update.untaggedVoice, NOTES_AUTHOR_ID, mine);
    if (n > 0) {
      console.log(
        `[meeting-notes] ${update.docId}/${update.meetingId}: ${n} note${n === 1 ? '' : 's'} ` +
          'written before a second voice tagged with the first',
      );
    }
  }
  if (update.edits.length === 0) return null;
  // Headings before and after, so the memory can tell the section this batch
  // OPENED from the topic headings it also wrote. Cheap: `headingsOnly` walks
  // the same blocks the batch is about to and returns a handful of entries.
  const before = readNotesOutline(docStore, update.docId, { headingsOnly: true });
  // THE MEMORY IS ASKED AGAINST THE WHOLE OUTLINE, NOT `before`. `before` is
  // headings only for the `learn` call below; `headingId` checks its
  // remembered id against the blocks that are actually there, so it needs the
  // outline the tick itself read.
  const full = readNotesOutline(docStore, update.docId);
  const notesHeadingId = notesSectionForMeeting(
    heading,
    { docId: update.docId, meetingId: update.meetingId },
    full,
    docStore,
  );
  // EVERY NOTE A BULLET, before the guard and the dedupe read the batch, so
  // both judge the notes in the shape they will land in (`notes-edit-bullets.ts`).
  // And no note left saying its point is unfinished (`notes-pending-clauses.ts`).
  const bulleted = stripPendingClauses(
    bulletNotesEdits(update.edits, { outline: full }).edits,
  ).edits;
  // A detail about a dictated page's last item nests INTO it (`notes-dictation.ts`).
  const shaped = foldDetailsIntoItem(bulleted, full, update.dictation, NOTES_AUTHOR_ID, (id) =>
    itemFirstLine(doc.ydoc, id),
  ).edits;
  // A bullet moves only under a lead above it, and a full point gathers only
  // bullets that share a word with it (`notes-nest-guard.ts`).
  const nested = guardNestEdits(shaped, full);
  for (const why of nested.refused) noteGuardKept(update.docId, update.meetingId, why);
  const guarded = guardNotesEdits(nested.edits, {
    notesHeadingId,
    outline: full,
    speech: update.tick.turns.map((t) => t.text),
    commented: () => commentedBlockIds(doc.ydoc),
    authorId: NOTES_AUTHOR_ID,
  });
  for (const why of guarded.refused) {
    noteGuardRefusal(update.docId, update.meetingId, why);
  }
  for (const why of guarded.kept) {
    noteGuardKept(update.docId, update.meetingId, why);
  }
  // EACH TOPIC HEADING ONCE, EACH NOTE ONCE (2026-09-14). After the guard, so
  // a replace it turned into an insert is judged against the note it was
  // meant to replace (`notes-edit-dedupe.ts`).
  const deduped = dedupeNotesEdits(guarded.edits, {
    notesHeadingId,
    // THIS MEETING'S OWN NOTES, WHEREVER THEY LANDED. A meeting whose topics
    // were all headings the doc already had never opens one, so it holds no
    // claim and the section set is empty — and a duplicate check scoped to a
    // section it does not have catches nothing. Authorship answers it with or
    // without a claim.
    ownedElsewhere: new Set(full.filter((e) => e.author === NOTES_AUTHOR_ID).map((e) => e.id)),
    // EVERY TOPIC SOME MEETING HAS OPENED HERE. The section walk stops at
    // the next heading of the section's own level, and a meeting's topics are
    // its section's siblings — so without this the repeat check sees the
    // first topic and nothing after it. Authorship covers that inside one
    // leg; across a pause it cannot, because starting a recording releases
    // every mark (`NotesDedupeContext.meetingTopics`).
    meetingTopics: heading.topicsIn(update.docId),
    outline: full,
    speech: update.tick.turns.map((t) => t.text),
    authorId: NOTES_AUTHOR_ID,
    commented: () => commentedBlockIds(doc.ydoc),
    prior: heading.priorIn({ docId: update.docId, meetingId: update.meetingId }),
  });
  for (const why of deduped.notes) noteGuardKept(update.docId, update.meetingId, why);
  // A POINT SAID AGAIN ACROSS THE TICK BOUNDARY is compared against what the
  // previous write added, at a looser bar than the whole-doc dedupe can use
  // (`notes-boundary-repeat.ts`). The voice that repeated it joins the note.
  const repeats = dropBoundaryRepeats(
    deduped.edits,
    full,
    opts.recentWrites?.get(meetingKey) ?? new Set(),
  );
  for (const v of repeats.voices) addVoiceToNote(doc.ydoc, v.blockId, v, NOTES_AUTHOR_ID);
  if (repeats.dropped > 0) {
    noteGuardKept(
      update.docId,
      update.meetingId,
      `dropped ${repeats.dropped} note${repeats.dropped === 1 ? '' : 's'} the previous tick wrote`,
    );
  }
  // A SOLO SPEAKER'S REQUEST TO THE NOTE-TAKER IS NOT A NOTE
  // (`notes-solo-asks.ts`). Counted with the repeats: both are words the
  // speech held that the doc rightly does not repeat.
  const asked = dropAskNotes(repeats.edits, update.soloAsks?.sentences ?? []);
  if (update.soloAsks?.headings.length && opts.askedHeadings) {
    opts.askedHeadings.set(meetingKey, update.soloAsks.headings);
    const oldest = opts.askedHeadings.keys().next().value;
    if (opts.askedHeadings.size > 64 && oldest !== undefined) opts.askedHeadings.delete(oldest);
  }
  if (asked.dropped > 0) {
    noteGuardKept(
      update.docId,
      update.meetingId,
      `dropped ${asked.dropped} note${asked.dropped === 1 ? '' : 's'} restating a request to the note-taker`,
    );
  }
  const boundary = { edits: asked.edits, dropped: repeats.dropped + asked.dropped };
  // THE SECOND DETERMINISTIC REFUSAL ON THIS PATH, and it runs after the
  // guard for the same reason the guard runs before the store: an edit that
  // is not going to be applied does not need its links judged.
  //
  // Absent sources mean "this caller cannot say what the tick was given", not
  // "the tick was given nothing" — the section-open write and the tests that
  // drive this function directly are both in that position, and stripping
  // every link out of a batch whose inputs are unknown would drop a citation
  // for having no evidence about it. The compose path always passes them.
  //
  // AND THE SCHEME PASS RUNS FIRST, because the two answer the same mistake
  // at different stages: a citation written as `task:<title>` is not a URL at
  // all, so the address check cannot judge it. Resolved here it becomes the
  // row's real link, which the address check then recognises as one of the
  // tick's own; unresolved it is gone before the check sees it.
  const schemed =
    update.linkSources === undefined
      ? { edits: boundary.edits, linked: [] as string[], dropped: [] as string[] }
      : resolveSchemeLinks(boundary.edits, update.linkSources.named ?? []);
  if (schemed.dropped.length > 0) noteSchemeCitations(update.docId, update.meetingId, schemed);
  const linked =
    update.linkSources === undefined
      ? { edits: schemed.edits, dropped: [] as string[] }
      : stripInventedLinks(schemed.edits, {
          urls: update.linkSources.urls,
          // THE NOTES THEMSELVES ARE A SOURCE, and leaving them out was the
          // one way this check could destroy a real citation. A regroup
          // re-emits a bullet composed ticks ago, carrying the link that
          // tick was given; the outline the compose reads carries a block's
          // WORDS and not its links, so nothing else here can see it. Judged
          // against the doc as it stands, a re-emitted citation is what it
          // always was — already in the notes, and not this tick's claim.
          text: [
            ...update.linkSources.text,
            proseNs.serializeFragmentToMarkdown(proseNs.getProseFragment(doc.ydoc)),
          ],
        });
  if (linked.dropped.length > 0) noteInventedLinks(update.docId, update.meetingId, linked.dropped);
  // A batch the guard emptied wrote nothing, and it is not a store failure
  // or a missing block: it is the composer asking for the one edit the
  // notes cannot survive. Named on its own so the log can count how often
  // the model does it, and so a retry loop does not resend it.
  // `refused` is the evidence, not the empty list: an empty batch answered
  // `null` above before the guard ever saw it.
  if (guarded.edits.length === 0 && guarded.refused.length > 0) return 'guard-refused';
  // A batch whose every note was already written wrote nothing and lost
  // nothing: the words are in the doc, so the tick is not carried. Keyed on
  // what DEDUPE left, so a batch another pass emptied still fails as before.
  if (boundary.edits.length === 0) {
    if (deduped.alreadyWritten + boundary.dropped > 0) opts.onWordsLanded?.();
    return null;
  }
  const res = applyNotesBlockEdits(docStore, update.docId, linked.edits);
  if (!res.ok) return 'store-refused';
  if (opts.recentWrites) {
    const had = new Set(full.map((e) => e.id));
    const added = readNotesOutline(docStore, update.docId)
      .filter((e) => e.kind === 'listItem' && !had.has(e.id))
      .map((e) => e.id);
    opts.recentWrites.delete(meetingKey);
    opts.recentWrites.set(meetingKey, new Set(added));
    if (opts.meetingWrites) {
      const all = opts.meetingWrites.get(meetingKey) ?? new Set<string>();
      for (const id of added) if (all.size < 4096) all.add(id);
      opts.meetingWrites.delete(meetingKey);
      opts.meetingWrites.set(meetingKey, all);
      const oldest = opts.meetingWrites.keys().next().value;
      if (opts.meetingWrites.size > 64 && oldest !== undefined) opts.meetingWrites.delete(oldest);
    }
    // One entry per live meeting; the oldest goes once there are many.
    if (opts.recentWrites.size > 64) {
      const oldest = opts.recentWrites.keys().next().value;
      if (oldest !== undefined) opts.recentWrites.delete(oldest);
    }
  }
  opts.onOutcomes?.(res.outcomes);
  const ids = { docId: update.docId, meetingId: update.meetingId };
  const after = readNotesOutline(docStore, update.docId, { headingsOnly: true });
  heading.learn(ids, before, after);
  const section = heading.headingId(ids, after);
  // WORDS THAT COMPOSED AND DID NOT LAND GET A HOME. An edit the applier
  // failed for an ADDRESS reason — the block is gone, or it is not a heading
  // — carried a note nothing else has a copy of, and dropping it is what
  // makes a repeating mistake lose a meeting (`notes-edit-address.ts` has the
  // measurement). Re-addressed to this meeting's own section, in a second
  // batch, and only ever for a batch that already failed something.
  const repair = repairNotesEditAddresses(linked.edits, res.outcomes, section);
  let recovered = 0;
  // Which of the batch's own edits ended up SOMEWHERE, so the record can tell
  // a correction that landed in the wrong place from one that landed nowhere.
  const rehomed = new Set<number>();
  if (repair.edits.length > 0) {
    const again = applyNotesBlockEdits(docStore, update.docId, repair.edits);
    recovered = again.ok ? again.applied + again.suggested : 0;
    if (again.ok) {
      for (const [j, out] of again.outcomes.entries()) {
        const source = repair.sources[j];
        if (out.status !== 'failed' && source !== undefined) rehomed.add(source);
      }
    }
    noteAddressRepair(update.docId, update.meetingId, repair.repaired, recovered);
  }
  // NOTHING THE DOC REFUSED GOES UNSAID. A batch that landed four notes and
  // dropped a fifth answers `null` below and used to say nothing at all —
  // and the fifth is nearly always the tick's correction or removal, because
  // those are the only edits that name a block. Reported to the meeting's own
  // record, and logged once for the tick (`NotesDroppedEdit`).
  reportDroppedEdits(update, linked.edits, res.outcomes, rehomed);
  // A TOPIC OPENED TWICE IS FOLDED IN THE TICK THAT OPENED IT. A tick is
  // shown a slice of the doc, so it can open a `### ` heading the section
  // already carries a little further up — which is what put `Note-taker
  // performance` in Bryan's doc twice on 2026-09-11, while the meeting was
  // still running. Dropping the repeat leaves this tick's bullets under the
  // topic they were already about, and only a repeat of the topic DIRECTLY
  // above it is touched (`notes-section-tidy.ts`).
  //
  // Blank lines are left to the cleanup pass: a person typing in the notes
  // section has an empty paragraph under their cursor for as long as it
  // takes them to type, and a live meeting is exactly when that is true.
  //
  // AN EMPTY BULLET OF THE NOTE-TAKER'S OWN IS NOT LEFT, and the reason the
  // same argument does not apply is authorship: a person's half-typed bullet
  // carries no author, so naming one here is what keeps this off their line
  // while clearing a blank the note-taker wrote. Cleared in the tick after
  // the one that wrote it rather than at the end of the meeting, because
  // what the reader sees meanwhile is a blank line wearing the fresh-note
  // tint (2026-09-11).
  if (section !== undefined) {
    const tidied = tidyNotesSection(doc.ydoc, section, () => commentedBlockIds(doc.ydoc), {
      blanks: false,
      bulletsAuthoredBy: NOTES_AUTHOR_ID,
      // A heading a solo speaker asked for stays while it waits for notes.
      ...(update.soloAsks?.headings.length ? { keepHeadings: update.soloAsks.headings } : {}),
    });
    if (tidied.merged > 0) {
      console.log(
        `[meeting-notes] ${update.docId}/${update.meetingId}: ` +
          `${tidied.merged} repeated topic heading folded into the topic above it`,
      );
    }
    if (tidied.bullets > 0) {
      console.log(
        `[meeting-notes] ${update.docId}/${update.meetingId}: ` +
          `${tidied.bullets} empty bullet removed from the section`,
      );
    }
    if (tidied.emptied > 0) {
      console.log(
        `[meeting-notes] ${update.docId}/${update.meetingId}: ` +
          `${tidied.emptied} topic heading with nothing under it removed`,
      );
    }
    // A RUN OF NOTES FROM ONE VOICE CARRIES ONE NAME, ON THE BULLET ABOVE
    // THEM. Run here rather than on the composed edits because a group is
    // built across ticks and the decision needs the whole of it
    // (`notes-group-tags.ts`). After the tidy, so a group whose last empty
    // bullet has just been removed is judged at the size it now is.
    const retagged = retagNotesGroups(doc.ydoc, section, { author: NOTES_AUTHOR_ID });
    const moved = retagged.hoisted + retagged.cleared + retagged.restored + retagged.unfolded;
    if (moved > 0) {
      console.log(
        `[meeting-notes] ${update.docId}/${update.meetingId}: ` +
          `${retagged.cleared} note tag${retagged.cleared === 1 ? '' : 's'} folded into ` +
          `${retagged.hoisted} newly tagged lead bullet${retagged.hoisted === 1 ? '' : 's'}, ` +
          `${retagged.restored} note given its own tag back, ` +
          `${retagged.unfolded} group unfolded`,
      );
    }
  }
  // A batch every one of whose edits failed wrote nothing, and saying so is
  // what reports the skip. A batch that landed some of its edits is a
  // success: the rest reported `unknown-block`, which is the ordinary answer
  // for a block a person deleted mid-compose.
  //
  // BUT ONLY WHEN SOMETHING THE BATCH CARRIED WAS WORDS. `nest_blocks` and
  // `delete_block` propose no text: a batch of nothing but those, every one
  // refused, leaves the notes exactly as they were. That is a regroup that
  // did not happen, not a note that did not arrive, and calling it a failed
  // write costs the meeting three times over — the tick's turns carry into
  // the next tick, a second compose is spent composing them again, and the
  // live surface is told the speaker's words never reached the doc. Measured
  // on an hour-long AMI meeting: two consecutive ticks came back as four
  // `nest_blocks` edits, all answered `nothing-to-nest`, and both were
  // reported as writes that failed.
  //
  // A RECOVERED NOTE COUNTS AS A WRITE, because it is one: the words are in
  // the doc. Reporting the tick as failed anyway would carry turns that are
  // already written up, and the next compose would note them a second time.
  if (
    recovered > 0 ||
    deduped.alreadyWritten + boundary.dropped > 0 ||
    res.outcomes.some((o, i) => o.status !== 'failed' && editCarriesWords(linked.edits[i]))
  ) {
    opts.onWordsLanded?.();
  }
  if (res.applied + res.suggested + recovered > 0) return null;
  return failedCarryingWords(linked.edits, res.outcomes) ? 'all-edits-failed' : null;
}

/**
 * Say what the doc would not take, to the meeting's own record and to the log.
 *
 * ONE LINE PER TICK, AND ONLY WHEN THERE IS SOMETHING TO SAY. A batch that
 * landed whole is the overwhelmingly common case and costs nothing here.
 *
 * WHY THE LOG LINE IS NOT ENOUGH ON ITS OWN, and the record is the point: the
 * skip line next door fires only when the WHOLE batch failed, so a tick that
 * wrote its bullets and dropped its correction has always read as a clean
 * tick everywhere a person or a script can look. `update.onDropped` puts the
 * verdicts on the tick's timing row, which is the file that survives the
 * meeting.
 */
function reportDroppedEdits(
  update: NotesUpdate,
  edits: readonly prose.BlockEdit[],
  outcomes: readonly prose.BlockEditOutcome[],
  rehomed: ReadonlySet<number>,
): void {
  const dropped: NotesDroppedEdit[] = [];
  for (const [i, out] of outcomes.entries()) {
    if (out.status !== 'failed') continue;
    dropped.push({
      op: out.op,
      why: out.error ?? 'unknown',
      recovered: rehomed.has(i),
      words: failedEditCarriedWords(edits, outcomes, i),
    });
  }
  if (dropped.length === 0) return;
  update.onDropped?.(dropped);
  // Split by what the edit CARRIED, because the two are different losses: a
  // note in no note, and a move or removal that did not happen. One sentence
  // for both once told the log that a lost note "carried no words".
  const lostWords = dropped.filter((d) => !d.recovered && d.words).length;
  const lostMoves = dropped.filter((d) => !d.recovered && !d.words).length;
  const label = (d: NotesDroppedEdit): string =>
    `${d.op}/${d.why}${d.recovered ? ' (re-homed)' : d.words ? ' (words lost)' : ''}`;
  console.warn(
    `[meeting-notes] ${update.docId} meeting ${update.meetingId} tick ${update.tick.tick}: ` +
      `${dropped.length} edit${dropped.length === 1 ? '' : 's'} the doc would not take where ` +
      `${dropped.length === 1 ? 'it was' : 'they were'} addressed — ` +
      `${dropped.map(label).join(', ')}` +
      (lostWords > 0 ? `; ${lostWords} carried words that reached no note` : '') +
      (lostMoves > 0
        ? `; ${lostMoves} carried no words, so ${
            lostMoves === 1 ? 'that change' : 'those changes'
          } did not happen`
        : ''),
  );
}

/** Whether any edit that failed was one that would have PUT WORDS in the doc. */
function failedCarryingWords(
  edits: readonly prose.BlockEdit[],
  outcomes: readonly prose.BlockEditOutcome[],
): boolean {
  return outcomes.some(
    (o, i) => o.status === 'failed' && failedEditCarriedWords(edits, outcomes, i),
  );
}

/**
 * Whether the failed edit at `i` carried words. Read from the edit's own
 * markdown (`editCarriesWords`). A verdict list that does not pair one-to-one
 * with the edits cannot say which edit failed, so it is read as words: a loss
 * reported that was not one costs a retry, and a loss hidden costs a note.
 */
function failedEditCarriedWords(
  edits: readonly prose.BlockEdit[],
  outcomes: readonly prose.BlockEditOutcome[],
  i: number,
): boolean {
  if (outcomes.length !== edits.length) return true;
  return editCarriesWords(edits[i]);
}

/**
 * What the log says about a skip, beyond its name — the detail whoever is
 * reading it needs next. Empty when the name is the whole answer.
 *
 * `outcomes` is the applier's per-edit verdict list, and it is what turns
 * `all-edits-failed` from a symptom into a cause. Without it the line said
 * "every edit named a block that is no longer in the doc" whatever had
 * actually happened — a guess dressed as a reading, and wrong for every
 * failure that is not `unknown-block`. Absent, the old sentence stands, which
 * is what the direct callers in the tests still get.
 */
export function notesWriteSkipDetail(
  skip: NotesWriteSkip,
  outcomes?: readonly prose.BlockEditOutcome[],
): string {
  if (skip === 'no-doc') {
    return 'the doc store had no such doc — it was deleted, or evicted while the meeting ran';
  }
  if (skip === 'not-prose') return 'the doc is not a prose doc, so it has nowhere to put notes';
  if (skip === 'store-refused') return 'the store refused the batch outright';
  if (skip === 'guard-refused') {
    return (
      'the guard let no edit through — every one touched the meeting’s own notes ' +
      'heading, or the batch’s only note was a bullet with no words in it'
    );
  }
  if (outcomes === undefined || outcomes.length === 0) {
    return 'every edit named a block that is no longer in the doc';
  }
  const why = new Map<string, number>();
  for (const o of outcomes) {
    if (o.status !== 'failed') continue;
    const key = `${o.op}/${o.error ?? 'no reason given'}`;
    why.set(key, (why.get(key) ?? 0) + 1);
  }
  if (why.size === 0) return 'the applier reported no failure, and nothing landed';
  return `nothing landed — ${[...why].map(([k, n]) => (n > 1 ? `${k} x${n}` : k)).join(', ')}`;
}

/**
 * The doc as the composer addresses it: THE WHOLE OF IT, every tick.
 *
 * It used to be capped to the last eighty body blocks, dropped forty at a
 * time. The cap was not free in either direction — the model could not revise
 * or regroup a bullet it could no longer see — and it did not buy what it
 * looked like it bought: a prompt cache is a prefix match, so a front that
 * moves at all is a front that is billed again, and a doc nothing is ever
 * dropped from has a front that never moves. The prompt is bigger and the
 * bill is smaller; `notes-prompt-build.ts`'s header has the measurement.
 */
export function readNotesOutlineForTick(
  docStore: NotesDocStore,
  docId: string,
): readonly prose.OutlineEntry[] {
  return readNotesOutline(docStore, docId);
}

/**
 * Carry a rename into the notes already written in the meeting's doc.
 * Same tolerances as `applyNotesUpdate`: a doc that has gone away or was
 * never prose is not an error, it is a meeting whose notes are elsewhere.
 * Returns how many mentions moved — zero when the voice was never written
 * about, which is ordinary.
 *
 * TWO PASSES, AND THE ORDER IS NOT ARBITRARY. The tags go first and always:
 * they name the voice by label, so they are right whatever anybody is
 * called. The plain-text sweep runs second and only when the relabel says it
 * may — it is what reaches notes composed before tags existed, and it is
 * also the pass that cannot tell two voices with one name apart. Running it
 * second means a mention that was already retagged is no longer spelled the
 * old way, so the sweep has nothing left to find there and cannot touch it
 * twice.
 */
export function applyNotesRelabel(docStore: NotesDocStore, relabel: NotesRelabel): number {
  const doc = docStore.get(relabel.docId);
  if (!doc) return 0;
  if (contentKind(doc.meta.type) !== 'prose') return 0;
  // NO RECLAIM WRAPPER ANY MORE, AND NONE IS NEEDED. The ledger recorded a
  // line's WORDING, so an in-place rewrite of those words made it stop
  // recognising its own line unless something re-recorded it. Authorship is on
  // the ELEMENT: the rename changes the text inside it and the block is still
  // the agent's afterwards, with no bookkeeping in between.
  //
  // The untagged sweep runs FIRST, and the order is load-bearing. It looks for
  // the old display name on word boundaries, and an extension rename leaves
  // that name inside the new one — retag first and the sweep finds "Devi"
  // inside the "@Devi Raman" it has just written, and makes it "@Devi Raman
  // Raman". Sweeping first, the sweep sees only the old spelling everywhere it
  // appears, and the retag that follows canonicalises every tag for this voice
  // — including any the sweep had no way to reach, and including the ones it
  // has just corrected, where it finds the right text already there and does
  // nothing.
  const swept = relabel.rewriteUntagged
    ? relabelNotesSection(doc.ydoc, relabel.from, relabel.to).replaced
    : 0;
  return swept + retagSpeakerInNotes(doc.ydoc, relabel.label, relabel.to).replaced;
}

/**
 * Carry a spoken correction into the note it fixes.
 *
 * Same tolerances as `applyNotesUpdate` and `applyNotesRelabel`: a doc that
 * has gone away or was never prose is not an error, it is a meeting whose
 * notes are somewhere this cannot reach. `'none'` covers all of those and the
 * ordinary case besides — a correction whose words are in no note.
 *
 * NO RECLAIM WRAPPER AND NO LEDGER — both are gone, and this comment used to
 * describe them. The ledger recorded a line's WORDING, so a correction that
 * rewrote those words in place made the agent stop recognising its own note
 * unless a wrapper re-recorded it. Authorship is an attribute on the ELEMENT
 * now: the correction changes the text inside a block the agent owns and the
 * block is still the agent's afterwards, with no bookkeeping in between.
 * Whose note it is stays the question that decides direct-vs-proposed, and
 * `meeting-notes-correction.ts` answers it from `cwAuthor`.
 */
export function applyNotesCorrection(
  docStore: NotesDocStore,
  correction: NotesCorrection,
): NotesCorrectionResult {
  const doc = docStore.get(correction.docId);
  if (!doc) return 'none';
  if (contentKind(doc.meta.type) !== 'prose') return 'none';
  const outcome = correctNotesSection(doc.ydoc, correction);
  if (outcome.applied === 'revised') return 'revised';
  if (outcome.applied === 'suggested') return 'suggested';
  return 'none';
}

/**
 * Carry the engine's late correction of who spoke into the meeting's doc.
 * Same tolerances as `applyNotesRelabel`, and — like it — no reclaim wrapper:
 * the pass edits text inside blocks the agent owns, and owning a block is an
 * attribute on the block rather than a record of its wording.
 */
/**
 * The one line a finished meeting leaves in the log, assembled.
 *
 * EXPORTED BECAUSE IT IS THE READING. What a meeting says about itself is
 * behaviour a test should be able to drive, and the alternative was spying
 * on `console`. The quality half arrives already built (`passLine`) and is
 * appended after a bar, so a reader who wants the notes' own numbers and a
 * reader who wants the pipeline's do not have to join two lines.
 */
export function meetingSummaryLine(
  summary: NotesMeetingSummary,
  qualityLine: string | undefined,
): string {
  const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;
  return (
    `[meeting-notes] ${summary.docId} meeting ${summary.meetingId}: ` +
    `${plural(summary.ticks, 'tick')} over ${plural(summary.turnsSettled, 'settled turn')}, ` +
    `${plural(summary.turnsLost, 'turn')} in no note, ` +
    // The number the "I said that and it is not in the notes" report is
    // about. `turnsLost` counts what the composer never SAW; this counts
    // what it saw and wrote nothing about, which is the same complaint
    // from the reader's side and the one that used to be invisible.
    `${summary.ideas.lost} of ${summary.ideas.seen} ideas in no note` +
    (summary.ideas.retried > 0 ? ` (${summary.ideas.retried} retried)` : '') +
    (summary.composeFailures > 0 ? `, ${plural(summary.composeFailures, 'failed compose')}` : '') +
    // The gate's own count, said out loud. It reads next to the quality
    // half's "N unknown speakers" on purpose: that one is phantoms the notes
    // still carry, this one is phantoms the gate caught on the way in, and a
    // reader chasing invented people needs both numbers or neither. Before
    // it was here the gate spoke only through `onError`, so a meeting whose
    // composer invented a voice on every tick reported "0 unknown speakers"
    // on the one line anybody reads.
    (summary.phantomTags > 0
      ? `, ${plural(summary.phantomTags, 'invented speaker tag')} dropped`
      : '') +
    // The number Bryan actually feels, when the meeting was measured.
    (summary.latencyMedianMs !== undefined
      ? `, settled-to-written median ${Math.round(summary.latencyMedianMs)}ms / worst ` +
        `${Math.round(summary.latencyWorstMs ?? summary.latencyMedianMs)}ms`
      : '') +
    // THE BILL, on the same line as everything else a meeting says about
    // itself. Split compose / capture because the second is the half a person
    // can switch off, and per-hour beside the total because the total alone
    // cannot be compared between a ten-minute huddle and an afternoon.
    meetingSpendPhrase(summary) +
    (qualityLine === undefined ? '' : ` | ${qualityLine}`)
  );
}

/**
 * What the meeting cost, as the summary line says it: `, $1.83 (compose
 * $1.21, capture $0.62) — $2.44/hr`.
 *
 * EMPTY WHEN THERE IS NOTHING MEASURED, rather than `$0.00`: a meeting whose
 * composer never reached a model did not cost nothing, it reported nothing,
 * and the two must not read the same. The per-hour half drops out on its own
 * when the meeting has no measurable length, for the same reason.
 *
 * An unpriced model is said out loud. Its tokens are real and its dollars are
 * in no total, so a line that swallowed it would print a figure that is short
 * by an unknown amount and look exactly like a complete one.
 */
export function meetingSpendPhrase(summary: NotesMeetingSummary): string {
  const spend = summary.spend;
  if (!spend || spend.calls === 0) return '';
  const rate = perHour(spend.totalUsd, summary.elapsedMs);
  return (
    `, ${formatDollars(spend.totalUsd)} (compose ${formatDollars(spend.byCall.compose)}, ` +
    `capture ${formatDollars(spend.byCall.capture)})` +
    (rate === null ? '' : ` — ${formatPerHour(rate)}`) +
    (spend.unpricedModels.length > 0 ? `, plus unpriced ${spend.unpricedModels.join(', ')}` : '')
  );
}

export function applyNotesReattribution(
  docStore: NotesDocStore,
  reattribution: NotesReattribution,
): number {
  const doc = docStore.get(reattribution.docId);
  if (!doc) return 0;
  if (contentKind(doc.meta.type) !== 'prose') return 0;
  return reattributeNotesSection(doc.ydoc, reattribution).replaced;
}

/**
 * Wire caller options into the deps a meeting session runs on: the doc write
 * becomes the sink (a caller `onNotes` observes after it), and the context
 * resolver reads the doc's title and its board's open task titles at meeting
 * start — the "informed, not generic" half of the notes agent.
 *
 * `docStore` / `tasks` are thunks because `createServer` builds the relay before
 * either exists; a meeting can only start once both do.
 */
export function withServerNotesSinks(
  options: MeetingNotesOptions,
  deps: {
    docStore: () => NotesDocStore;
    tasks: () => NotesContextTasks;
    /** The store the capture pipeline writes through. A thunk like `tasks`,
     *  and only read when `taskExtractor` is present. */
    captureBoard?: () => TaskCaptureBoard;
    /** Where a "pull that in" ask looks: the board's docs and their past
     *  meetings. Absent, lookups resolve to nothing and the notes are as
     *  they were. */
    lookup?: TaskCaptureLookup;
    /** The lead wake for a captured task judged clear enough to start —
     *  wired to the ready-nudge channel by the server. */
    onTaskReady?: (wake: { workspaceId: string; taskId: string; title: string }) => void;
    /**
     * The board a doc's meeting files onto. A huddle doc has no `setId` —
     * it is HELD by a board workspace, not owned by one — so scoping capture
     * on `meta.setId` alone silently returned nothing for exactly the docs
     * meetings run on. Absent, `meta.setId` is the whole answer.
     */
    boardOf?: (docId: string) => string | undefined;
    /** Observes a research row after the doc's placeholder is written. */
    onResearchFiled?: (filed: ResearchFiled) => void;
    /** Files a spoken review ask the way the Review float's press is filed —
     *  only `createServer` holds the comment + stamp path. Deduped here per
     *  meeting so a question repeated across ticks opens one thread. */
    onReviewAsk?: (ask: ReviewAsk) => void | Promise<void>;
    /** The server's data dir. Read only by the legacy-transcript removal, to
     *  tell a huddle doc from a doc bound into somebody's working tree.
     *  Absent, every BOUND doc is treated as outside it and keeps whatever
     *  `Raw transcript` section it has. */
    dataDir?: string;
    /**
     * Writes the doc ref onto a row somebody asked, out loud, to link — the
     * store half of `onTaskLinked`, which is `TaskStore.linkRef` in the
     * server and a recorder in the tests. Absent, a spoken link still writes
     * its citation into the notes and the row simply gains no backlink.
     */
    linkTaskToDoc?: (taskId: string, docId: string) => void;
    /** What the meeting namer reads and writes the title through — the doc
     *  store in the server. Only read when `titleNamer` is present. */
    titleStore?: () => MeetingTitleStore;
    /** Tests: a heading memory they can share across two harnesses to model a
     *  second meeting on one doc. */
    heading?: NotesHeadingMemory;
    /** Makes the notes doc a meeting on a person's own doc writes into
     *  (`meeting-notes-target.ts`). Absent, every meeting writes in place. */
    mintNotesDoc?: NotesDocMint;
    /**
     * The board a bad meeting's review item is filed on — `TaskStore` in the
     * server. A thunk like `tasks`, for the same reason.
     *
     * Absent, a meeting whose notes came out badly still says so in the
     * end-of-meeting line and still leaves a record for the daily rollup; what
     * it cannot do is put the finding in front of a person. That is the right
     * degradation rather than a reason to refuse: an embedded server with no
     * board is a legitimate way to run this.
     */
    qualityBoard?: () => NotesQualityBoard;
    /** Who a filed quality item is attributed to. Defaults to the note-taker
     *  itself, which is the hand that wrote the notes being reported on. */
    qualityActor?: { id: string; name: string; kind?: string };
    /**
     * The resume grace the quality filer holds a dropped leg's reading for,
     * and the clock it runs on. Tests fire the clock by hand; the server
     * takes the defaults.
     */
    qualityGraceMs?: number;
    qualityGraceSchedule?: TickScheduler;
    /** Tests: a filer they can share across two harnesses to model the two
     *  recording legs of one meeting. */
    qualityFiler?: NotesQualityFiler;
  },
): MeetingNotesDeps {
  const extractor = options.taskExtractor;
  const captureBoard = deps.captureBoard;
  // Every block each meeting wrote, across its legs: the notes check reads
  // it because every leg releases the authorship marks when it starts.
  const written = createNotesWrittenBlocks(deps.dataDir);
  // The notes each meeting's last write added (`notes-boundary-repeat.ts`).
  const recentWrites = new Map<string, ReadonlySet<string>>();
  const askedHeadings = new Map<string, readonly string[]>();
  const meetingWrites = new Map<string, Set<string>>();
  // Where each meeting's notes go: the doc it started on, or a notes doc of
  // its own when that doc holds a person's writing. Every doc read and write
  // below goes through `docStore()`, which maps the one onto the other.
  const targets = createNotesTargets({
    docStore: deps.docStore,
    written,
    ...(deps.mintNotesDoc ? { mint: deps.mintNotesDoc } : {}),
    ...(deps.dataDir !== undefined ? { dataDir: deps.dataDir } : {}),
  });
  const docStore = (): NotesDocStore => targets.store(deps.docStore());
  // The meeting's title, from its notes: early at about three bullets and
  // again at the stop, only while nobody has named the doc.
  const titleStore = deps.titleStore;
  const titler =
    options.titleNamer && titleStore
      ? createMeetingTitler({
          namer: options.titleNamer,
          store: () => targets.titles(titleStore()),
          onError: (message) => console.error(message),
        })
      : null;
  // One heading memory per wiring, i.e. per server: it is keyed by doc and
  // meeting, and a meeting is the life of one notes section. Backed by the
  // data dir when there is one, so the section survives a restart mid-meeting
  // — a deploy at lunchtime used to leave one conversation under two
  // headings.
  const heading =
    deps.heading ??
    createNotesHeadingMemory(
      deps.dataDir !== undefined ? createNotesHeadingFileStore(deps.dataDir) : undefined,
    );
  // ONE FILER PER WIRING, i.e. per server, for the reason the heading memory
  // above is: it is keyed by doc and meeting and it has to outlive a socket,
  // because the leg that drops and the leg that ends the meeting are two
  // sessions of one recording. Backed by the data dir when there is one, so
  // where the item WENT outlives the process too — a restart mid-meeting used
  // to leave the item it filed standing after the meeting read clean.
  // What the quality pass and the filer's `amend` read the notes through.
  const qualityReads = {
    docStore,
    ...(deps.dataDir !== undefined ? { dataDir: deps.dataDir } : {}),
    headingIdOf: (docId: string, meetingId: string) =>
      heading.headingId({ docId, meetingId }, readNotesOutline(docStore(), docId)),
    priorBlocks: (docId: string, meetingId: string) => heading.priorIn({ docId, meetingId }),
    writtenBlocks: (docId: string, meetingId: string) => written.read({ docId, meetingId }),
  };
  const coverageJudge = options.coverageJudge;
  const qualityFiler =
    deps.qualityFiler ??
    createNotesQualityFiler({
      ...(coverageJudge
        ? {
            amend: (ids, input) => amendWithJudgedCoverage(qualityReads, coverageJudge, ids, input),
          }
        : {}),
      ...(deps.qualityBoard ? { board: deps.qualityBoard } : {}),
      ...(deps.dataDir !== undefined
        ? { filedStore: createNotesQualityFiledFileStore(deps.dataDir) }
        : {}),
      actor: deps.qualityActor ?? { id: NOTES_AUTHOR_ID, name: 'Meeting Assistant' },
      ...(deps.qualityGraceMs !== undefined ? { graceMs: deps.qualityGraceMs } : {}),
      ...(deps.qualityGraceSchedule ? { schedule: deps.qualityGraceSchedule } : {}),
    });
  // The board is the one the meeting was STARTED on, so this reads the
  // original doc, never the notes doc it may be writing into.
  const boardOf = (docId: string): string | undefined => {
    const doc = deps.docStore().get(docId);
    return doc?.meta.setId ?? deps.boardOf?.(docId);
  };
  // Review asks already filed this meeting, by normalized question. The
  // capture's own dedupe covers a request seen twice in one tick's window;
  // this covers "ask the team whether X" said again ten minutes later.
  const reviewAsked = new Map<string, Set<string>>();
  // The cue lines each meeting has already spent, by turn number. One cue is
  // one ask: without this the marked overlap would show the previous tick's
  // "Claude, can you …" again and let it license whatever the doc happened
  // to be talking about next. Cleared with the rest of the per-meeting state
  // in onSessionStart, because turn numbering restarts with the recording.
  const spentCues = new Map<string, Set<number>>();
  const spentCuesFor = (docId: string): Set<number> => {
    let set = spentCues.get(docId);
    if (!set) {
      set = new Set<number>();
      spentCues.set(docId, set);
    }
    return set;
  };
  /**
   * Read the notes this meeting produced and act on what they say — never
   * throwing, because this runs inside the stop and a quality report is worth
   * strictly less than the flush it would take down with it.
   *
   * `null` when the pass itself failed, which the line then simply omits.
   */
  const qualityPass = (summary: {
    docId: string;
    meetingId: string;
  }): NotesQualityPassResult | null => {
    try {
      const doc = docStore().get(summary.docId);
      recordMarkedBlocks(written, docStore(), summary);
      return runNotesQualityPass(
        {
          ...qualityReads,
          file: (input) =>
            qualityFiler.file({ docId: summary.docId, meetingId: summary.meetingId }, input),
          boardOf,
          actor: deps.qualityActor ?? { id: NOTES_AUTHOR_ID, name: 'Meeting Assistant' },
        },
        {
          docId: summary.docId,
          meetingId: summary.meetingId,
          ...(doc?.meta.title !== undefined ? { docTitle: doc.meta.title } : {}),
        },
      );
    } catch (err) {
      console.error('[meeting-notes] quality report failed:', err);
      return null;
    }
  };
  const tidyLastTopic = (summary: { docId: string; meetingId: string }): void => {
    try {
      const doc = docStore().get(summary.docId);
      const ids = { docId: summary.docId, meetingId: summary.meetingId };
      const section = heading.headingId(ids, readNotesOutline(docStore(), summary.docId));
      if (!doc || section === undefined) return;
      const key = `${summary.docId}|${summary.meetingId}`;
      const keepHeadings = askedHeadings.get(key);
      tidyNotesSection(doc.ydoc, section, () => commentedBlockIds(doc.ydoc), {
        blanks: false,
        bulletsAuthoredBy: NOTES_AUTHOR_ID,
        lastTopic: true,
        ...(keepHeadings ? { keepHeadings } : {}),
      });
    } catch (err) {
      console.error('[meeting-notes] last-topic tidy failed:', err);
    }
  };
  const shapeRecapAtStop = (summary: { docId: string; meetingId: string }): void => {
    try {
      const doc = docStore().get(summary.docId);
      const ids = { docId: summary.docId, meetingId: summary.meetingId };
      const section = heading.headingId(ids, readNotesOutline(docStore(), summary.docId));
      if (!doc || section === undefined) return;
      const spoken =
        deps.dataDir !== undefined
          ? readTranscript(deps.dataDir, summary.docId, summary.meetingId).map((t) => t.text)
          : [];
      // A heading a solo speaker asked for and the recap had no point to put
      // under goes back at the end: the speaker asked for it by name.
      const key = `${summary.docId}|${summary.meetingId}`;
      const asked = askedHeadings.get(key) ?? [];
      askedHeadings.delete(key);
      // The meeting is over: nothing compares against its writes again.
      recentWrites.delete(key);
      meetingWrites.delete(key);
      const headingsNow = () =>
        readNotesOutline(docStore(), summary.docId, { headingsOnly: true }).filter(
          (e) => e.kind === 'heading',
        );
      const before = headingsNow().filter((e) => asked.some((h) => sameHeading(h, e.text)));
      const shaped = applyRecapShape(doc.ydoc, section, spoken, {
        author: NOTES_AUTHOR_ID,
        commented: () => commentedBlockIds(doc.ydoc),
      });
      const after = headingsNow();
      const lost = before.filter((b) => !after.some((e) => sameHeading(b.text, e.text)));
      if (lost.length > 0) {
        applyNotesBlockEdits(
          docStore(),
          summary.docId,
          // Under the meeting's own heading, so it lands at the end of these
          // notes and never after a transcript at the bottom of the doc.
          lost.map((e) => ({
            op: 'insert_under_heading',
            headingId: section,
            markdown: `${'#'.repeat(e.level ?? 2)} ${e.text}`,
          })),
        );
      }
      console.log(
        `[meeting-notes] ${summary.docId} meeting ${summary.meetingId} recap ` +
          (shaped.applied ? `shaped ${JSON.stringify(shaped.counts)}` : `left: ${shaped.reason}`),
      );
    } catch (err) {
      console.error('[meeting-notes] recap shape failed:', err);
    }
  };
  const captureIntents: MeetingNotesDeps['captureIntents'] =
    options.captureIntents ??
    (extractor && captureBoard
      ? async ({ docId, turns, priorTurns, measure }) => {
          // The doc's board is the capture's scope: a meeting on a doc no
          // workspace owns or holds has no board to find or create on.
          const doc = docStore().get(docId);
          const workspaceId = boardOf(docId);
          if (!doc || !workspaceId) return { tasks: [], docs: [] };
          return runTaskCapture(
            {
              board: captureBoard(),
              extractor,
              ...(deps.lookup ? { lookup: deps.lookup } : {}),
              ...(deps.onTaskReady ? { onTaskReady: deps.onTaskReady } : {}),
              onResearchFiled: (filed) => {
                const wrote = appendResearchPlaceholder(
                  docStore(),
                  filed.docId,
                  filed.title,
                  filed.url,
                );
                if (!wrote.ok && wrote.error !== 'not-found') {
                  console.error(`[meeting-tasks] research placeholder failed: ${wrote.error}`);
                }
                deps.onResearchFiled?.(filed);
              },
              ...(deps.onReviewAsk
                ? {
                    onReviewAsk: async (ask: ReviewAsk) => {
                      const key = normalizedTitle(ask.question);
                      let seen = reviewAsked.get(ask.docId);
                      if (!seen) {
                        seen = new Set();
                        reviewAsked.set(ask.docId, seen);
                      }
                      if (seen.has(key)) return;
                      seen.add(key);
                      await deps.onReviewAsk?.(ask);
                    },
                  }
                : {}),
              onError: (message) => console.error(`[meeting-tasks] ${message}`),
            },
            {
              workspaceId,
              docId,
              ...(doc.meta.title !== undefined ? { docTitle: doc.meta.title } : {}),
              turns,
              priorTurns,
              spentCues: spentCuesFor(docId),
              // WHAT THE CAPTURE CALL COST. It has to be carried all the way
              // down to the extractor: this assembly is the only thing
              // standing between the session's ledger and the one place that
              // sees the API's `usage` block, and while it dropped the sink
              // every tick's capture was billed and recorded nowhere.
              measure,
            },
          );
        }
      : undefined);
  return {
    ...options,
    ...(captureIntents ? { captureIntents } : {}),
    handOffNotesDoc: (docId, recording) => targets.handOff(docId, recording),
    // NOTHING SUPPLIED THIS BEFORE, so every compose failure the pipeline
    // reported went nowhere — including the one that matters most, a reply
    // refused for running past the composer's output ceiling. Those ticks are
    // the notes falling behind a long meeting, and they were invisible in
    // production while the eval was measuring them at about a tenth of ticks.
    // A caller that wants its own handling still gets it: theirs runs too.
    onError: (message): void => {
      console.error(`[meeting-notes] ${message}`);
      options.onError?.(message);
    },
    // How long the room waited for its first note. Ids and a duration only.
    onFirstNote: (first): void => {
      console.log(
        // No colon after the meeting id: the summary line is found by
        // `meeting <id>:`, and this line is not that one.
        `[meeting-notes] ${first.docId} meeting ${first.meetingId} wrote its first note ` +
          `${first.afterMs}ms after the meeting started`,
      );
      options.onFirstNote?.(first);
    },
    // ONE LINE PER MEETING, and the reason it exists is that there were
    // none. A meeting reported as "skipping chunks" left nothing in the log
    // to check the claim against: the pipeline spoke only when a stage threw,
    // so a meeting whose notes quietly covered half of what was said read
    // exactly like a healthy one. This is the coverage, stated at the stop.
    onMeetingSummary: (summary): void => {
      // THE STOP IS RECORDED FIRST, before anything below can throw. It is
      // what the NEXT recording on this doc reads to decide whether to carry
      // on under this section or open its own (`notesSectionFits`), so a
      // quality pass that fails must not cost the doc a second heading.
      heading.endMeeting({ docId: summary.docId, meetingId: summary.meetingId });
      // Named from the whole meeting, in the background: the stop does not
      // wait on a model call, and the title lands when it lands.
      if (titler) void titler.onMeetingEnd(summary.docId);
      // THE LAST TOPIC IS JUDGED NOW. Each tick leaves an empty heading at the
      // section's end standing, in case the next tick fills it; at the stop
      // there is no next tick. Before the quality pass, so it reads the notes
      // the reader will.
      tidyLastTopic(summary);
      // AND WHAT THE NOTES THEMSELVES CAME OUT LIKE. The line above says how
      // much of the meeting reached a compose, and a meeting once reported
      // every turn handled while its doc carried dozens of repeated lines,
      // a subject nobody wrote down and names for voices the room never had.
      // Turns reaching a compose is a fact about the pipeline; this is the
      // fact about the notes, and it rides the SAME line so that nobody has
      // to join two of them to ask the one question.
      const quality = qualityPass(summary);
      // THEN THE RECAP IS SHAPED (`notes-recap-apply.ts`): decisions and
      // follow-ups first, each point once and under its subject, two levels
      // at most. After the quality pass, so that record judges what the
      // note-taker wrote rather than what this pass made of it.
      shapeRecapAtStop(summary);
      // WHAT IT COST, INTO THE ROLLING FIGURE, before the line is built — the
      // chooser's number is an average over finished meetings and this
      // meeting has just finished. Booked against the method the DOC holds at
      // the stop: a switch mid-meeting composes the rest of the meeting on
      // the new method and writes its own trace line, so the method it ended
      // on is the one whose cost this meeting is mostly evidence about.
      //
      // A MEETING THAT CALLED A MODEL THE TABLE CANNOT PRICE IS NOT RECORDED.
      // Its unpriced calls contribute no dollars while its full length still
      // counts in the denominator, so filing it would drag every later figure
      // down by an amount nothing names — the same silent understatement this
      // whole change exists to end. A model rollout therefore freezes the
      // figure at its last honest value until the table learns the new price,
      // which is a stale number a person can reason about rather than a
      // confident wrong one.
      if (
        deps.dataDir !== undefined &&
        summary.spend &&
        summary.spend.calls > 0 &&
        summary.spend.unpricedModels.length === 0
      ) {
        recordMeetingCost(
          deps.dataDir,
          readNotesMethod(deps.dataDir, summary.docId),
          {
            at: Date.now(),
            ms: summary.elapsedMs,
            usd: summary.spend.totalUsd,
            calls: summary.spend.calls,
          },
          (message) => console.error(message),
        );
      }
      const line = meetingSummaryLine(summary, quality?.line);
      // Only a meeting that actually lost words — or whose notes went past a
      // quality bar — is an error. A clean one is still logged, because the
      // absence of a line is not evidence that a meeting went well; it is
      // evidence that nothing was written down.
      if (
        summary.turnsLost > 0 ||
        summary.ideas.lost > 0 ||
        (quality?.report.flags.length ?? 0) > 0
      )
        console.error(line);
      else console.log(line);
      options.onMeetingSummary?.(summary);
    },
    // TIMING IS ON WHENEVER THERE IS A DATA DIR TO WRITE IT IN. It was
    // opt-in, on the reasoning that a measurement nobody asked for is still a
    // file in Bryan's data dir — but the file has a reader now (the at-stop
    // quality report scores how late the notes landed from it), and a
    // measurement that is only there when somebody remembered to ask for it
    // cannot be read by anything. It holds counts and durations and no words,
    // so it is as private as the empty directory it sits in.
    // `CW_NOTES_TIMING=0` turns it off; the replay harness and the tick
    // harness pass their own log instead.
    ...(readRenamedEnv(process.env, 'CW_NOTES_TIMING') !== '0' && deps.dataDir !== undefined
      ? {
          openTiming: (ids: { docId: string; meetingId: string }) =>
            createNotesTimingLog({
              path: meetingTimingPath(deps.dataDir ?? '', ids.docId, ids.meetingId),
            }),
        }
      : {}),
    onSessionStart: (ids): void => {
      // A new recording on this doc: whatever the previous one wrote is
      // FINISHED, and this recording may not rewrite it.
      //
      // Two things make that true, and forgetting the heading id was only the
      // first. `NOTES_AUTHOR_ID` is one constant for every meeting, so without
      // the release meeting two reads meeting one's bullets as its own — the
      // note-taking prompt explicitly invites deleting your own bullets when
      // regrouping a topic, and `applyBlockEdits` applies that directly. That
      // is a hard delete of notes a person has already read, against the
      // project-wide never-hard-delete rule. Releasing the claim leaves the
      // blocks exactly where they are and turns any edit naming one into a
      // SUGGESTION, which is the reviewable form.
      //
      // Per DOC, deliberately: the claim is per author and the author id is
      // shared, so there is nothing meeting-shaped to release. The heading
      // memory below is per meeting because a section IS meeting-shaped. Two
      // concurrent recordings on one doc therefore keep separate sections
      // while each loses direct-edit rights on its own bullets when the other
      // starts — the safe direction, and the same one a restarted server
      // lands in.
      // Where this meeting writes is decided before the release, so the last
      // meeting's still-marked notes read as minutes rather than as the
      // person's own writing.
      targets.begin(ids);
      // EXCEPT WHAT THIS SAME MEETING WROTE on an earlier leg: a reconnect
      // resumes the recording rather than starting one (`releaseNotesAuthorship`).
      const own = written.read(ids);
      releaseNotesAuthorship(deps.docStore(), ids.docId, own);
      if (targets.targetOf(ids.docId) !== ids.docId) {
        releaseNotesAuthorship(docStore(), ids.docId, own);
      }
      heading.beginMeeting(ids);
      // A leg of this meeting is running again. Whatever reading the drop
      // left is about half a meeting, and the grace that would have filed it
      // is cancelled — the next stop reads the whole of it.
      qualityFiler.legBegan(ids);
      titler?.onSessionStart(ids.docId);
      reviewAsked.delete(ids.docId);
      spentCues.delete(ids.docId);
      options.onSessionStart?.(ids);
    },
    // The socket owner, once it knows how the leg ended. This is where a
    // quality item becomes a thing a person can see: never inside `end()`,
    // which runs while the meeting may still be picked back up.
    onLegEnded: (ids, opts): void => {
      qualityFiler.legEnded(ids, opts);
      options.onLegEnded?.(ids, opts);
    },
    resolveContext: (docId: string): NotesProjectContext | undefined => {
      const gathered: NotesProjectContext = {};
      try {
        const doc = docStore().get(docId);
        if (doc?.meta.title) gathered.docTitle = doc.meta.title;
        const workspaceId = boardOf(docId);
        if (workspaceId) {
          gathered.workspaceId = workspaceId;
          const titles = deps
            .tasks()
            .listTasks(workspaceId)
            .filter((t) => t.kind !== 'goal' && t.status !== 'done')
            .slice(0, MAX_CONTEXT_TASKS)
            .map((t) => t.title);
          if (titles.length > 0) gathered.taskTitles = titles;
        }
      } catch (err) {
        // Context is an enhancement to the notes, never a dependency: a
        // store that cannot answer must not cost the meeting its notes.
        console.error('[meeting-notes] context gather failed:', err);
      }
      // Caller-supplied context wins field-by-field: whoever wired the
      // server said something more specific than what we can gather.
      const supplied = options.resolveContext?.(docId) ?? options.context;
      const merged = { ...gathered, ...supplied };
      return Object.keys(merged).length > 0 ? merged : undefined;
    },
    /**
     * The board this meeting could cite: every open row and every doc the
     * board holds, each with the URL a note would link.
     *
     * Rows the board has already finished are IN — "we shipped the balloons
     * ticket last week" is exactly the sentence whose link a reader wants,
     * and a done row is still the thing that was named. Goals are out: a goal
     * is a heading over the work rather than a thing a note is about, and its
     * words ("live meeting notes") are the words half the meeting uses.
     *
     * Never throws. A store that cannot answer costs the notes their links,
     * the same way a store that cannot answer costs them their context.
     */
    resolveReferences: (docId: string): readonly NoteReference[] => {
      const out: NoteReference[] = [];
      try {
        const workspaceId = boardOf(docId);
        if (!workspaceId) return out;
        for (const task of deps.tasks().listTasks(workspaceId)) {
          if (out.length >= MAX_REFERENCE_ROWS) break;
          if (task.kind === 'goal' || !task.id || !task.title) continue;
          out.push({
            kind: 'task',
            id: task.id,
            title: task.title,
            url: taskCaptureUrl(workspaceId, task.id),
            // Clipped: a catalogue of five hundred whole ticket bodies is the
            // one way this per-session read could grow with the board rather
            // than with the meeting, and the scorer saturates long before a
            // body runs out of words.
            ...(task.body ? { body: task.body.slice(0, MAX_REFERENCE_BODY_CHARS) } : {}),
          });
        }
        // The meeting's own doc is excluded for the reason the lookup
        // excludes it: a note citing the page it is written on is a link to
        // itself, and the reader is already there.
        for (const doc of deps.lookup?.docs(workspaceId, docId) ?? []) {
          if (out.length >= MAX_REFERENCE_ROWS) break;
          out.push({
            kind: 'doc',
            id: doc.docId,
            title: doc.title,
            url: docLookupUrl(workspaceId, doc.docId),
            ...(doc.meetingAt !== undefined ? { when: referenceDate(doc.meetingAt) } : {}),
          });
        }
      } catch (err) {
        console.error('[meeting-notes] reference catalogue failed:', err);
      }
      return out;
    },
    readOutline: (ids: { docId: string; meetingId: string }): readonly prose.OutlineEntry[] => {
      try {
        return readNotesOutlineForTick(docStore(), ids.docId);
      } catch (err) {
        // An outline we cannot read costs the compose its awareness of the
        // doc, never its notes: it opens a section and appends.
        console.error('[meeting-notes] outline read failed:', err);
        return [];
      }
    },
    notesHeadingId: ({ docId, meetingId, outline }): string | undefined =>
      notesSectionForMeeting(heading, { docId, meetingId }, outline, docStore()),
    onNotes: (update: NotesUpdate): boolean | NotesWriteRefusal | NotesWriteNoWords => {
      let landed: boolean | NotesWriteRefusal | NotesWriteNoWords = true;
      let outcomes: readonly prose.BlockEditOutcome[] | undefined;
      let words = false;
      try {
        const skip = applyNotesUpdate(docStore(), update, heading, {
          ...(deps.dataDir ? { dataDir: deps.dataDir } : {}),
          recentWrites,
          askedHeadings,
          meetingWrites,
          onOutcomes: (o) => {
            outcomes = o;
          },
          onWordsLanded: () => {
            words = true;
          },
        });
        if (skip === null) recordMarkedBlocks(written, docStore(), update);
        // Landed, and none of it was words: see {@link NotesWriteNoWords}.
        if (skip === null && !words) landed = 'no-words';
        if (skip !== null) {
          // A GUARD REFUSAL REACHES THE SESSION AS A REFUSAL, not as a failed
          // write. `guard-refused` already says the batch was declined on
          // policy; this is what stops the session composing the same tick
          // again to be declined again.
          landed = skip === 'guard-refused' ? 'refused' : false;
          // The reason, the doc, the meeting and the tick. The line this
          // replaces named only the doc, so a meeting whose notes stopped
          // could not be told from a doc that had been deleted.
          console.error(
            `[meeting-notes] doc write skipped for ${update.docId} meeting ` +
              `${update.meetingId} tick ${update.tick.tick} (${update.edits.length} ` +
              `edit${update.edits.length === 1 ? '' : 's'}): ${skip} — ` +
              `${notesWriteSkipDetail(skip, outcomes)}`,
          );
        }
      } catch (err) {
        // A throw is a broken sink rather than a refused write, and the words
        // DID compose. Contained, and reported as a skip so the tick's words
        // are carried instead of vanishing.
        landed = false;
        console.error('[meeting-notes] doc write failed:', err);
      }
      if (landed === true && titler) {
        try {
          titler.onNotesLanded(update.docId);
        } catch (err) {
          // A title is decoration on the notes; it must never cost a tick.
          console.error('[meeting-notes] title check failed:', err);
        }
      }
      options.onNotes?.(update);
      return landed;
    },
    onRelabel: (relabel: NotesRelabel): void => {
      try {
        applyNotesRelabel(docStore(), relabel);
      } catch (err) {
        // A rename that cannot reach the doc leaves a stale label, which is
        // a blemish; letting it reach the compose chain as a rejection would
        // cost the meeting its next notes, which is not.
        console.error('[meeting-notes] relabel failed:', err);
      }
      options.onRelabel?.(relabel);
    },
    onCorrection: (correction: NotesCorrection): NotesCorrectionResult => {
      try {
        const result = applyNotesCorrection(docStore(), correction);
        options.onCorrection?.(correction);
        return result;
      } catch (err) {
        // A correction that cannot reach the doc leaves a note reading the
        // way the doc already said it does not; letting the throw reach the
        // compose chain would cost the meeting its next notes, which is
        // worse. Same containment as the relabel above.
        console.error('[meeting-notes] correction failed:', err);
        return 'none';
      }
    },
    onTaskLinked: (link): void => {
      try {
        deps.linkTaskToDoc?.(link.taskId, link.docId);
      } catch (err) {
        // The note already carries the link; what fails here is the row's
        // backlink. Contained on the same terms as every other sink — a
        // throw reaching the compose chain would cost the meeting its notes.
        console.error('[meeting-notes] task link failed:', err);
      }
      options.onTaskLinked?.(link);
    },
    onReattribute: (reattribution: NotesReattribution): void => {
      try {
        applyNotesReattribution(docStore(), reattribution);
      } catch (err) {
        // Same containment as the relabel above: an attribution left stale
        // is a blemish, and a rejection reaching the compose chain would
        // cost the meeting its next notes.
        console.error('[meeting-notes] reattribution failed:', err);
      }
      options.onReattribute?.(reattribution);
    },
  };
}
