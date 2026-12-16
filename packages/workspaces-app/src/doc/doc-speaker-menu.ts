/**
 * The menu behind a speaker tag in the notes: who said this, and what that
 * voice is called.
 *
 * Mounted whatever the doc type: notes outlive the meeting that produced
 * them, and correcting an attribution a week later is the ordinary case
 * rather than the exotic one. The roster is fetched on the tap.
 *
 * RENAME RIDES HTTP, LIVE OR NOT. The page used to get its rename from the
 * meeting strip, which held the audio socket; when the strip was removed
 * (meetings now run from the lead chat) the mount stopped passing one and
 * the menu silently dropped its Rename row — Bryan, 2026-12-16, in a live
 * meeting: "I can't edit speaker names?" The route names the voice on the
 * doc's latest meeting, and hands the name to the live session when that
 * meeting is still recording.
 */
import type { EditorHandle } from '../editor.ts';
import type { MountScope } from '../mount-scope.ts';
import { mountSpeakerReassign } from '../speaker-reassign-menu.ts';
import { loadDocSpeakers, sendSpeakerName } from '../speaker-voices.ts';

export interface DocSpeakerMenuOptions {
  docId: string;
  editor: EditorHandle;
  scope: MountScope;
  /** Permission, not mode: a reader in view mode may still fix an
   *  attribution, and a reader without write access may not. */
  canWrite: () => boolean;
}

/** What the menu says when the server refused the name, by status. */
const AMBIGUOUS =
  'Another meeting in these notes also has this voice label, so it cannot be renamed here.';

export function mountDocSpeakerMenu(opts: DocSpeakerMenuOptions): void {
  const { docId, editor, scope, canWrite } = opts;
  const reassign = mountSpeakerReassign({
    editor: editor.editor,
    loadVoices: async () => (await loadDocSpeakers(docId))?.voices ?? [],
    canWrite,
    renameSpeaker: async (label, name) => {
      // Asked fresh rather than from the roster on screen: a meeting that
      // started since the menu opened is the latest now, and the server
      // refuses a label two meetings share rather than rename the wrong one.
      const cast = await loadDocSpeakers(docId).catch(() => null);
      // No meeting behind these notes: nowhere to keep the name.
      if (!cast) return false;
      const res = await sendSpeakerName({
        docId,
        meetingId: cast.meetingId,
        speaker: label,
        name,
      }).catch(() => null);
      if (res?.ok) return true;
      if (res?.status === 409) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        if (body?.error?.startsWith('ambiguous')) return AMBIGUOUS;
      }
      return false;
    },
  });
  scope.onCleanup(() => reassign.destroy());
}
