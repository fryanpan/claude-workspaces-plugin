/**
 * `start_meeting`: the board's lead starts the meeting its chat runs, as the
 * chat's Start a meeting does, so the owner can ask for one by voice instead
 * of tapping the button.
 *
 * With no `docId` the notes go to a new doc, minted exactly as the chat's
 * Start mints one (`POST /workspaces/<ws>/huddles`) — but only after the
 * start route's `check` has passed, so a refused start leaves no empty doc
 * on the board. The start itself
 * is `POST /workspaces/<ws>/lead-chat/meeting/start`
 * (`routes/workspace-lead-chat-start.ts`): only the board's lead, and only
 * while the owner has a tab of this board in front of them, because that
 * tab's microphone records it. Every refusal comes back as an answer.
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { MeetingStartBody } from '../../../server/src/routes/contracts.ts';
import { leadMeetingClient } from '../server-client.ts';
import { type PersonToolContext, refusalOf } from './person.ts';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The chat wizard's own default name for a new notes doc. */
export function defaultNotesTitle(now: Date): string {
  return `Meeting notes, ${now.getDate()} ${MONTHS[now.getMonth()]}`;
}

const NOTES = { new: 'new', none: 'none' } as const;
const SPEAKERS = { solo: 'solo', conversation: 'conversation' } as const;

export async function handleMeetingStartTool(
  name: string,
  a: Record<string, unknown>,
  ctx: PersonToolContext,
): Promise<CallToolResult | undefined> {
  if (name !== 'start_meeting') return undefined;
  const workspaceId = typeof a.workspaceId === 'string' ? a.workspaceId.trim() : '';
  if (!workspaceId) return ctx.err('workspaceId is required');
  const docId = typeof a.docId === 'string' && a.docId.trim() ? a.docId.trim() : undefined;
  const title = typeof a.title === 'string' && a.title.trim() ? a.title.trim() : undefined;
  if (a.notes !== undefined && !(typeof a.notes === 'string' && a.notes in NOTES)) {
    return ctx.err("notes is 'new' or 'none'");
  }
  if (a.speakers !== undefined && !(typeof a.speakers === 'string' && a.speakers in SPEAKERS)) {
    return ctx.err("speakers is 'conversation' or 'solo'");
  }
  if (docId && a.notes !== undefined) return ctx.err('notes is for a new doc; omit it with docId');
  const ws = encodeURIComponent(workspaceId);
  const start = (json: MeetingStartBody) =>
    leadMeetingClient(ctx.http).workspaces[':ws']['lead-chat'].meeting.start.$post({
      param: { ws },
      json,
    });
  try {
    let notesDoc = docId;
    let docTitle = title;
    if (!notesDoc) {
      docTitle = title ?? defaultNotesTitle(new Date());
      await start({ agentId: ctx.AUTHOR.id, check: true, docTitle });
      const minted = (await ctx.http('POST', `/workspaces/${ws}/huddles`, {
        kind: 'discussion',
        topic: docTitle,
      })) as { docId?: unknown };
      if (typeof minted?.docId !== 'string') return ctx.err('the notes doc was not made');
      notesDoc = minted.docId;
    }
    const notes = docId ? 'existing' : ((a.notes as 'new' | 'none' | undefined) ?? 'new');
    const res = await (
      await start({
        agentId: ctx.AUTHOR.id,
        docId: notesDoc,
        ...(docTitle ? { docTitle } : {}),
        notes,
        ...(typeof a.speakers === 'string'
          ? { speakers: a.speakers as 'solo' | 'conversation' }
          : {}),
      })
    ).json();
    if (!('meetingId' in res)) return ctx.err('the meeting did not start');
    return ctx.ok({
      started: true,
      meetingId: res.meetingId,
      docId: res.docId,
      docTitle: res.docTitle,
      recordingFor: res.recordingFor.name,
      note: 'Recording from their attended tab, which opens the chat and goes to the notes doc. On an iPad the page may ask them for one tap to start the microphone. Speak with say_in_meeting.',
    });
  } catch (e) {
    const refused = refusalOf(e, [400, 401, 403, 404, 409]);
    if (!refused) throw e;
    return ctx.ok({
      started: false,
      reason: refused.error,
      ...(refused.error === 'not-here'
        ? { note: 'Nobody has this board in front of them, so there is no microphone to record.' }
        : refused.error === 'no-recorder'
          ? { note: 'Their tab cannot record yet; ask them to reload it.' }
          : refused.error === 'not-lead'
            ? { note: 'Only the board’s lead starts its meeting.' }
            : {}),
    });
  }
}
