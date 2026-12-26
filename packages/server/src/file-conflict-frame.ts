/**
 * Tells a doc's open pages that its file changed while the doc held an edit
 * the file did not have, and that the doc kept the edit (`file-binding.ts`).
 *
 * A frame on the doc's own socket, not an event: agents already hear of this
 * as `doc.sync_error`, and an event would reach their streams a second time.
 * It goes to the people who may edit the doc, and carries no path, file name
 * or git detail. A page that connects later is not told.
 */
import * as encoding from 'lib0/encoding';
import type { FeedbackWs } from './doc-store.ts';
import { mayEditDocs } from './share/board-access.ts';

/** Server → client: a JSON body `{ backup }`, whether the file's version was
 *  saved before the doc was written over it. */
export const MSG_FILE_CONFLICT = 5;

/** Whether this socket is the open page of a person who may edit the doc, by
 *  their level: a commenter hears nothing on a report-only board either. */
function hearsConflicts({ data }: FeedbackWs): boolean {
  if (data.readOnly || data.presenceOnly || data.agent || !data.access) return false;
  return mayEditDocs(data.access.role);
}

export function sendFileConflict(conns: Iterable<FeedbackWs>, backup: boolean): void {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MSG_FILE_CONFLICT);
  encoding.writeVarString(enc, JSON.stringify({ backup }));
  const frame = encoding.toUint8Array(enc);
  for (const ws of conns) {
    if (!hearsConflicts(ws)) continue;
    try {
      ws.sendBinary(frame, true);
    } catch (e) {
      console.error('[ws] file conflict send failed', e);
    }
  }
}
