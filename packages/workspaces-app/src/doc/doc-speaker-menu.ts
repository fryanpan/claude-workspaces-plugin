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
 * meeting the roster came from, and hands the name to the live session when
 * that meeting is still recording.
 */
import type { EditorHandle } from '../editor.ts';
import type { MountScope } from '../mount-scope.ts';
import { mountSpeakerReassign } from '../speaker-reassign-menu.ts';
import { type DocSpeakers, loadDocSpeakers, postSpeakerName } from '../speaker-voices.ts';

export interface DocSpeakerMenuOptions {
  docId: string;
  editor: EditorHandle;
  scope: MountScope;
  /** Permission, not mode: a reader in view mode may still fix an
   *  attribution, and a reader without write access may not. */
  canWrite: () => boolean;
}

export function mountDocSpeakerMenu(opts: DocSpeakerMenuOptions): void {
  const { docId, editor, scope, canWrite } = opts;
  // The roster the menu last showed, and so the meeting a rename from it is
  // addressed to: the tag's label is only a label within that meeting.
  let shown: Promise<DocSpeakers | null> | null = null;
  const load = (): Promise<DocSpeakers | null> => {
    shown = loadDocSpeakers(docId);
    return shown;
  };
  const reassign = mountSpeakerReassign({
    editor: editor.editor,
    loadVoices: async () => (await load())?.voices ?? [],
    canWrite,
    renameSpeaker: async (label, name) => {
      const cast = await (shown ?? load()).catch(() => null);
      // No meeting behind these notes: nowhere to keep the name.
      if (!cast) return false;
      return postSpeakerName({ docId, meetingId: cast.meetingId, speaker: label, name }).catch(
        () => false,
      );
    },
  });
  scope.onCleanup(() => reassign.destroy());
}
