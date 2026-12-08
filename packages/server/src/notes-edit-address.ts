/**
 * Words that composed and did not land get a home, instead of being dropped.
 *
 * WHAT THIS ANSWERS. A tick's edits are addressed by the MODEL: it reads the
 * outline and names the block its note belongs under. When that address is
 * one the doc cannot honour, `applyBlockEdits` fails the edit and the note it
 * carried is gone — and nothing downstream can put it back, because the only
 * copy of those words was in the batch.
 *
 * The pipeline does have a recovery, and it is not enough. A failed write
 * carries its turns into the next tick and spends a second compose on them
 * (`meeting-notes.ts`, `retryAfterFailure`), which is why ONE bad address
 * costs a compose rather than a note. But `retriedFailure` is cleared only by
 * a SUCCESS, so a mistake that REPEATS — the same prompt, the same doc shape,
 * the same wrong id, tick after tick — loses everything after the first
 * failure, the final pass at `end()` included. Measured on a scripted meeting
 * through the real write path: ticks 2-4 mis-addressed, and the doc ends
 * holding the tick-1 note and nothing else, with three turns of speech gone
 * and a `console.error` line the only trace.
 *
 * WHY IT RUNS ON OUTCOMES RATHER THAN BEFORE THE WRITE. The alternative is to
 * judge each address against the outline first and rewrite the doubtful ones.
 * That has to PREDICT what the applier will do, and it is wrong at the edges —
 * the outline omits list containers, so a block that is really there reads as
 * missing and a correct edit would be turned into a duplicate note. Reading
 * the applier's own verdicts needs no prediction: an edit that failed is one
 * that did nothing, so the words it carried are not in the doc under that
 * edit. It also costs nothing on the overwhelmingly common path, because a
 * batch with no failures produces no repair.
 *
 * The one place that is not the whole story is a `replace_block` whose block
 * is gone because a reparse RE-KEYED it: the old wording is still in the doc
 * under a new id, so recovering the rewrite puts the revised bullet beside
 * the stale one instead of over it. A visible duplicate the cleanup pass can
 * fold, against a correction the meeting never sees — the same trade RULE 2
 * of `notes-edit-guard.ts` already makes, and the reason this is worth
 * saying out loud rather than filing as an edge case.
 *
 * WHICH FAILURES ARE THIS MODULE'S. Only the ones that are about the ADDRESS:
 *
 * - `unknown-block` — the block is not in the doc. A person deleted it, or a
 *   reparse from disk replaced it (`applyMarkdownToFragment` keys blocks by
 *   their serialized markdown, so a block whose text changed comes back as a
 *   new element with a new id).
 * - `not-a-heading` — the block IS in the doc and is not a heading. The
 *   prompt lists bullets and headings side by side with their ids and asks
 *   for a note "under the heading of its topic", so a model that takes the
 *   bullet's id has named a real block for a slot that wants a heading. This
 *   is the failure the log's fallback sentence — "every edit named a block
 *   that is no longer in the doc" — describes wrongly.
 *
 * `empty` and `parse-failed` are NOT address failures: the markdown itself
 * carried nothing, and re-addressing it would write a blank note. A batch
 * that failed for those reasons is left exactly as it was.
 *
 * A PLACEMENT THE DOC REFUSED STILL OWES ITS NOTES. `insert_before_block`
 * opens a subheading in front of a bullet, and a model that writes the new
 * note under that subheading in the same markdown has put the note in the
 * placement. When the doc refuses the placement itself (`nested-item`,
 * `not-yours`) the subheading is a regroup that did not happen, and it is
 * left out: at the section end it would head nothing. The notes under it are
 * words, and only they are re-homed. Measured on a prod huddle whose point
 * lost its end: six ticks refused such a placement and every one was logged
 * as carrying no words.
 *
 * AND ONLY EDITS THAT CARRY WORDS. A `delete_block` or a `nest_blocks` that
 * failed moved nothing, which is a regroup that did not happen rather than a
 * note that did not arrive — the distinction `meeting-notes-doc.ts` already
 * draws, for the same reason.
 *
 * WHERE THE WORDS GO. Under this meeting's own notes section, resolved at
 * repair time rather than taken from the failed edit; with no section, at the
 * end of the doc, which is where a meeting with no section writes anyway.
 * A note landing under the section instead of under its topic heading is a
 * note in the wrong place, and a note in the wrong place is visible, is one
 * the end-of-meeting cleanup pass can move, and is worth a great deal more
 * than a note nobody has. That is the same trade `notes-edit-guard.ts` RULE 2
 * makes when it turns a destructive replace into an insert.
 *
 * Pure: it is handed edits, verdicts and a heading id, and answers with
 * edits. Nothing here reads a doc or writes one.
 */
