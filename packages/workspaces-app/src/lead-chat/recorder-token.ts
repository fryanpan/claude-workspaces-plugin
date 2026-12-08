/**
 * This browser tab's recorder token: which tab a lead-chat meeting's
 * microphone belongs to. Per tab, not per device: two tabs on one Mac must
 * not both take the microphone, and a page move in one tab keeps its token
 * because session storage outlives the page.
 *
 * Kept apart from `lead-chat-meeting.ts` so the presence code can announce
 * it (`RECORDER_FIELD`) without loading the meeting's audio modules.
 */
export const RECORDER_KEY = 'cw.lead-chat.recorder';

export function recorderToken(storage: Pick<Storage, 'getItem' | 'setItem'> | null): string {
  try {
    const held = storage?.getItem(RECORDER_KEY);
    if (held) return held;
    const made = `rec-${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36)}`;
    storage?.setItem(RECORDER_KEY, made);
    return made;
  } catch {
    return `rec-${Math.random().toString(36).slice(2, 12)}`;
  }
}
