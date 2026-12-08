/**
 * `POST /workspaces/<id>/lead-chat/meeting/start` — `{agentId, docId,
 * docTitle?, notes?, speakers?}`: the board's lead starts the meeting its
 * chat runs (`start_meeting`), as the chat's Start a meeting does.
 *
 * Asked by voice, the owner should not have to tap the button themselves.
 * The meeting is the one `lead-chat/meeting.ts` holds, recorded from the
 * microphone of the tab the owner is attending to on this board
 * (`person-presence.ts`): that tab announces its recorder token in presence
 * (`RECORDER_FIELD`), the meeting names it, and the tab picks the recording
 * up as it would after a page move (`lead-chat-meeting-wiring.ts`). No such
 * tab, no meeting: there would be no microphone to record it.
 *
 * Gated as the `say` route is: only the board's lead, proved by its agent
 * token on this machine or by its board token (`leadProvedAs`), and the notes
 * doc must be on this board. The meeting's `by` is the owner whose tab
 * records it, because it spends the owner's transcription.
 *
 * `check: true` runs every gate and starts nothing. `start_meeting` asks it
 * before minting a new notes doc, so a start that would be refused (no tab,
 * a meeting already running, not the lead) leaves no empty doc on the board.
 */
import { isValidAgentId } from '../agent-watches.ts';
import type {
  MeetingStartAnswer,
  MeetingStartBody,
  MeetingStartCheckAnswer,
} from './lead-meeting-contract.ts';
import { answerAs, sent } from './route-contract.ts';
import {
  type WorkspaceRouteRequest,
  type WorkspaceRoutesContext,
  leadProvedAs,
} from './workspace-routes-context.ts';

/** A doc id the server minted. */
const DOC_ID = /^[A-Za-z0-9_~.-]{1,160}$/;
const NOTES = ['existing', 'new', 'none'] as const;
const SPEAKERS = ['solo', 'conversation'] as const;
const oneOf = <T extends string>(v: unknown, of: readonly T[], fallback: T): T | null =>
  v === undefined ? fallback : of.includes(v as T) ? (v as T) : null;

export async function leadStartsMeeting(
  ctx: WorkspaceRoutesContext,
  rq: WorkspaceRouteRequest,
  workspaceId: string,
): Promise<Response> {
  const body = sent<MeetingStartBody>(await ctx.safeJson(rq.req));
  const agentId = typeof body?.agentId === 'string' ? body.agentId : '';
  if (!isValidAgentId(agentId)) return ctx.j(400, { error: 'agentId required' });
  if (!leadProvedAs(rq, workspaceId, agentId)) {
    const allowed = ctx.authorizeAgent(rq.req, agentId, { requireToken: true });
    if (!allowed.ok) return ctx.j(allowed.status, allowed.body);
  }
  if (ctx.taskStore.getWorkspace(workspaceId)?.leadAgentId !== agentId) {
    return ctx.j(403, { error: 'not-lead', hint: 'Only the board’s lead starts its meeting.' });
  }
  const check = body?.check === true;
  const docId = typeof body?.docId === 'string' && DOC_ID.test(body.docId) ? body.docId : null;
  const notes = oneOf(body?.notes, NOTES, 'existing');
  const speakers = oneOf(body?.speakers, SPEAKERS, 'conversation');
  const rawTitle = body?.docTitle;
  const title = typeof rawTitle === 'string' ? rawTitle.trim().replace(/\s+/g, ' ') : '';
  const titleOk = rawTitle === undefined || (typeof rawTitle === 'string' && title.length <= 200);
  const docOk = docId !== null || (check && body?.docId === undefined);
  if (!docOk || !notes || !speakers || !titleOk) {
    return ctx.j(400, {
      error: 'bad start',
      hint: 'docId is required unless check; docTitle is up to 200 characters; notes is existing, new or none; speakers is solo or conversation.',
    });
  }
  const onBoard =
    docId === null ||
    (ctx.docStore.get(docId) !== undefined &&
      (ctx.taskStore.getWorkspace(workspaceId)?.docIds.includes(docId) ?? false));
  if (!onBoard) return ctx.j(404, { error: 'doc-not-on-board' });
  const tab = ctx.personPresence.attendedRecorder(workspaceId);
  if (!tab) {
    return ctx.j(409, {
      error: 'not-here',
      hint: 'No tab of the owner’s on this board is in front of them, so there is no microphone to record with.',
    });
  }
  if (tab.recorder === null) {
    return ctx.j(409, {
      error: 'no-recorder',
      hint: 'The owner’s tab in front of them cannot record; it may be an older page that needs a reload.',
    });
  }
  if (ctx.leadChatMeetings.current(workspaceId)) {
    return ctx.j(409, {
      error: 'meeting-running',
      hint: 'A meeting is already running on this board.',
    });
  }
  if (check || docId === null) {
    return ctx.j(
      200,
      answerAs<MeetingStartCheckAnswer>({ ok: true, check: true, recordingFor: tab.person }),
    );
  }
  const docTitle = title || ctx.docStore.peekMeta(docId)?.title || 'Meeting';
  const r = ctx.leadChatMeetings.start(workspaceId, {
    by: tab.person,
    docId,
    docTitle,
    notes,
    source: 'mic',
    speakers,
    recorder: tab.recorder,
  });
  if (!r.ok) {
    return r.error === 'meeting-running'
      ? ctx.j(409, {
          error: 'meeting-running',
          hint: 'A meeting is already running on this board.',
        })
      : ctx.j(500, { error: r.error });
  }
  ctx.leadMeetingFeed?.started(workspaceId, r.meeting);
  return ctx.j(
    201,
    answerAs<MeetingStartAnswer>({
      ok: true,
      meetingId: r.meeting.id,
      docId,
      docTitle,
      notes,
      recordingFor: tab.person,
    }),
  );
}