import type { prose } from '@claude-workspaces/core';

/** The verdicts this module treats as "the address was wrong", as opposed to
 *  "the words were wrong". */
const ADDRESS_ERRORS: ReadonlySet<string> = new Set(['unknown-block', 'not-a-heading']);

/** The verdicts that refuse a placement where it stands, as opposed to a
 *  block that is gone. Only the notes the placement carried are re-homed. */
const PLACEMENT_REFUSALS: ReadonlySet<string> = new Set(['nested-item', 'not-yours']);

/**
 * Whether an edit would have PUT WORDS in the doc, read from the edit itself.
 *
 * FROM ITS SHAPE, NOT ITS OP NAME. Three checks once kept their own list of
 * word-carrying ops, and the two that left out `insert_before_block` reported
 * a refused placement as "no words" while its note went nowhere. An edit that
 * carries markdown is one that meant to write words, whatever its op is
 * called, so a new op that writes text is counted the day it exists. A move
 * or a delete has no markdown and carries none.
 *
 * Blank markdown still counts: the model meant a note and produced none, and
 * a batch of those wrote nothing it was asked to, so its turns carry to the
 * next compose (`notes-regroup-loss.test.ts`). The repair below skips blank
 * markdown on its own, because a blank note has nothing to re-home.
 */
export function editCarriesWords(edit: prose.BlockEdit | undefined): boolean {
  return edit !== undefined && 'markdown' in edit;
}

export interface NotesAddressRepair {
  /** The second batch to apply, in the order the failed edits were composed.
   *  Empty when there is nothing to recover, which is the ordinary case. */
  edits: prose.BlockEdit[];
  /** One line per recovered note, naming the op and the verdict it is
   *  recovering from — what the log says instead of nothing. */
  repaired: string[];
  /**
   * For each entry of `edits`, the index in the ORIGINAL batch of the failed
   * edit it is recovering — so a caller applying the repair can say which of
   * its notes ended up somewhere and which ended up nowhere.
   *
   * Parallel to `edits` rather than folded into it, because the repair batch
   * is handed straight to the applier and must carry nothing the applier does
   * not understand.
   */
  sources: number[];
}

/**
 * The edits that would put a failed batch's words back into the doc.
 *
 * `outcomes` is the applier's verdict list, which carries exactly one entry
 * per edit in order. A list of any other length is not something to guess
 * about: no repair is offered, because pairing a note with the wrong verdict
 * could rewrite an edit that landed.
 */
export function repairNotesEditAddresses(
  edits: readonly prose.BlockEdit[],
  outcomes: readonly prose.BlockEditOutcome[],
  notesHeadingId: string | undefined,
): NotesAddressRepair {
  const repair: NotesAddressRepair = { edits: [], repaired: [], sources: [] };
  if (outcomes.length !== edits.length) return repair;
  for (const [i, outcome] of outcomes.entries()) {
    if (outcome.status !== 'failed' || outcome.error === undefined) continue;
    const refused = outcome.op === 'insert_before_block' && PLACEMENT_REFUSALS.has(outcome.error);
    if (!refused && !ADDRESS_ERRORS.has(outcome.error)) continue;
    const edit = edits[i];
    if (edit === undefined || !editCarriesWords(edit)) continue;
    const whole = markdownOf(edit);
    const markdown = refused && whole !== undefined ? withoutHeadings(whole) : whole;
    // A refused placement that carried only its subheading has nothing left
    // to re-home once the heading is taken out.
    if (markdown === undefined || markdown.trim().length === 0) continue;
    repair.edits.push(
      notesHeadingId === undefined
        ? { op: 'insert_at_end', markdown }
        : { op: 'insert_under_heading', headingId: notesHeadingId, markdown },
    );
    repair.sources.push(i);
    repair.repaired.push(
      `${outcome.op}/${outcome.error} re-addressed to ` +
        `${notesHeadingId === undefined ? 'the end of the doc' : 'this meeting’s notes section'}`,
    );
  }
  return repair;
}

/** `markdown` with its heading lines taken out: the notes a placement carried
 *  under the subheading it was opening. Empty when it carried only headings. */
function withoutHeadings(markdown: string): string {
  return markdown
    .split('\n')
    .filter((line) => !/^#{1,6}\s/.test(line))
    .join('\n')
    .trim();
}

/** The words an edit was going to write, for the ops that write any. */
function markdownOf(edit: prose.BlockEdit): string | undefined {
  return 'markdown' in edit ? edit.markdown : undefined;
}
