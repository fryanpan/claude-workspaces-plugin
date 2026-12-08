/**
 * Whether a line said in a meeting is addressed to the board's lead: it opens
 * by calling the lead. Everything else is the room talking, and only the
 * note-taker hears it.
 *
 * - "Lead," or "Team Lead," (or with a colon): the comma is required, because
 *   "Lead the way" and "team lead time is two weeks" are a room talking, and
 *   the transcribers this runs on punctuate a name used to address someone.
 * - "Claude" or "lead agent": what Bryan says. Both are names rather than
 *   common words, so the comma is optional ("Claude file a task" counts).
 *   "Claude Code …" names a product, not the lead.
 * - The lead's own display name ("Harborlight Lead, …"), followed by a comma,
 *   a colon, "please", or "can", "could", "would" or "will" before "you".
 *   "Harborlight Lead will be out Friday" is about the lead, not to it.
 *
 * Only at the start, after at most a "hey", "hi" or "ok": "ask Claude later"
 * mid-sentence is the room talking.
 *
 * The note-taker reads the same address off a request before it judges what
 * the request asks for (`notes-solo-asks.ts`), so both read one pattern.
 */

const OPENER = String.raw`^\s*(?:(?:hey|hi|ok|okay)[\s,]+)?`;
const NAMES = String.raw`(?:(?:team\s+)?lead\s*[,:]|(?:claude(?!\s+code\b)|lead[\s-]+agent)\b[\s,:]*)`;
const WAKE = new RegExp(`${OPENER}${NAMES}\\s*`, 'i');

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function namedAs(leadName: string): RegExp {
  const n = escapeRe(leadName.trim()).replace(/\s+/g, '\\s+');
  return new RegExp(
    `${OPENER}${n}(?:\\s*[,:]\\s*|\\s+(?=(?:(?:can|could|would|will)\\s+you|please)\\b))`,
    'i',
  );
}

/**
 * The words that call the lead at the start of `text` ("Claude, ",
 * "Team Lead: ", "Harborlight Lead "), or null when the line does not open
 * by calling it.
 */
export function leadAddressOf(text: string, leadName?: string): string | null {
  const wake = text.match(WAKE)?.[0];
  if (wake) return wake;
  if (!leadName?.trim()) return null;
  return text.match(namedAs(leadName))?.[0] ?? null;
}

export function addressesLead(text: string, leadName?: string): boolean {
  const address = leadAddressOf(text, leadName);
  return address !== null && /\S/.test(text.slice(address.length));
}
