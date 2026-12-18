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
import { MEETING_SPEAKERS_EVENT } from '@claude-workspaces/core';
import { api } from '../doc-path.ts';
import type { EditorHandle } from '../editor.ts';
import type { MountScope } from '../mount-scope.ts';
import { type InvitedGroup, loadInvited } from '../speaker-invited.ts';
import { mountSpeakerReassign } from '../speaker-reassign-menu.ts';
import { type DocSpeakers, loadDocSpeakers, sendSpeakerName } from '../speaker-voices.ts';

export interface DocSpeakerMenuOptions {
  docId: string;
  editor: EditorHandle;
  scope: MountScope;
  /** Permission, not mode: a reader in view mode may still fix an
   *  attribution, and a reader without write access may not. */
  canWrite: () => boolean;
  /** Opens the doc's event stream; injected by tests. */
  openStream?: (url: string) => EventSource;
}

/** What the menu says when the server refused the name, by status. */
const AMBIGUOUS =
  'Another meeting in these notes also has this voice label, so it cannot be renamed here.';

export function mountDocSpeakerMenu(opts: DocSpeakerMenuOptions): void {
  const { docId, editor, scope, canWrite } = opts;
  // The roster load in flight, and the invite of the meeting it found. The
  // invite is asked for as soon as the meeting is known, beside its record.
  let roster: Promise<DocSpeakers | null> | null = null;
  let invite: { meetingId: string; groups: Promise<InvitedGroup[]>; empty: boolean } | null = null;
  let calendar = false;
  const load = (): Promise<DocSpeakers | null> => {
    const run = loadDocSpeakers(docId, fetch, (meetingId, connected) => {
      calendar = connected;
      if (!connected) {
        invite = null;
        return;
      }
      const had = invite?.meetingId === meetingId ? invite : null;
      if (had && !had.empty) return;
      const groups = loadInvited(docId, meetingId).catch(() => []);
      const asked = { meetingId, groups, empty: false };
      void groups.then((g) => {
        asked.empty = g.length === 0;
        if (had && invite === had && !asked.empty) invite = asked;
      });
      // An empty answer stands for this open, and is asked again behind it:
      // the event may have been made since, or the calendar been away.
      if (!had) invite = asked;
    });
    const held = run.finally(() => {
      if (roster === held) roster = null;
    });
    roster = held;
    return held;
  };
  const reassign = mountSpeakerReassign({
    editor: editor.editor,
    loadVoices: async () => (await load())?.voices ?? [],
    loadInvited: async () => {
      const cast = await (roster ?? load());
      return cast && invite?.meetingId === cast.meetingId ? invite.groups : [];
    },
    mayInvite: () => calendar,
    watchNames: (changed) => {
      if (!opts.openStream && typeof EventSource === 'undefined') return () => {};
      const url = api(`docs/${encodeURIComponent(docId)}/events:stream`);
      const es = (opts.openStream ?? ((u) => new EventSource(u)))(url);
      es.addEventListener(MEETING_SPEAKERS_EVENT, changed);
      // A name given before the stream was up, or while it was down.
      es.addEventListener('open', () => {
        if (!roster) changed();
      });
      return () => es.close();
    },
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
