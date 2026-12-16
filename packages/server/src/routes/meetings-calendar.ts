import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
/**
 * The meeting, transcript and calendar REST block, in the order it is
 * matched.
 *
 * These routes were written as one long if-chain inside `createServer` and
 * the sequence was kept exactly through the move. Order is behaviour here in
 * one specific way, and it is the reason the whole family sits where it does:
 * every `/api/docs/<id>/meetings...` pattern must be tried BEFORE the
 * `/api/docs/<id>/...` catch-all in `routes/docs.ts`, which would otherwise
 * swallow all of them. That is why this handler is called from the chain
 * position the block occupied — above the doc resource block, below the
 * agent, plugin and deploy routes — and not merged into either neighbour.
 *
 * Nothing here writes or deletes a transcript. A transcript is the least
 * reconstructible thing this server holds, because the audio is already gone.
 *
 * The guard against reordering is the per-route HTTP suite —
 * `meetings-*.test.ts`, `calendar-*.test.ts`, `meeting-bot*.test.ts` — each
 * of which fails if its path starts reaching a different handler.
 *
 * Dependencies arrive in an explicit context rather than captured from the
 * `createServer` closure, following `task-routes-context.ts`.
 */
import {
  DEFAULT_NOTES_METHOD,
  MAX_SPEAKER_NAME,
  notesMethodLabel,
  parseNotesMethod,
  speakerDisplayName,
} from '@claude-workspaces/core';
import { meetingDocAlias, meetingDocFilePath, meetingDocTitle } from '../huddle.ts';
import { readNotesDocRecord, redirectNotesStore } from '../meeting-notes-target.ts';
import type { MeetingRelay } from '../meeting-protocol.ts';
import { type MeetingStore, listMeetings } from '../meetings.ts';
import type { ShareTarget } from '../middleware/host-guard.ts';
import { type WorkspaceScope, matchRest } from '../middleware/workspace-scope.ts';
import { runNotesCleanupPass } from '../notes-cleanup-pass.ts';
import { readPerHourByMethod } from '../notes-cost-store.ts';
import { createNotesHeadingFileStore } from '../notes-heading-store.ts';
import { readNotesMethodRecord, writeNotesMethod } from '../notes-method-store.ts';
import {
  type CalendarConnectionStore,
  type CalendarSyncConsumer,
  type RecallCalendarEvent,
  eligibleForBot,
} from '../recall-calendar.ts';

import type { DocStore } from '../doc-store.ts';
import type { FeaturesOff } from '../project-profile.ts';
import type { RecallMeetingRelay } from '../recall-meeting.ts';
import type { ServerOptions } from '../server-options.ts';
import type { BoardWorkspace, TaskStore } from '../tasks.ts';

/** The long-lived collaborators these routes need, built once per server. */
export interface MeetingCalendarRoutesContext {
  /** Doc store — a meeting is always a meeting ON a doc. */
  docStore: DocStore;
  /** The board task store, for the board a newly created huddle is filed on. */
  taskStore: TaskStore;
  /** The append-only transcript store. A transcript outlives its doc, so
   *  these routes deliberately do not require the doc to still exist. */
  meetingStore: MeetingStore;
  /** The live meeting relay — which docs have a meeting running. */
  meetingRelay: MeetingRelay;
  /** What the pages say about features this server's profile turned off. */
  featuresOff: FeaturesOff;
  /** The vendor bot relay, or its no-bot form. */
  recallRelay: RecallMeetingRelay;
  /** The calendar connection record, or null when no calendar bot is wired. */
  calendarStore: CalendarConnectionStore | null;
  /** The calendar → bot sync, or null for the same reason. */
  calendarSync: CalendarSyncConsumer | null;
  /** The calendar bot's client, OAuth app and token vault. Passed whole
   *  rather than unpacked: the routes read four of its members and every one
   *  of them is a constructed adapter this layer must never build itself. */
  calendarBot: ServerOptions['calendarBot'];
  /** Outstanding Google OAuth `state` values and when each was minted. */
  calendarOauthStates: Map<string, number>;
  /** The data directory — a newly created huddle doc is written under it. */
  dataDir: string;

  /** JSON response helper — status plus body, no CORS (the per-request
   *  wrapper in createServer adds that, because it knows the Origin). */
  j: (status: number, body: unknown) => Response;
  /** Whether a string may be used as a doc id at all. */
  isValidDocId: (s: string) => boolean;
  /** File a loose attachment under a board, minting Unfiled if needed. */
  fileUnderBoardWorkspace: (attachmentId: string, requested?: string) => string | undefined;
}

