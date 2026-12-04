/**
 * Which agents are attached to a board, their heartbeats, and the receipts that clear their queues.
 *
 * Lifted verbatim out of `createServer`'s request closure; the handlers
 * read their collaborators off `WorkspaceRoutesContext` instead of the scope.
 *
 * The roster lives at `/workspaces/<id>/agents`. It used to be
 * `/workspaces/<id>/attachments`, and that name was the collision the
 * glossary could not land around: an *attachment* is a doc, a mockup, a
 * preview or a diff filed on a board, and this collection holds none of
 * those — it holds the sessions sitting at the board. The plainer noun goes
 * to the thing being displaced, and `attachments` is left free for the
 * collection the glossary spends it on. The old path is gone, not aliased.
 *
 * EVERY SEGMENT HERE IS DECODED WITH `safeDecodeSegment`, never a bare
 * decode. `matchWorkspaceRoute` guards the workspace segment and nothing
 * else, so the agent ids and queue entry ids these four routes read out of
 * the remainder were the unguarded half: a stray `%` threw a `URIError`
 * inside the route match, which closes the connection with no response at
 * all — neither an allow nor a deny, and chosen by whoever sent the request.
 * Same posture as `middleware/host-guard.ts` and `workspace-path.ts` on the
 * same problem.
 */
import { isValidAgentId } from '../agent-watches.ts';
import { attachNotes } from '../attach-notes.ts';
import { localDay } from '../chat-audit.ts';
import { clientReleaseStatus } from '../client-release.ts';
import { commentIdOfReplay, recordDelivery } from '../comment-receipt.ts';
import { BOARD_FEEDBACK_DOC_ID } from '../doc-ids.ts';
import {
  agentsBehind,
  checkableAttachments,
  readReleasedPluginVersion,
} from '../plugin-release.ts';
import { sentryWatchPlan } from '../sentry-projects.ts';
import { withoutCues } from '../spoken-reply/cues.ts';
import { LEAD_ANSWER_MAX, LEAD_MINUTE_MAX, LEAD_WRITTEN_MAX } from '../spoken-reply/lead-answer.ts';
import { isAttachmentRuntime } from '../tasks.ts';
import { matchWorkspaceRoute, safeDecodeSegment } from '../workspace-path.ts';
import { answerAs, sent } from './route-contract.ts';
import type {
  AttachAgentAnswer,
  AttachAgentBody,
  HeartbeatBody,
  VoiceAnswerAnswer,
  VoiceAnswerBody,
} from './workspace-agents-contract.ts';
import {
  type WorkspaceRouteRequest,
  type WorkspaceRoutesContext,
  leadProvedAs,
} from './workspace-routes-context.ts';

/** How far back the presence strip's unfiled-ask number looks. A week, so a
 *  quiet day does not read as a fixed problem and a bad Tuesday does not
 *  vanish by Wednesday. */
const CHAT_AUDIT_WINDOW_DAYS = 7;

/**
 * What the detector behind that number was measured to do, so the surface can
 * say it — and the denominator, because a rate without one is not an answer.
 * The four figures are the 2026-09-10 labelling run: 110 closing messages
 * hand-labelled out of a 631-message evaluation set none of the tuning had
 * read. Method and strata are in `docs/architecture/unfiled-ask.md`.
 *
 * Constants rather than a computed value, because nothing in the running
 * server measures them: a person labelled a sample, and the next person to
 * re-label one changes these numbers in the same commit.
 */
const ASK_ACCURACY = {
  precisionPct: 86,
  unfiledRecallPct: 15,
  labelled: 110,
  corpus: 631,
} as const;

