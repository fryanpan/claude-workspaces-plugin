/**
 * Whether a line said in a meeting is addressed to the board's lead: it opens
 * with a wake word. Everything else is the room talking, and only the
 * note-taker hears it.
 *
 * - "Lead," or "Team Lead," (or with a colon): the comma is required, because
 *   "Lead the way" and "team lead time is two weeks" are a room talking, and
 *   the transcribers this runs on punctuate a name used to address someone.
 * - "Claude" or "lead agent": what Bryan says. Both are names rather than
 *   common words, so the comma is optional ("Claude file a task" counts).
 * - The lead's own display name ("Harborlight Lead, …"), followed by a comma,
 *   a colon, or "can", "could", "would", "will" or "please".
 *
 * Only at the start, after at most a "hey" or "ok": "ask Claude later"
 * mid-sentence is the room talking.
 */

const OPENER = String.raw`^\s*(?:(?:hey|hi|ok|okay)[\s,]+)?`;
const WAKE = new RegExp(
  `${OPENER}(?:(?:team\\s+)?lead\\s*[,:]|(?:claude|lead[\\s-]+agent)\\b[\\s,:]*)\\s*\\S`,
  'i',
);

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function addressesLead(text: string, leadName?: string): boolean {
  if (WAKE.test(text)) return true;
  const name = leadName?.trim();
  if (!name) return false;
  const n = escapeRe(name).replace(/\s+/g, '\\s+');
  return new RegExp(
    `${OPENER}${n}(?:\\s*[,:]|\\s+(?:can|could|would|will|please)\\b)\\s*\\S`,
    'i',
  ).test(text);
}