/** What only this request knows. */
export interface MeetingCalendarRouteRequest {
  /**
   * The board this canonical path named, and the remainder under it —
   * resolved once by `middleware/workspace-scope.ts`. `undefined` when the
   * path is not under `/workspaces/<id>/…`; a resource route matches through
   * `matchRest`, so with no scope it has no remainder to match.
   */
  scope?: WorkspaceScope<BoardWorkspace>;
  req: Request;
  url: URL;
  pathname: string;
  /** The share target this request resolved to, or null for a member. */
  visitor: ShareTarget | null;
}

/**
 * The meeting, transcript and calendar routes, tried in source order.
 * `undefined` means none of them matched and the caller's chain continues.
 */
export async function handleMeetingCalendarRoutes(
  ctx: MeetingCalendarRoutesContext,
  rq: MeetingCalendarRouteRequest,
): Promise<Response | undefined> {
  const {
    docStore,
    taskStore,
    meetingStore,
    meetingRelay,
    recallRelay,
    calendarStore,
    calendarSync,
    calendarBot,
    featuresOff,
    calendarOauthStates,
    dataDir,
    j,
    isValidDocId,
    fileUnderBoardWorkspace,
  } = ctx;
  const { req, url, pathname, scope, visitor } = rq;

  // --- A doc's meetings (read-only) ---
  //
  // Ahead of the `/api/docs/<id>/...` catch-all below, which would
  // otherwise swallow both. Deliberately NOT gated on the doc's doc
  // existing: a transcript outlives the meeting and the notes agent
  // that reads it arrives afterwards, sometimes after the doc has been
  // evicted. There is no write and no delete here — a transcript is the
  // least reconstructible thing this server holds, because the audio is
  // already gone.
  const meetingsMatch = matchRest(scope, /^docs\/([^/]+)\/meetings$/);
  if (meetingsMatch && req.method === 'GET') {
    const addressed = decodeURIComponent(meetingsMatch[1] ?? '');
    if (!isValidDocId(addressed)) return j(400, { error: 'bad docId' });
    // Same canonicalization the `/audio/` upgrade does, and for the same
    // reason: a doc is reachable by a readable alias, and the meetings
    // are filed under its own id. Reading by alias must find them.
    const docId = docStore.get(addressed)?.docId ?? addressed;
    const meetings = meetingStore.list(docId);
    const live = meetingStore.active(docId);
    return j(200, {
      docId,
      meetings,
      ...(live ? { recording: live.meetingId } : {}),
    });
  }
  const meetingMatch = matchRest(scope, /^docs\/([^/]+)\/meetings\/([^/]+)$/);
  if (meetingMatch && req.method === 'GET') {
    const addressed = decodeURIComponent(meetingMatch[1] ?? '');
    const meetingId = decodeURIComponent(meetingMatch[2] ?? '');
    if (!isValidDocId(addressed)) return j(400, { error: 'bad docId' });
    const docId = docStore.get(addressed)?.docId ?? addressed;
    const record = meetingStore.list(docId).find((m) => m.meetingId === meetingId);
    if (!record) return j(404, { error: 'meeting not found' });
    // `turns` stays the COUNT the index recorded; the settled lines are
    // their own field, so a caller reading one is never reading the
    // other by accident.
    return j(200, { ...record, transcript: meetingStore.transcript(docId, meetingId) });
  }
  // --- Which note-taker this doc uses ---
  //
  // The at-rest half of the chooser's Note-taker fold. During a meeting the
  // audio socket carries `set_notes_method`, for the same reason the rename
  // does: the change has to reach the live session so the next tick composes
  // with it and the doc gets its one trace line. A live meeting is refused
  // here (409) rather than written behind that session's back.
  //
  // Per DOC and durable: the record outlives the meeting, so reopening the
  // doc tomorrow shows the method it was left on.
  const notesMethodMatch = matchRest(scope, /^docs\/([^/]+)\/notes-method$/);
  if (notesMethodMatch && (req.method === 'GET' || req.method === 'PUT')) {
    // A preference on somebody's doc, read and written owner-side only —
    // the same line every mutating route in this family holds, and the read
    // is held to it too so no share widens by one field.
    if (visitor) return j(403, { error: 'not available to share visitors' });
    const addressed = decodeURIComponent(notesMethodMatch[1] ?? '');
    if (!isValidDocId(addressed)) return j(400, { error: 'bad docId' });
    const docId = docStore.get(addressed)?.docId ?? addressed;
    if (req.method === 'GET') {
      const held = readNotesMethodRecord(dataDir, docId);
      return j(200, {
        docId,
        method: held?.method ?? DEFAULT_NOTES_METHOD,
        changes: held?.changes ?? [],
        // WHAT AN HOUR HAS COST on each method, over this server's own
        // finished meetings. It rides this read because this is the one call
        // the chooser already makes at mount, and because the figure is
        // exactly the second thing the row it feeds is for — the first being
        // the method this doc holds. A method nobody has run is absent, and
        // the row then shows the eval's prediction marked as an estimate.
        perHour: readPerHourByMethod(dataDir),
      });
    }
    const body = (await req.json().catch(() => null)) as {
      method?: unknown;
      by?: unknown;
    } | null;
    // Named, not defaulted: a body the server cannot read must never quietly
    // move a doc to the original note-taker.
    const method = parseNotesMethod(body?.method);
    if (!method) return j(400, { error: 'unknown note-taker' });
    // A BOT MEETING IS LIVE AND HAS NO SOCKET TO SEND IT OVER. The refusal
    // below is addressed to a meeting whose audio websocket carries
    // `set_notes_method`; a vendor bot meeting has none, because nobody in
    // the room is listening — so refusing it here left the mid-meeting
    // switch impossible for exactly the meetings a person watches from the
    // doc. Written here instead, and the live bot's notes session takes the
    // same one trace line the socket path writes.
    const live = meetingStore.active(docId);
    const botLive = live !== undefined && recallRelay.hasLiveNotes(docId);
    if (live && !botLive) {
      return j(409, { error: 'meeting is live — change it over the audio socket' });
    }
    const by = typeof body?.by === 'string' ? body.by.trim().slice(0, MAX_SPEAKER_NAME) : '';
    // NAMED WITH THE MEETING IT WAS MADE IN, when there is one. That is what
    // separates "changed the doc's default" from "changed it while the room
    // was talking" in the history — and it is also what stops the store
    // dropping a re-affirmation of the current method as a no-op repeat,
    // which would leave a trace line in the notes with no record behind it.
    const meetingId = botLive ? live?.meetingId : undefined;
    const record = writeNotesMethod(dataDir, docId, {
      method,
      at: Date.now(),
      ...(by ? { by } : {}),
      ...(meetingId ? { meetingId } : {}),
    });
    // ONLY ON A RECORDED CHANGE, the rule the socket path and the trace
    // writer both hold: the record is written first and the line is a report
    // of that write, never an announcement of one that did not happen.
    // The store says whether it appended. A caller cannot tell from the
    // history's length: at `MAX_KEPT_CHANGES` an append drops the oldest and
    // the length does not move, which would silence every trace line on a
    // doc that has been switched fifty times.
    if (botLive && record.recorded) {
      recallRelay.noteMethodChange(docId, notesMethodLabel(method), by || undefined);
    }
    return j(200, { docId, method: record.method, changes: record.changes });
  }
  // --- Naming a voice AFTER the meeting ---
  //
  // During a meeting the audio socket carries `name_speaker`; this is
  // the same verb for a meeting whose socket is gone — which is exactly
  // when a person on the recording device gets around to the names. It
  // writes the same index line and routes the same backwards rewrite
  // into notes already written. A LIVE meeting's rename is handed to the
  // session holding it, because it must also rewrite the composer's
  // memory of what it wrote.
  const lateNameMatch = matchRest(scope, /^docs\/([^/]+)\/meetings\/([^/]+)\/speakers$/);
  if (lateNameMatch && req.method === 'POST') {
    // A durable write to the meeting record plus a rewrite of the doc's
    // notes: owner-side only, like every other mutating route here.
    if (visitor) return j(403, { error: 'not available to share visitors' });
    const addressed = decodeURIComponent(lateNameMatch[1] ?? '');
    const meetingId = decodeURIComponent(lateNameMatch[2] ?? '');
    if (!isValidDocId(addressed)) return j(400, { error: 'bad docId' });
    const docId = docStore.get(addressed)?.docId ?? addressed;
    const body = (await req.json().catch(() => null)) as {
      speaker?: unknown;
      name?: unknown;
    } | null;
    const speaker = typeof body?.speaker === 'string' ? body.speaker : '';
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    // The caps the socket's parser enforces by dropping the frame;
    // refused out loud here, because HTTP can.
    if (!speaker || speaker.length > 16 || !name || name.length > MAX_SPEAKER_NAME) {
      return j(400, {
        error: `speaker and name required; name at most ${MAX_SPEAKER_NAME} chars`,
      });
    }
    const result = meetingStore.nameSpeakerLater({ docId, meetingId, speaker, name });
    if (!result.ok) {
      if (result.reason === 'unknown_meeting') return j(404, { error: 'meeting not found' });
      if (result.reason === 'recording') {
        // The notes page has no audio socket — a meeting runs from the lead
        // chat — so a live rename is handed to whichever relay holds the
        // meeting: it records the name and rewrites the notes, exactly as a
        // `name_speaker` frame does.
        const handed =
          meetingRelay.nameSpeakerLive(docId, meetingId, speaker, name) ||
          recallRelay.nameSpeakerLive(docId, meetingId, speaker, name);
        if (!handed) return j(409, { error: 'meeting is live and no session here holds it' });
        const speakers = meetingStore.list(docId).find((m) => m.meetingId === meetingId)?.speakers;
        return j(200, { docId, meetingId, speakers: speakers ?? {} });
      }
      // A placeholder is not a name: "Room Speaker C" is what this voice is
      // called when nobody has named it, and saving it as an answer is how
      // that string came back as somebody's name.
      if (result.reason === 'not_a_name') {
        return j(400, { error: 'that is a placeholder, not a name' });
      }
      return j(400, { error: 'that speaker is not in this meeting' });
    }
    // The rename reaches backwards, exactly as a live one does — same
    // relabel, same sink. `from` is what the composer actually wrote
    // (the prior name, or the placeholder), read BEFORE the map moved.
    const names = result.speakers;
    const from = speakerDisplayName(speaker, result.priorNames);
    const to = speakerDisplayName(speaker, names);
    const notes = meetingRelay.notesDeps;
    if (from !== to && notes?.onRelabel) {
      // Two voices can collide on one name; then the words in the notes
      // do not say which voice they were, and only tagged mentions —
      // which carry the label — are rewritten. Same narrowing, same
      // reason as the live session's.
      const labels = new Set([
        ...meetingStore.transcript(docId, meetingId).flatMap((t) => (t.speaker ? [t.speaker] : [])),
        ...Object.keys(names),
      ]);
      const ambiguous = [...labels].some(
        (label) => label !== speaker && speakerDisplayName(label, names) === from,
      );
      notes.onRelabel({
        docId,
        meetingId,
        label: speaker,
        from,
        to,
        rewriteUntagged: !ambiguous,
      });
    }
    return j(200, { docId, meetingId, speakers: names });
  }

  // --- The tidy-up pass: one more read of a finished meeting's notes ---
  //
  // The live note-taker composes against the last minute of speech, under a
  // clock, on a model chosen for latency. This runs once when the recording
  // is over, with the WHOLE transcript in front of the same composer, and is
  // how "good enough to have the meeting" notes become notes worth keeping.
  //
  // IT IS A POST BECAUSE SOMEBODY HAS TO ASK FOR IT. Criterion one of the
  // ticket is explicit human approval, and the approval is this request: the
  // button in the doc is the only caller, share visitors are refused, and
  // nothing on the stop path reaches it. A pass that ran itself would rewrite
  // notes people are still reading, which is the failure the whole design of
  // `notes-cleanup-pass.ts` is arranged against.
  const cleanupMatch = matchRest(scope, /^docs\/([^/]+)\/meetings\/([^/]+)\/notes-cleanup$/);
  if (cleanupMatch && req.method === 'POST') {
    if (visitor) return j(403, { error: 'not available to share visitors' });
    const addressed = decodeURIComponent(cleanupMatch[1] ?? '');
    const meetingId = decodeURIComponent(cleanupMatch[2] ?? '');
    if (!isValidDocId(addressed)) return j(400, { error: 'bad docId' });
    const docId = docStore.get(addressed)?.docId ?? addressed;
    // ANY live meeting on this doc is refused, not just this one, for the
    // reason a live rename is: the session on the socket is composing against
    // this very section, and a second writer working from a transcript that
    // is still growing would race it. A DIFFERENT meeting recording is no
    // better: starting it released every authorship mark on the doc, so the
    // pass can no longer tell its own work from anybody's.
    //
    // This check is here to save the price of a compose. The one that HOLDS
    // is `recordingNow` below, because a recording can start while the model
    // is thinking and only a late check sees that.
    if (meetingStore.active(docId) !== undefined) {
      return j(409, { error: 'meeting is still recording — stop it first' });
    }
    if (!listMeetings(dataDir, docId).some((m) => m.meetingId === meetingId)) {
      return j(404, { error: 'meeting not found' });
    }
    // A meeting on a person's own doc wrote its notes to a notes doc of its
    // own, and its tidy-up reads and writes THAT doc. The transcript, the
    // section record and the recording check stay keyed by the doc the
    // meeting was started on, which is where they live.
    const notesDocId = readNotesDocRecord(dataDir, { docId, meetingId });
    const notesDoc = typeof notesDocId === 'string' ? notesDocId : undefined;
    // The notes doc is a huddle anybody on the board can record on, and a
    // recording there writes the very section this pass would rewrite.
    if (notesDoc !== undefined && meetingStore.active(notesDoc) !== undefined) {
      return j(409, { error: 'meeting is still recording — stop it first' });
    }
    const result = await runNotesCleanupPass(
      {
        docStore: () =>
          notesDoc !== undefined
            ? redirectNotesStore(docStore, (d) => (d === docId ? notesDoc : d))
            : docStore,
        composer: meetingRelay.notesDeps?.composer ?? null,
        dataDir,
        headingIdOf: (doc, meeting) =>
          createNotesHeadingFileStore(dataDir).read({ docId: doc, meetingId: meeting }),
        recordingNow: (doc) =>
          meetingStore.active(doc) !== undefined ||
          (notesDoc !== undefined && meetingStore.active(notesDoc) !== undefined),
      },
      { docId, meetingId },
    );
    // Logged either way: a pass that changed nothing is the good case and is
    // still worth a line, because the alternative is a feature nobody can
    // check the restraint of after the fact.
    console.log(`[meeting-notes] ${result.line}`);
    // DID THE DOCUMENT MOVE? Summed here, from every kind of change one pass
    // can make, because `ok` answers a different question — whether the pass
    // RAN — and the dialog that asked for it needs this one. A pass whose
    // every edit the gate refused is `ok` and touched nothing, and reading
    // that as a success is what closed the offer over unchanged notes on
    // 2026-09-15. `touched` alone is not it either: a pass that proposed
    // nothing still tidies, so a blank line removed or a repeated topic
    // folded is a change a person can see.
    const changed = result.touched + result.blanks + result.merged > 0;
    return j(result.ok ? 200 : 409, {
      docId,
      meetingId,
      ok: result.ok,
      changed,
      ...(result.reason !== undefined ? { reason: result.reason } : {}),
      proposed: result.proposed,
      refused: result.refused,
      // THE REASONS, NOT ONLY THE COUNT. `refused` alone reads the same
      // whether the model proposed sixteen bad edits or whether every note
      // this meeting wrote had landed outside its own section — which is
      // what happened on 2026-09-15, with nothing outside the server log
      // able to say so. The dialog that asked for this pass groups these by
      // rule and shows them (`readCleanupReply`), and `meeting:rerun` prints
      // them into its report.
      refusals: result.refusals,
      failures: result.failures,
      applied: result.applied,
      suggested: result.suggested,
      failed: result.failed,
      touched: result.touched,
      blanks: result.blanks,
      merged: result.merged,
      turns: result.turns,
    });
  }

  // --- Calendar: connect a Google Calendar, join meetings one click ---
  //
  // No bot joins anything by default — the connection tracks upcoming
  // meetings so an explicit per-event join is one click instead of a
  // pasted URL. Taking the join does three things at once: hands back
  // the meeting URL to open, sends the bot into the call, and opens a
  // discussion doc the transcript lands in.
  //
  // Where a calendar meeting's doc opens: the board it was filed on when the
  // join minted it. A doc no board holds has no address, so this answers
  // `undefined` rather than the bare review route it used to fall back to —
  // that route is gone, and emitting it would put a 404 on the calendar.
  const docUrlFor = (docId: string): string | undefined => {
    const ws = taskStore.workspaceOfDoc(docId);
    return ws
      ? `/workspaces/${encodeURIComponent(ws)}/docs/${encodeURIComponent(docId)}`
      : undefined;
  };
  //
  // All on the operator's surface — these are a PERSON's verbs, so they
  // go through the same host/Access gating as every other /api route.
  // The vendor's inbound half (`calendar.sync_events`) arrives on the
  // Svix-signed status webhook above, on the callback hostname.
  if (pathname === '/api/calendar' && req.method === 'GET') {
    const google = calendarBot?.google ?? null;
    const connection = calendarStore?.connection() ?? null;
    return j(200, {
      configured: calendarSync !== null,
      googleConfigured: google !== null,
      connection: connection
        ? { email: connection.email, connectedAt: connection.connectedAt }
        : null,
    });
  }
  if (pathname === '/api/calendar/google/connect' && req.method === 'GET') {
    const google = calendarBot?.google;
    if (!google) {
      return j(503, {
        error: 'not_configured',
        message:
          'Google Calendar connect needs the OAuth app credentials (Keychain ' +
          'service claude-workspaces-google-oauth, accounts client-id and ' +
          'client-secret) and a Recall API key.',
      });
    }
    // One-shot CSRF state, spent (or expired) at the callback. Expired
    // entries are swept here rather than on a timer: this map only
    // grows when somebody clicks Connect.
    const now = Date.now();
    for (const [state, expires] of calendarOauthStates) {
      if (expires < now) calendarOauthStates.delete(state);
    }
    const stateBytes = new Uint8Array(16);
    crypto.getRandomValues(stateBytes);
    const state = [...stateBytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    calendarOauthStates.set(state, now + 10 * 60_000);
    return new Response(null, {
      status: 302,
      headers: { location: google.consentUrl(state) },
    });
  }
  if (pathname === '/api/calendar/google/callback' && req.method === 'GET') {
    const google = calendarBot?.google;
    if (!google || !calendarStore) return j(503, { error: 'not_configured' });
    // Google reports a refused consent screen as ?error=access_denied.
    const denied = url.searchParams.get('error');
    if (denied) return j(400, { error: 'consent_refused', message: denied });
    const code = url.searchParams.get('code') ?? '';
    const state = url.searchParams.get('state') ?? '';
    const expires = calendarOauthStates.get(state);
    calendarOauthStates.delete(state);
    if (!code || expires === undefined || expires < Date.now()) {
      return j(400, { error: 'bad_state', message: 'Start again from Connect.' });
    }
    try {
      const { refreshToken } = await google.exchange(code);
      // Recall owns the sync from here: it holds the app credentials
      // and the refresh token and refreshes on its own schedule.
      const calendar = await calendarBot?.client.createCalendar({
        refreshToken,
        clientId: google.clientId,
        clientSecret: google.clientSecret,
      });
      if (!calendar) return j(503, { error: 'not_configured' });
      // Vaulted ONLY so disconnect can revoke the grant at Google; see
      // RefreshTokenVault. Saved after the vendor accepted it, so a
      // failed connect leaves no credential behind.
      calendarBot?.vault?.save(refreshToken);
      calendarStore.setConnection({
        calendarId: calendar.id,
        email: calendar.email,
        connectedAt: Date.now(),
      });
      return new Response(
        '<!doctype html><meta charset="utf-8"><title>Connected</title>' +
          '<p>Google Calendar connected. No bot joins anything on its own — ' +
          'upcoming meetings can now be given a bot with one click. ' +
          'You can close this tab.</p>',
        { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
      );
    } catch (err) {
      const error = err instanceof Error ? err.message : 'connect_failed';
      return j(502, { error });
    }
  }
  if (pathname === '/api/calendar/google' && req.method === 'DELETE') {
    if (!calendarStore || !calendarBot) return j(503, { error: 'not_configured' });
    const connection = calendarStore.connection();
    if (!connection) return j(404, { error: 'not_connected' });
    // Order matters: the vendor's copy of the grant dies first (the
    // calendar delete), then the grant itself (the revoke), then our
    // record. A failure mid-way leaves MORE revoked than the record
    // says, which is the safe direction.
    await calendarBot.client.deleteCalendar(connection.calendarId);
    let revoked = false;
    const token = calendarBot.vault?.load() ?? null;
    if (token) {
      try {
        await calendarBot.google?.revoke(token);
        revoked = true;
      } catch (err) {
        console.error('[calendar] google revoke failed:', err);
      }
      calendarBot.vault?.clear();
    }
    calendarStore.setConnection(null);
    return j(200, { ok: true, revoked });
  }
  if (pathname === '/api/calendar/events' && req.method === 'GET') {
    if (!calendarSync || !calendarStore || !calendarBot) {
      return j(503, { error: 'not_configured' });
    }
    const connection = calendarStore.connection();
    // No calendar linked is the ORDINARY state of a board, not a failure, and
    // every load asks. A 404 here is a failed request to a browser's error
    // reporter, so a board that simply has no calendar filed a warning on
    // every load (CLAUDE-WORKSPACES-E). An empty list of upcoming meetings is
    // the honest answer, and 204 says it without a body. The verbs that act
    // ON a connection — disconnect, join — still 404 `not_connected`, because
    // there the missing connection IS the failure.
    if (!connection) return new Response(null, { status: 204 });
    try {
      const events = await calendarBot.client.listUpcoming(
        connection.calendarId,
        new Date().toISOString(),
      );
      // The shape a join surface (the coming workspace banner) needs:
      // which meeting, when it starts AND when it ends (the offer
      // lives from 15 minutes before start until the end), whether a
      // bot COULD join it, whether one was asked to, and — for a taken
      // join — where its discussion doc is. The meeting URL itself
      // stays server-side: presence is what the offer needs, and the
      // join RESPONSE hands the URL to the click that earned it.
      return j(200, {
        events: events.map((event) => {
          const joinRec = calendarStore.joinRecord(event.id);
          return {
            id: event.id,
            title: event.title,
            startTime: event.startTime,
            endTime: event.endTime,
            hasMeetingLink: event.meetingUrl !== null,
            joinable: eligibleForBot(event),
            joined: joinRec !== null,
            ...(joinRec ? { docId: joinRec.docId, docUrl: docUrlFor(joinRec.docId) } : {}),
          };
        }),
      });
    } catch (err) {
      return j(502, { error: err instanceof Error ? err.message : 'list_failed' });
    }
  }
  // Board-scoped since the canonical-routes cutover, unlike the calendar
  // routes above it. Those are properties of the machine's one Google
  // connection and belong to no board; this one MINTS A DOC and files it
  // under a board, and it used to take that board from `body.workspaceId` —
  // a board id arriving somewhere the path guard could not see it. The board
  // is now part of the address and the guard has already checked it.
  const calendarJoin = matchRest(scope, /^calendar\/events\/([^/]+)\/join$/);
  if (calendarJoin && scope) {
    if (req.method !== 'POST') return j(405, { error: 'method not allowed' });
    if (!calendarSync || !calendarStore || !calendarBot) {
      return j(503, { error: 'not_configured' });
    }
    if (!calendarStore.connection()) return j(404, { error: 'not_connected' });
    const eventId = decodeURIComponent(calendarJoin[1] ?? '');
    const body = (await req.json().catch(() => null)) as {
      join?: unknown;
    } | null;
    // Absent means "join" — the button this backs is the explicit
    // opt-IN (bots join nothing by default), and withdrawing it is the
    // explicit `join: false`.
    const join = body?.join !== false;

    if (!join) {
      const joinRec = calendarStore.joinRecord(eventId);
      if (!joinRec) return j(200, { join, action: 'skipped', reason: 'not_joined' });
      // The bot goes home; the doc and whatever it heard stay.
      await recallRelay.leave(joinRec.docId);
      calendarStore.setJoinRecord(eventId, null);
      return j(200, { join, action: 'left', eventId, docId: joinRec.docId });
    }

    // The join does three things at once: answers the meeting URL so
    // the client can open it, sends the bot into the call, and opens a
    // discussion doc with the transcript pipeline already listening —
    // the invite below is the SAME path a pasted URL takes, realtime
    // socket and notes included.
    let event: RecallCalendarEvent | null;
    try {
      event = await calendarBot.client.getEvent(eventId);
    } catch (err) {
      return j(502, { error: err instanceof Error ? err.message : 'join_failed' });
    }
    if (!event) return j(404, { error: 'unknown_event' });
    if (!eligibleForBot(event) || !event.meetingUrl) {
      return j(400, {
        error: 'no_supported_link',
        message: 'That event has no Zoom, Google Meet or Teams link to join.',
      });
    }

    // A repeat join answers the SAME doc — the click is idempotent,
    // not a doc factory. The doc is only minted on the first take.
    const existing = calendarStore.joinRecord(eventId);
    let docId: string;
    if (existing) {
      docId = existing.docId;
    } else {
      const now = Date.now();
      const title = meetingDocTitle(event.title);
      // The event's own title is a name somebody chose; the default is not,
      // and the namer may replace it once the meeting has notes.
      const titleSource = event.title ? 'given' : 'default';
      let created = docStore.createForCaller(meetingDocAlias(now), {
        type: 'markdown',
        title,
        titleSource,
      });
      if (created.ok && !created.minted) {
        created = docStore.createForCaller(meetingDocAlias(now), {
          type: 'markdown',
          title,
          titleSource,
        });
      }
      if (!created.ok || !created.minted) return j(500, { error: 'doc-not-minted' });
      docId = created.doc.docId;
      // The file first, then the bind — same order and reason as the
      // huddle route: the doc is a record on disk before the first word.
      const file = meetingDocFilePath(dataDir, docId);
      try {
        mkdirSync(dirname(file), { recursive: true });
        if (!existsSync(file)) writeFileSync(file, `# ${title}\n`);
      } catch (err) {
        console.error(`[calendar] could not write ${file}:`, err);
        return j(500, { error: 'doc-file-failed' });
      }
      const attached = await docStore.attachFileAsync(docId, file);
      if (!attached.ok) return j(409, { error: 'attach_failed', attached });
      fileUnderBoardWorkspace(docId, scope.workspaceId);
    }

    const invited = await recallRelay.invite({
      docId,
      meetingUrl: event.meetingUrl,
      ...(event.title ? { botName: `Meeting Assistant (${event.title.slice(0, 60)})` } : {}),
    });
    if (!invited.ok && invited.reason !== 'already_recording') {
      // The join is only a join once the bot is actually going: no
      // record is written on a refusal, so the offer stays takeable.
      // A doc minted just above stays — it is empty, harmless, and
      // deleting user-visible content on an error path is how records
      // get eaten.
      const status =
        invited.reason === 'not_configured' ? 503 : invited.reason === 'vendor_error' ? 502 : 400;
      return j(status, { error: invited.reason, message: invited.message });
    }
    // `already_recording` on the SAME doc is a repeat click while the
    // bot is live — the state the click wanted.
    calendarStore.setJoinRecord(eventId, { docId, joinedAt: Date.now() });
    return j(200, {
      join,
      action: 'joined',
      eventId,
      // What the client opens for the person...
      meetingUrl: event.meetingUrl,
      // ...and where the meeting's words are landing.
      docId,
      docUrl: docUrlFor(docId),
      ...(invited.ok ? { bot: invited.status } : {}),
    });
  }

  // --- A doc's meeting bot: invite one, read its state, send it home ---
  if (pathname === '/api/meeting-engines') {
    if (req.method !== 'GET') return j(405, { error: 'method not allowed' });
    // Which engines a `start` frame may name on THIS server, default
    // first — server-global, because keys are. It is why a chooser can
    // hide an engine whose key is absent instead of offering a button
    // that answers `unavailable`. Names only; nothing about keys
    // beyond their existence leaves the machine.
    // `off` is the sentence the Record button shows when this server's
    // profile turned transcription off, so the page says so before a press.
    const engines = meetingRelay.engineNames();
    return j(200, {
      engines,
      default: engines[0] ?? null,
      ...(featuresOff.transcription ? { off: featuresOff.transcription } : {}),
    });
  }

  const botMatch = matchRest(scope, /^docs\/([^/]+)\/meeting-bot$/);
  if (botMatch) {
    const addressed = decodeURIComponent(botMatch[1] ?? '');
    if (!isValidDocId(addressed)) return j(400, { error: 'bad docId' });
    const docId = docStore.get(addressed)?.docId ?? addressed;
    if (req.method === 'GET') {
      // `configured` is why the UI can say "meeting bots are not set up
      // on this server" instead of offering a button that always fails.
      return j(200, {
        docId,
        configured: recallRelay.configured(),
        bot: recallRelay.status(docId),
      });
    }
    if (req.method === 'POST') {
      // A bot costs money the moment it is created, so unlike the
      // read above this one insists the doc actually exists.
      if (!docStore.get(docId)) return j(404, { error: 'doc not found' });
      const body = (await req.json().catch(() => null)) as {
        meetingUrl?: unknown;
        botName?: unknown;
      } | null;
      const meetingUrl = typeof body?.meetingUrl === 'string' ? body.meetingUrl : '';
      if (!meetingUrl) return j(400, { error: 'meetingUrl required' });
      // Optional — the old payload stays accepted. Clipped rather than
      // refused: a long name is a preference, not an error, and the
      // vendor truncates what its UI cannot show anyway.
      const rawBotName = typeof body?.botName === 'string' ? body.botName.trim() : '';
      const botName = rawBotName ? rawBotName.slice(0, 100) : undefined;
      const result = await recallRelay.invite({
        docId,
        meetingUrl,
        ...(botName !== undefined ? { botName } : {}),
      });
      if (result.ok) return j(200, { bot: result.status });
      const status =
        result.reason === 'not_configured'
          ? 503
          : result.reason === 'already_recording'
            ? 409
            : result.reason === 'vendor_error'
              ? 502
              : 400;
      return j(status, { error: result.reason, message: result.message });
    }
    if (req.method === 'DELETE') {
      const left = await recallRelay.leave(docId);
      return left ? j(200, { ok: true }) : j(404, { error: 'no bot on this doc' });
    }
    return j(405, { error: 'method not allowed' });
  }

  return undefined;
}