/** Answers the routes below, or `undefined` when the path is none of them. */
export async function handleWorkspaceAttachments(
  ctx: WorkspaceRoutesContext,
  rq: WorkspaceRouteRequest,
): Promise<Response | undefined> {
  const {
    taskStore,
    sse,
    docStore,
    agentWatches,
    chatAudit,
    clientReleaseRootDir,
    j,
    safeJson,
    watchKeyExists,
    spokenRelay,
    voiceLatency,
    leadChat,
    authorizeAgent,
    boardsForDoc,
  } = ctx;
  const { req, pathname, visitor } = rq;
  // --- REST: agent attachments (§4) ---
  // AgentAttachment records live OUTSIDE every ydoc; this REST surface
  // is their only read path. `endpoint` is host-machine-describing, so
  // a share visitor's read is redacted (the private-meta pattern) and
  // the mutations are owner-only outright — a visitor attaching an
  // agent or forging a heartbeat is never legitimate.
  const wsAgentsMatch = matchWorkspaceRoute(pathname, 'agents');
  if (wsAgentsMatch && req.method === 'GET') {
    const workspaceId = wsAgentsMatch.workspaceId;
    // The board's existence is not asked here any more —
    // `middleware/workspace-scope.ts` asked it once, above every handler, and
    // refused with this same 404 when the answer was no.
    // Attached is not present. The record outlives the session that wrote it,
    // so the roster alone answers "did anybody ever sit here" — the open
    // stream is what answers "is anybody there now" (agent-listening.ts).
    //
    // `listening` is derived INSIDE these two reads, not stamped on their
    // result here, and that placement is load-bearing rather than tidy:
    // `PublicAttachment` is an allowlist that was rewritten field by field
    // after a leak, and it is only a gate if nothing is added downstream of
    // it. A field added to a visitor's row at this line would reach share
    // visitors without ever being named there — which is the exact hole the
    // rewrite closed. Every row the roster returns is kept, listening or
    // not: this list is also the lead picker's options and the plugin-drift
    // check's domain, and both need the sessions that are NOT here.
    const attachments = visitor
      ? taskStore.listPublicAttachments(workspaceId)
      : taskStore.listAttachments(workspaceId);
    // Drift rides the same read the board already makes, so nobody has
    // to run a command to discover that a merge never reached them.
    // A plugin version is workspace-visible, not host-describing —
    // it says which tools an agent here can use, so a visitor sees it
    // for the same reason they see who is attached.
    const released = readReleasedPluginVersion();
    // The other half of "what is running where": the plugin drift above
    // is about the agents, this is about the browser the reader is
    // holding. A failed client build keeps the previous release live and
    // used to say so only on stderr, so the split widened in silence.
    //
    // Owner-only: `lastError` is a build error off this machine's disk
    // (absolute paths), and which release is live is a fact about the
    // host's deploy rather than workspace content — the same line the
    // `endpoint` redaction draws.
    const clientRelease =
      clientReleaseRootDir && !visitor ? clientReleaseStatus(clientReleaseRootDir) : null;
    // How many asks reached the owner as CHAT rather than as an answerable
    // item, per agent, over the last week — the number the presence strip
    // shows so the protocol's one measurable failure is visible where the
    // sessions are. Owner-only for the same reason `clientRelease` is: it is
    // a fact about how the fleet is behaving, not workspace content.
    //
    // `accuracy` ships WITH the number and is not decoration. The count comes
    // from a regex over closing messages with the precision and recall in
    // `ASK_ACCURACY` above (docs/architecture/unfiled-ask.md) — a floor, not
    // a census. A surface that showed the
    // count alone would be read as a census within a week.
    const chat = visitor
      ? null
      : {
          ...chatAudit.window(CHAT_AUDIT_WINDOW_DAYS, localDay(Date.now())),
          accuracy: ASK_ACCURACY,
        };
    return j(200, {
      workspaceId,
      attachments,
      ...(chat ? { chatAudit: chat } : {}),
      // Who owns this board's asks, and whether they are there. It rides
      // this read rather than the projected workspace info because seat
      // health CHANGES WITH TIME and nothing else: a lead that stops
      // answering writes no board event, so a value projected into the
      // doc would still say "fine" hours later. The presence strip
      // repaints off this list already.
      seat: taskStore.leadSeatHealth(workspaceId),
      ...(clientRelease ? { clientRelease } : {}),
      pluginRelease: {
        version: released,
        behind: agentsBehind(released, attachments).map((a) => ({
          agentId: a.agentId,
          ...(a.pluginVersion !== undefined ? { pluginVersion: a.pluginVersion } : {}),
        })),
        // How many sessions the `behind` list was computed OVER. It
        // ships beside the list because the list alone cannot be read:
        // empty means "none of the ones checked", and for this board
        // that has normally been one session — its own. Without the
        // denominator the surface renders participation as clearance.
        checked: checkableAttachments(attachments).length,
      },
    });
  }
  if (wsAgentsMatch && req.method === 'POST') {
    const workspaceId = wsAgentsMatch.workspaceId;
    // A board's own lead attaches itself, and only itself, to its board
    // (`middleware/lead-scope.ts`); every other visitor is refused.
    if (visitor && rq.leadBoard !== workspaceId)
      return j(403, { error: 'not available to share visitors' });
    const body = sent<AttachAgentBody>(await safeJson(req));
    const agentId = body?.agentId;
    if (typeof agentId !== 'string' || agentId.trim().length === 0) {
      return j(400, { error: 'agentId required' });
    }
    if (visitor && !leadProvedAs(rq, workspaceId, agentId.trim()))
      return j(403, { error: 'a board token attaches only its own agent' });
    const runtime = body?.runtime;
    if (!isAttachmentRuntime(runtime)) {
      return j(400, { error: 'runtime must be claude-code-local | managed-agent | webhook' });
    }
    // A walled lead is a local session: it has no reason to register a
    // webhook or managed runtime on its seat, nor a host endpoint.
    if (visitor && runtime !== 'claude-code-local')
      return j(403, { error: 'a board token attaches only a claude-code-local session' });
    const res = taskStore.attachAgent(workspaceId, {
      agentId: agentId.trim(),
      // The display name the session runs under. Absent from older
      // bundles, which attach under their id.
      ...(typeof body?.agentName === 'string' && body.agentName.trim().length > 0
        ? { agentName: body.agentName.trim() }
        : {}),
      runtime,
      capabilities: Array.isArray(body?.capabilities)
        ? (body.capabilities as unknown[]).filter((c): c is string => typeof c === 'string')
        : undefined,
      endpoint: !visitor && typeof body?.endpoint === 'string' ? body.endpoint : undefined,
      // The bundle this session is running. Absent from every peer
      // older than the release that added it — which is the signal,
      // not a gap to paper over with a default.
      pluginVersion:
        typeof body?.pluginVersion === 'string' && body.pluginVersion.trim().length > 0
          ? body.pluginVersion.trim()
          : undefined,
      // Per-process nonce (see AgentAttachment.processId): same nonce
      // means a live process re-attaching, so the drains respect the
      // ack grace; absent (an older bundle) keeps bypass-always.
      processId:
        typeof body?.processId === 'string' && body.processId.trim().length > 0
          ? body.processId.trim()
          : undefined,
      ...(body?.claimSeat === false ? { claimSeat: false } : {}),
    });
    if (!res.ok) {
      // 409: the id is real but no longer the one to use — the body
      // names the survivor, and a 400 would read as a malformed request.
      const status =
        res.error === 'workspace-not-found' ? 404 : res.error === 'merged-away' ? 409 : 400;
      return j(status, res);
    }
    // What this session is subscribed to, counted here because watches
    // live outside the task store. A session that respawned under a new
    // name comes up with none, and an empty list reads exactly like a
    // session that simply has not subscribed yet — which is why the
    // count ships with the seat rather than on its own. Together they
    // are the two halves of "a rename took me off this board".
    const watching = agentWatches.list(res.attachment.agentId, watchKeyExists).watches.length;
    // Which Sentry projects this deployment raises into. Sent unconditionally
    // rather than as a `notes` line, because unlike every other gap named in
    // this response the server cannot see whether it is a gap: the watch
    // lives in the session's own plugin store, keyed on its launch path, and
    // nothing here can read it. So the slugs go out every time and the
    // session compares them against `sentry_list_my_watches`.
    // What this board's project has MOUNTED, and what to do when it has
    // nothing. Sent unconditionally for the same reason `sentry` is: the
    // server cannot see whether the session knows the capability exists, and
    // a capability announced only in a skill goes unused — measured on this
    // board three days after the mount pointer shipped in both skills.
    const attached: AttachAgentAnswer = {
      ...res,
      // Named, not only spread: a spread is never checked for excess keys,
      // so a renamed contract field would pass unnoticed here.
      queuedComments: res.queuedComments,
      watching,
      notes: attachNotes(res, watching),
      sentry: sentryWatchPlan(),
      mounts: ctx.mountsBriefFor(workspaceId, req),
    };
    return j(200, attached);
  }
  const wsAgentHeartbeatMatch = pathname.match(
    /^\/workspaces\/([^/]+)\/agents\/([^/]+)\/heartbeat$/,
  );
  if (wsAgentHeartbeatMatch && req.method === 'POST') {
    if (visitor) return j(403, { error: 'not available to share visitors' });
    const workspaceId = safeDecodeSegment(wsAgentHeartbeatMatch[1] ?? '');
    const agentId = safeDecodeSegment(wsAgentHeartbeatMatch[2] ?? '');
    const body = sent<HeartbeatBody>(await safeJson(req));
    const res = taskStore.heartbeat(workspaceId, agentId, {
      // Forwarded, not re-derived: the runtime knows when it last did
      // work; the route's job is only to not drop the field.
      toolCallAt: typeof body?.toolCallAt === 'number' ? Number(body.toolCallAt) : undefined,
    });
    if (!res.ok) return j(404, res);
    // Parked comments ride the observation, as ADDRESSED frames — the
    // response body would not do (the keepalive that carries most
    // heartbeats discards it), and a broadcast would bill every peer
    // for a message that names one of them. Each frame replays the
    // original payload plus this row's id; the receiving MCP's ack is
    // what clears it.
    //
    // `sendToAgent` returning 0 is a REAL answer — the agent holds no
    // stream (its keepalive still lands as plain HTTP while its SSE
    // reconnect fails) — and the hand-over above already stamped the
    // row emitted. Left stamped, the row waits out a full grace window
    // per heartbeat while never actually going anywhere: an
    // SSE-or-nothing loop wearing delivery bookkeeping. Same lesson as
    // setTriageDelivery above ("0 is a real answer"): roll the mark
    // back, so the NEXT heartbeat is a fresh attempt rather than a
    // grace-window wait. Rows the route cannot even frame (no replay
    // payload) are rolled back for the same reason — nothing was sent.
    for (const q of res.queuedComments ?? []) {
      let sent = 0;
      const original =
        q.payload && typeof q.payload === 'object'
          ? (q.payload as Record<string, unknown>)
          : undefined;
      if (original && typeof original.event === 'string') {
        const frame: Record<string, unknown> & { event: string } = {
          ...original,
          event: original.event,
          workspaceId,
          commentQueueId: q.id,
        };
        sent = sse.sendToAgent(`ws~${workspaceId}`, agentId, frame);
      }
      if (sent === 0) taskStore.clearCommentEmitted(workspaceId, q.id);
      // The second tick, on the path that carries most of them. A person
      // comments on a board nobody is watching and an agent picks the work up
      // minutes later; THIS is the moment their words reached a session, and
      // the live path in stall-wiring.ts never runs for it. The row is
      // addressed to somebody other than the author by construction (see
      // `queueCommentRows`), so a hand-over here needs no author test.
      const commentId = sent > 0 ? commentIdOfReplay(q.payload) : undefined;
      if (commentId !== undefined && q.threadId !== undefined) {
        // The feedback doc reaches its owner board's lead without being on
        // that board (`feedback-owner.ts`), so that board's pages are not told.
        const quietBoard =
          q.docId === BOARD_FEEDBACK_DOC_ID && !boardsForDoc(q.docId).has(workspaceId);
        recordDelivery(
          {
            docId: q.docId,
            threadId: q.threadId,
            commentId,
            channels: quietBoard ? [q.docId] : [q.docId, `ws~${workspaceId}`],
            at: Date.now(),
          },
          {
            markDelivered: (d, t, c, at) => docStore.docThreads.markCommentDelivered(d, t, c, at),
            announce: (channel, f) =>
              sse.broadcastTransient(channel, f, { skipAgentStreams: true }),
          },
        );
      }
    }
    return j(200, res);
  }
  // The receipt that clears a queued comment — mirror of the voice ack
  // below, with the same idempotency: a replayed receipt for a row
  // already cleared answers 200 with cleared:false rather than an
  // error.
  const wsCommentAckMatch = pathname.match(/^\/workspaces\/([^/]+)\/comment-queue\/([^/]+)\/ack$/);
  if (wsCommentAckMatch && req.method === 'POST') {
    const workspaceId = safeDecodeSegment(wsCommentAckMatch[1] ?? '');
    // A board's own lead clears its own rows on its board
    // (`middleware/lead-scope.ts`); every other visitor is refused.
    if (visitor && rq.leadBoard !== workspaceId)
      return j(403, { error: 'not available to share visitors' });
    const entryId = safeDecodeSegment(wsCommentAckMatch[2] ?? '');
    if (visitor) {
      const row = taskStore.listQueuedComments(workspaceId).find((q) => q.id === entryId);
      if (row && !leadProvedAs(rq, workspaceId, row.agentId))
        return j(403, { error: 'a board token clears only its own agent’s rows' });
    }
    const cleared = taskStore.ackComment(workspaceId, entryId);
    return j(200, { ok: true, cleared });
  }
  // The receipt that makes a live voice delivery durable. The server
  // knows what it wrote to a socket and nothing more, so a row stays on
  // the queue until the receiving process says it has it. Idempotent: a
  // replayed receipt for a row already cleared answers 200 with
  // cleared:false rather than an error, because a retrying client
  // should not have to distinguish "gone because I acked it" from
  // "gone because someone else drained it".
  const wsVoiceAckMatch = pathname.match(/^\/workspaces\/([^/]+)\/voice-queue\/([^/]+)\/ack$/);
  if (wsVoiceAckMatch && req.method === 'POST') {
    const workspaceId = safeDecodeSegment(wsVoiceAckMatch[1] ?? '');
    // A board's own lead is admitted for its board (`middleware/lead-scope.ts`).
    if (visitor && rq.leadBoard !== workspaceId)
      return j(403, { error: 'not available to share visitors' });
    const entryId = safeDecodeSegment(wsVoiceAckMatch[2] ?? '');
    const cleared = taskStore.ackVoiceRequest(workspaceId, entryId);
    // The receiving session has it: a lead-chat message it carried now
    // shows as received, and as worked on until that session's turn ends.
    leadChat.received(workspaceId, entryId);
    return j(200, { ok: true, cleared });
  }
  // The lead's answer to a spoken request, said on the page that asked
  // (`spoken-reply/lead-answer.ts`). `delivered: false` means no open page is
  // waiting for it, and the answer belongs somewhere durable instead.
  const wsVoiceAnswerMatch = pathname.match(
    /^\/workspaces\/([^/]+)\/voice-queue\/([^/]+)\/answer$/,
  );
  if (wsVoiceAnswerMatch && req.method === 'POST') {
    const workspaceId = safeDecodeSegment(wsVoiceAnswerMatch[1] ?? '');
    if (visitor && rq.leadBoard !== workspaceId)
      return j(403, { error: 'not available to share visitors' });
    const entryId = safeDecodeSegment(wsVoiceAnswerMatch[2] ?? '');
    const body = sent<VoiceAnswerBody>(await safeJson(req));
    // Only an agent on this board answers aloud on it, proved the way its
    // own feed is: on this machine, with its token.
    const agentId = typeof body?.agentId === 'string' ? body.agentId : '';
    if (!isValidAgentId(agentId)) return j(400, { error: 'agentId required' });
    if (!leadProvedAs(rq, workspaceId, agentId)) {
      const allowed = authorizeAgent(req, agentId);
      if (!allowed.ok) return j(allowed.status, allowed.body);
    }
    if (!taskStore.listAttachments(workspaceId).some((a) => a.agentId === agentId)) {
      return j(403, { error: 'not attached to this board' });
    }
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    // A silent answer settles the request and says nothing: a fragment of a
    // sentence still being spoken needs no reply over the rest of it.
    const silentRaw = body?.silent;
    if (silentRaw !== undefined && typeof silentRaw !== 'boolean') {
      return j(400, { error: 'silent must be true or false' });
    }
    const silent = silentRaw === true;
    if (silent) {
      if (text || body?.written || body?.minute)
        return j(400, { error: 'a silent answer takes no text, written or minute' });
      const said = spokenRelay.answerRequest(workspaceId, entryId, '', '', agentId, '', true);
      voiceLatency.settledSilently(workspaceId, entryId);
      return j(200, { ok: true, ...answerAs<VoiceAnswerAnswer>({ delivered: said }) });
    }
    if (!text) return j(400, { error: 'text required' });
    if (text.length > LEAD_ANSWER_MAX) {
      return j(400, { error: `text over ${LEAD_ANSWER_MAX} chars` });
    }
    // The line for a meeting's minutes, when the answer is worth keeping:
    // written into the notes on one line (`minuteFor`), never said.
    const minute = body?.minute;
    if (minute !== undefined && typeof minute !== 'string') {
      return j(400, { error: 'minute must be a string' });
    }
    if (typeof minute === 'string' && minute.length > LEAD_MINUTE_MAX) {
      return j(400, { error: `minute over ${LEAD_MINUTE_MAX} chars` });
    }
    // The fuller answer for a reader with the chat open: shown in the chat
    // in place of `text`, never said. Absent from an older bundle.
    const raw = body?.written;
    if (raw !== undefined && typeof raw !== 'string') {
      return j(400, { error: 'written must be a string' });
    }
    const written = typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
    if (written && written.length > LEAD_WRITTEN_MAX) {
      return j(400, { error: `written over ${LEAD_WRITTEN_MAX} chars` });
    }
    // A typed lead-chat message first: its question is in the log, so its
    // answer lands however long the lead took. A spoken one is written to
    // the chat whether or not its socket is still open, and then said on it
    // or into the meeting that asked.
    voiceLatency.answered(workspaceId, entryId, agentId);
    // The chat shows words: a tone cue (`[warm]`) is for the voice alone.
    const shown = withoutCues(text) || text;
    if (leadChat.answer(workspaceId, entryId, shown, agentId, written)) {
      return j(200, { ok: true, ...answerAs<VoiceAnswerAnswer>({ delivered: true }) });
    }
    leadChat.voiceReply(workspaceId, entryId, written ?? shown, agentId, written !== undefined);
    const delivered = spokenRelay.answerRequest(
      workspaceId,
      entryId,
      text,
      minute,
      agentId,
      written,
    );
    return j(200, { ok: true, ...answerAs<VoiceAnswerAnswer>({ delivered }) });
  }
  const wsAgentDetachMatch = pathname.match(/^\/workspaces\/([^/]+)\/agents\/([^/]+)$/);
  if (wsAgentDetachMatch && req.method === 'DELETE') {
    if (visitor) return j(403, { error: 'not available to share visitors' });
    const workspaceId = safeDecodeSegment(wsAgentDetachMatch[1] ?? '');
    const agentId = safeDecodeSegment(wsAgentDetachMatch[2] ?? '');
    // The board's own watch key goes with the row, whoever asked — the agent
    // leaving or the owner removing it. The watch set is what a respawned
    // session restores from, and a restore re-attaches to the boards it names,
    // so a row removed while its key stayed came back on the next restart.
    // Dropped even when there is no row: a key with nothing attached is the
    // same stray, and the caller asked for this agent off this board.
    // The key is checked before `update`, because `update` writes a record
    // for an id it has never seen, and a DELETE naming nobody must not leave
    // one behind. It is dropped AFTER the detach, whose `agent.detached` fans
    // out over watch sets: dropped first, the agent's own stream missed it.
    const detached = taskStore.detachAgent(workspaceId, agentId);
    const boardKey = `ws:${workspaceId}`;
    const unwatched =
      agentWatches.list(agentId, () => true).watches.some((w) => w.key === boardKey) &&
      agentWatches.update(agentId, { remove: [boardKey] }).removed.length > 0;
    if (!detached) return j(404, { error: 'attachment not found', unwatched });
    return j(200, { ok: true, unwatched });
  }
  return undefined;
}
