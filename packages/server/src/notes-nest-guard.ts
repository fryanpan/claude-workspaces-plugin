/**
 * Which bullets a `nest_blocks` may put under which lead, decided in code.
 *
 * WHY. `nest_blocks` exists to fold the points of one topic under a lead
 * bullet (`notes-regroup-ask.ts`), and a model uses it for other things. On a
 * 4 November two-person meeting it did two of them:
 *
 * - **A reply became the parent of its question.** The answer (turn 8) was
 *   named as the lead and the question it answered (turn 7) moved under it,
 *   so the notes read the answer first. A lead stands where it is and the
 *   bullets move to sit under it, so a lead that comes AFTER a bullet in the
 *   doc puts that bullet below something said later. The regroup ask's own
 *   example takes the first bullet of a run as the lead, so the rule is the
 *   one the server already asks for: a bullet only ever moves under a lead
 *   above it.
 * - **Unrelated asks went under an ask.** "Remove the plan and review
 *   buttons" was nested under "keep the raw transcript at the bottom",
 *   because it came next. A lead that is an ASK (it opens with a verb telling
 *   somebody to do something: "Keep", "Remove", "Move") and a full point of
 *   its own (five or more content words), and a bullet sharing not one
 *   content word with it, are two asks, not an ask and its detail. A SHORT
 *   lead is a label ("Header changes") and may gather anything — that is
 *   what a group is. A lead that STATES something ("People lose the remote
 *   between the cushions") gathers its topic's points, which need share no
 *   word with it ("A locator beep would need a speaker"): the first version
 *   refused those too, and the regroup tests that build such topics failed.
 *
 * WHAT IT DOES. Takes the offending bullets out of the edit; a nest left with
 * none is dropped. Nothing is deleted or rewritten, so no words are lost: a
 * refused bullet stays where it was, at the top level.
 */

import { contentWords, type prose } from '@claude-workspaces/core';

/** Content words at which a lead stops being a label and is a point itself. */
export const NEST_LEAD_POINT_WORDS = 5;

/** A note that opens by telling somebody to do something. */
const ASK =
  /^(?:keep|remove|move|add|put|make|drop|show|hide|use|change|rename|delete|cut|send|email|call|check|fix|write|book|file|stop|start|let'?s)\b/i;

/** The words a note opens with once its tags, labels and markup are gone. */
function opening(text: string): string {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/@[\p{L}][\p{L}'’-]*:?/gu, ' ')
    .replace(/[*_`]/g, '')
    .replace(/^\s*(?:[-*+]\s+)?(?:(?:decision|question|action|next step)\s*:\s*)?/i, '')
    .trim();
}

export interface NestGuardResult {
  edits: prose.BlockEdit[];
  /** One line per bullet kept out of a nest, for the log. */
  refused: string[];
}

/** A note's content words, its speaker tags left out: two notes by one voice
 *  share that voice's name and nothing else. */
function wordsOf(text: string): string[] {
  return contentWords(
    text
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\bspeaker:[^\s)]*/g, ' ')
      .replace(/@[\p{L}][\p{L}'’-]*:?/gu, ' ')
      .replace(/\*\*(decision|question|action)\*\*:?/gi, ' '),
  );
}

/** Keep each nest to bullets below their lead and related to it. */
export function guardNestEdits(
  edits: readonly prose.BlockEdit[],
  outline: readonly prose.OutlineEntry[],
): NestGuardResult {
  const at = new Map(outline.map((e, i) => [e.id, i]));
  const text = new Map(outline.map((e) => [e.id, e.text]));
  const refused: string[] = [];
  const out: prose.BlockEdit[] = [];
  for (const edit of edits) {
    if (edit.op !== 'nest_blocks') {
      out.push(edit);
      continue;
    }
    const leadAt = at.get(edit.leadBlockId);
    // A lead the outline does not show is the applier's to refuse.
    if (leadAt === undefined) {
      out.push(edit);
      continue;
    }
    const leadWords = new Set(wordsOf(text.get(edit.leadBlockId) ?? ''));
    const leadText = text.get(edit.leadBlockId) ?? '';
    const isPoint = leadWords.size >= NEST_LEAD_POINT_WORDS && ASK.test(opening(leadText));
    const kept = edit.blockIds.filter((id) => {
      const i = at.get(id);
      if (i === undefined) return true;
      if (i < leadAt) {
        refused.push(`kept ${id} out of a nest under ${edit.leadBlockId}, which comes after it`);
        return false;
      }
      if (isPoint && !wordsOf(text.get(id) ?? '').some((w) => leadWords.has(w))) {
        refused.push(`kept ${id} out of a nest under ${edit.leadBlockId}: no word in common`);
        return false;
      }
      return true;
    });
    if (kept.length > 0) out.push({ ...edit, blockIds: kept });
  }
  return { edits: out, refused };
}
