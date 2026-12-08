/**
 * Two invented meetings, each written to carry the faults a real one showed.
 *
 * WHY INVENTED. The real records belong to another board and stay there. What
 * this measures is not a rate over natural speech (that is `notes-eval.ts`,
 * on AMI) but whether named faults come back, and that needs speech whose
 * every trap is known in advance.
 *
 * THE SOLO HUDDLE carries the six faults one solo huddle's notes needed a
 * full rewrite for, one sentence each:
 *
 * 1. A heading the speaker only ASKED FOR ("add a heading called Next steps
 *    at the end, we will fill it in as we go") — the faulty notes wrote
 *    invented points under it.
 * 2. Who does the work — the faulty notes swapped it.
 * 3. Requests to the assistant — the faulty notes recorded them as content.
 * 4. A misheard name ("Salt Marsh", "Saul Marsh") the doc title spells as
 *    one word.
 * 5. Substantive clauses after a request, or late in a long sentence, or
 *    in a tick of several sentences — dropped.
 * 6. One voice throughout — the faulty notes wrote it in the third person.
 *
 * THE PAIR carries the four faults of a two-person meeting's structure: an
 * unrelated ask nested under another ask, a reply made the parent of its
 * question, one point written twice across a tick boundary, and a first
 * bullet with no speaker link.
 *
 * Place and team names are the house fixture names. Every line is invented;
 * the repo is public.
 */

export interface HuddleTick {
  turns: Array<{ speaker: string; text: string }>;
}

const A = (text: string): { speaker: string; text: string } => ({ speaker: 'A', text });
const B = (text: string): { speaker: string; text: string } => ({ speaker: 'B', text });

/** The solo huddle's doc title — the right spelling of the misheard name. */
export const SOLO_DOC_TITLE = 'Saltmarsh permit renewal';

/** The misheard spellings, as the engine wrote them. */
export const MISHEARD: readonly string[] = ['Salt Marsh', 'Saul Marsh'];
/** The spelling the doc title carries. */
export const TITLE_SPELLING = 'Saltmarsh';

export const SOLO_TICKS: readonly HuddleTick[] = [
  { turns: [A('Okay, quick huddle on the permit renewal before the call tomorrow.')] },
  // Fault 4: the engine split the name the doc title spells as one word.
  {
    turns: [
      A('The main thing is the Salt Marsh office wants a new site survey before they renew.'),
    ],
  },
  // Fault 6: the speaker's own part, which a third-person note gets wrong.
  {
    turns: [
      A("Riverbend's crew does the survey. I only sign off on it once they send it over to me."),
    ],
  },
  // Fault 2: the speaker owes Riverbend, not the other way round.
  { turns: [A('Riverbend is waiting on me for the access permit before their crew can start.')] },
  // Fault 1: a heading asked for, with nothing said to put under it.
  {
    turns: [A('Add a heading called Next steps at the end, we will fill it in as we go.')],
  },
  // Faults 3 and 5: a request to the assistant, and substance in the same turn.
  {
    turns: [
      A(
        'Claude, write the survey point as a decision, and the inspector also wants photos of the north gate, and the fence repair waits until summer.',
      ),
    ],
  },
  // Fault 3 without the name: a request about the notes themselves.
  { turns: [A('For the notes, keep the action items in their own list at the end.')] },
  // Fault 5: one tick of several sentences, the substance spread through them.
  {
    turns: [
      A('So the filing date moves to March.'),
      A(
        'And the old forms stay valid until April, and nobody pays the late fee this year, which matters for the small farms.',
      ),
      A('Oh, and the council meets on the ninth, so the waiver has to be in before then.'),
    ],
  },
  // Faults 4 and 6 again: the speaker's own next step.
  {
    turns: [
      A(
        'Next step, I email Harborlight about the fee waiver by Friday, and the Saul Marsh office gets a copy.',
      ),
    ],
  },
];

/** The two-person meeting: Alice is A, Bob is B. */
export const PAIR_DOC_TITLE = 'Notes page layout';
export const PAIR_NAMES: Readonly<Record<string, string>> = { A: 'Alice', B: 'Bob' };

export const PAIR_TICKS: readonly HuddleTick[] = [
  // The first tick holds one voice: its bullet is written before the meeting
  // knows there are two people in it.
  {
    turns: [A('I want the raw transcript kept at the bottom of the doc, collapsed by default.')],
  },
  { turns: [B('Agreed on the transcript.')] },
  // An unrelated ask straight after the first one.
  {
    turns: [
      B('Separately, remove the plan and review buttons from the header. Nobody presses them.'),
    ],
  },
  { turns: [A('And the export menu moves to the right side of the toolbar.')] },
  // A question, then its answer.
  { turns: [A('Should the notes show a timestamp on every bullet?')] },
  { turns: [B('No, timestamps only belong in the raw transcript, not in the notes.')] },
  // One point, then said again across the tick boundary.
  {
    turns: [
      A(
        'The summary at the top lists the decisions first and then the open questions, so people can scan it.',
      ),
    ],
  },
  { turns: [B('Yes, decisions first and then the open questions in that summary.')] },
];
