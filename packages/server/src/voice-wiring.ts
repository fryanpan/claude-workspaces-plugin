/**
 * The board's voice: the router a spoken or typed request goes through, the
 * spoken reply's relay and engines, and the lead chat — its log, files,
 * models, meetings and the lead's meeting feed.
 *
 * Lifted verbatim out of `createServer`, which composes it. The one name it
 * reads that `createServer` builds later, the identity roster, arrives as a
 * function and is only called during a turn.
 */
import { join } from 'node:path';
import type { createAgentSpots } from './agent-spots.ts';
import type { DocStore } from './doc-store.ts';
import type { createHomePane } from './home-pane.ts';
import { LeadChatFiles } from './lead-chat/files.ts';
import { LeadChat } from './lead-chat/lead-chat.ts';
import { LeadModels } from './lead-chat/lead-model.ts';
import { LeadChatLog } from './lead-chat/log.ts';
import { LeadMeetingFeed } from './lead-chat/meeting-feed.ts';
import { LeadChatMeetings } from './lead-chat/meeting.ts';
import { LeadSessionMirror } from './lead-chat/mirror.ts';
import { LeadPane } from './lead-chat/pane.ts';
import type { wireMeetings } from './meeting-wiring.ts';
import { realTickScheduler } from './pause-ticker.ts';
import type { PromptStore } from './prompt-store.ts';
import type { ReviewThreadItem } from './review-queue.ts';
import type { SizedReviewItemRow } from './review-sizing.ts';
import type { ServerOptions } from './server-options.ts';
import { voiceAddressJudge } from './spoken-reply/addressed.ts';
import { agentLine } from './spoken-reply/agent-conversation.ts';
import { AgentCallbacks } from './spoken-reply/agent-llm.ts';
import type { SpokenBoard } from './spoken-reply/answer.ts';
import { interviewDocs, voicePointer } from './spoken-reply/interview-docs.ts';
import { INTERVIEW_TIMINGS_FILE, InterviewLog } from './spoken-reply/interview-log.ts';
import type { PlanMinutes } from './spoken-reply/plan-minutes.ts';
import { SpokenReplyRelay } from './spoken-reply/relay.ts';
import { SPOKEN_TIMINGS_FILE, SpokenTimings } from './spoken-reply/timings.ts';
import type { SseBus } from './sse.ts';
import { cryptoId } from './task-fields.ts';
import type { TaskProjection } from './task-projection.ts';
import type { TaskStore } from './tasks.ts';
import { routerClassifier } from './voice-choice.ts';
import { VoiceLatency } from './voice-latency.ts';
import { meetingContext } from './voice-meeting-context.ts';
import { VoiceRouter, parseVoiceContext } from './voice.ts';

type Meetings = ReturnType<typeof wireMeetings>;

export interface VoiceWiringContext {
  opts: ServerOptions;
  dataDir: string;
  promptStore: PromptStore;
  taskStore: TaskStore;
  docStore: DocStore;
  taskProjection: TaskProjection;
  sse: SseBus;
  /** The Home pane's own rows, so voice reads what the screen shows. */
  reviewItemsFor: ReturnType<typeof createHomePane>['reviewItemsFor'];
  /** An agent's display name off the roster, built after this is. */
  displayNameFor: (agentId: string) => string | undefined;
  leadAnswers: Meetings['leadAnswers'];
  meetingEars: Meetings['meetingEars'];
  planMinutes: PlanMinutes;
  boardDocIds: Parameters<typeof interviewDocs>[1];
  agentSpots: ReturnType<typeof createAgentSpots>;
}

export function wireVoice(ctx: VoiceWiringContext) {
  const {
    opts,
    dataDir,
    promptStore,
    taskStore,
    docStore,
    taskProjection,
    sse,
    reviewItemsFor,
    displayNameFor,
    leadAnswers,
    meetingEars,
    planMinutes,
    boardDocIds,
    agentSpots,
  } = ctx;
  // Voice routing (§3.8): lookups take the Haiku fast path when a completer
  // was injected; changes go to the attached agent (or the on-disk queue).
  // How long each board's agents take to answer a spoken request
  // (`voice-latency.ts`), read on the loopback `GET /api/voice/latency`.
  const voiceLatency = new VoiceLatency();
  const voiceRouter = new VoiceRouter({
    tasks: taskStore,
    onEmitted: (workspaceId, queueId) => voiceLatency.emitted(workspaceId, queueId),
    // What the speaker could see, for the agent (`voice-nearby.ts`). Threads
    // through the agent-facing reader, which never reads a held comment.
    nearby: {
      meta: (docId) => docStore.peekMeta(docId),
      body: (docId) => docStore.readMarkdownBody(docId),
      thread: (docId, threadId) => docStore.getThread(docId, threadId),
    },
    ...(opts.answerCoverage ? { answerCoverage: opts.answerCoverage } : {}),
    // Read per utterance, so an edit on the settings page reaches the next
    // thing spoken without a restart.
    instructions: () => promptStore.read('voice-router'),
    ...(opts.voiceComplete
      ? opts.voiceRouterArm === 'choice'
        ? { classify: routerClassifier(opts.voiceComplete) }
        : { complete: opts.voiceComplete }
      : {}),
    // What a doc in view HOLDS, read through the one review-item builder this
    // server already has. Voice must not grow a second notion of "what is
    // waiting on a person here": that shape is owned by review-queue.ts and
    // is being reworked, and a private copy would drift the day it lands.
    // The router only ever calls this for a docId it has already proved is
    // attached to the workspace.
    docResource: (workspaceId, docId) => {
      const workspace = taskStore.getWorkspace(workspaceId);
      if (!workspace) return undefined;
      const meta = docStore.peekMeta(docId);
      // Title, else the file's BASENAME — never the path. Same rule, and the
      // same reason, as the review-items route: a label is workspace content,
      // a host path is not, and this text leaves the machine.
      const title = meta?.title || meta?.relPath?.split('/').pop();
      return {
        ...(title ? { title } : {}),
        reviewItems: reviewItemsFor(workspace)
          // A queue row now hangs on EITHER a comment or a ticket (#254). Only
          // the comment-shaped ones address a `docId`/`threadId`/`commentId`,
          // and only those are things this DOC holds — a ticket review item is
          // answered against `taskId`/`reviewItemId` and belongs to the task
          // surface, not to a doc in view. Narrowed with a predicate rather
          // than a bare `.filter`, because `.filter` alone leaves the union
          // intact and the field reads below would not compile.
          .filter(
            (item): item is SizedReviewItemRow & ReviewThreadItem =>
              item.kind !== 'task-review' && item.docId === docId,
          )
          .map((item) => ({
            threadId: item.threadId,
            commentId: item.commentId,
            // Whether `answerReviewItem` can stamp an answer onto it, which is
            // true exactly when the comment carries the declaration. Read from
            // the item rather than discovered from that function's error
            // string: it decides which existing doc write voice calls, and a
            // plain open question (the `unreplied` band — since the membership
            // narrowing, direct asks only rather than most of the queue)
            // gets a plain threaded reply instead of a silent deferral.
            answerable: item.review !== undefined,
            ask: item.ask,
            askedBy: item.askedBy,
            // The labels a spoken pick is matched against, with the ids the
            // answer is stamped with — the same pair a tapped button sends.
            ...(item.review?.options?.length
              ? { options: item.review.options.map((o) => ({ id: o.id, label: o.label })) }
              : {}),
          })),
      };
    },
    // A doc's LABEL, for matching "the Cairn review doc" against what the
    // board calls it. Title, else the file's basename — never the path, for
    // the reason given twice above.
    docTitle: (_workspaceId, docId) => {
      const meta = docStore.peekMeta(docId);
      // Title, else the file's NAME. The review-items route stops at
      // `relPath`'s basename because a share visitor reads it; this label
      // reaches only the local speaker's ack and the classification prompt,
      // and a bare filename ("expansion-plan.md") is what a doc bound without
      // a title is called everywhere else. Directories never come along.
      const file = (meta?.relPath ?? meta?.sourceUrl ?? '').split('/').pop();
      return meta?.title || (file ? file.replace(/\.[a-z0-9]+$/i, '') : undefined) || undefined;
    },
    // What is waiting on a person, board-wide, for "brief status" — the SAME
    // rows the Home queue renders, so the count voice says is the count the
    // reader sees when they look.
    queue: (workspaceId) => {
      const workspace = taskStore.getWorkspace(workspaceId);
      if (!workspace) return [];
      return reviewItemsFor(workspace).map((item) => ({
        title: item.title,
        ask: item.ask,
        askedBy: item.askedBy,
      }));
    },
    // The doc store itself, for the two text verbs. Voice calls
    // `postComment` — the one choke point every reply path in this server
    // already funnels through — and `answerReviewItem` exactly as it stands,
    // so a spoken comment and a typed one are the same write, fire the same
    // events, and reach a watching agent identically.
    docStore,
    // A task's discussion doc, CREATED if this process has not served it
    // yet. Body docs are lazy, so on a freshly restarted server the doc for
    // a task nobody has opened does not exist and a comment aimed straight at
    // `task:<id>` is dropped with a `null` the caller reads as "no such doc".
    taskCommentDoc: (taskId) => {
      const task = taskStore.getTask(taskId);
      return task ? taskProjection.ensureBodyDoc(task) : undefined;
    },
  });
  // The board mic's spoken reply: the same router's answer, heard and said
  // by the engines `server-deps.ts` built (none here unless injected).
  const spokenTimings = new SpokenTimings(join(dataDir, SPOKEN_TIMINGS_FILE));
  // Setup 4's live sockets, by the token ElevenLabs hands back to the
  // custom-LLM route (`routes/voice-agent-llm.ts`).
  const agentCallbacks = new AgentCallbacks();
  const spokenBoard: SpokenBoard = {
    handle: (workspaceId, req) => voiceRouter.handle(workspaceId, req),
    goalStatus: (workspaceId, goalId) => voiceRouter.goalStatus(workspaceId, goalId),
    goals: (workspaceId) =>
      (taskStore.getWorkspace(workspaceId)?.goals ?? []).map((g) => ({
        id: g.id,
        title: g.title,
      })),
    // The Home tab's own rows, so the voice queue reads what the screen shows.
    reviewQueue: (workspaceId) => {
      const workspace = taskStore.getWorkspace(workspaceId);
      return workspace ? reviewItemsFor(workspace) : [];
    },
    ...(opts.voiceComplete ? { explain: opts.voiceComplete } : {}),
  };
  // A turn for one named agent: its own row and its own streams, never a
  // broadcast (`spoken-reply/agent-conversation.ts`). The converse socket
  // and the voice API (`voice-api/`) both speak through it.
  const voiceAgentLine = agentLine({
    listAttachments: (workspaceId) => taskStore.listAttachments(workspaceId),
    displayName: (agentId) => displayNameFor(agentId),
    queueComment: (workspaceId, item) => taskStore.queueComment(workspaceId, item),
    markCommentEmitted: (workspaceId, id) => taskStore.markCommentEmitted(workspaceId, id),
    sendToAgent: (workspaceId, agentId, frame) =>
      sse.sendToAgent(`ws~${workspaceId}`, agentId, frame),
    withNearby: (workspaceId, context) => voiceRouter.withNearby(workspaceId, context),
    emitted: (workspaceId, queueId) => voiceLatency.emitted(workspaceId, queueId),
  });
  // The board's lead chat (`lead-chat/`): typed and spoken turns to the lead,
  // one log per board, every change sent to the board's pages only.
  const leadChat = new LeadChat({
    log: new LeadChatLog(dataDir),
    line: voiceAgentLine,
    leadOf: (workspaceId) => {
      const agentId = taskStore.getWorkspace(workspaceId)?.leadAgentId;
      if (!agentId) return null;
      return { agentId, name: voiceAgentLine.attached(workspaceId, agentId)?.name ?? agentId };
    },
    broadcast: (workspaceId, frame) =>
      sse.broadcastTransient(`ws~${workspaceId}`, frame, { skipAgentStreams: true }),
    turn: (workspaceId, phase) =>
      phase === 'start' ? leadModels.turnStarted(workspaceId) : leadModels.turnEnded(workspaceId),
    newId: () => cryptoId('lc'),
  });
  const leadChatFiles = new LeadChatFiles(dataDir, () => cryptoId('lf'));
  // The lead's model and effort as its hooks report them. Switching is off.
  const leadModels = new LeadModels({
    dataDir,
    leadOf: (workspaceId) => {
      const agentId = taskStore.getWorkspace(workspaceId)?.leadAgentId;
      if (!agentId) return null;
      return { agentId, name: voiceAgentLine.attached(workspaceId, agentId)?.name ?? agentId };
    },
    pane: new LeadPane(opts.leadPane),
    broadcast: (workspaceId, frame) =>
      sse.broadcastTransient(`ws~${workspaceId}`, frame, { skipAgentStreams: true }),
  });
  // What the lead's session writes mid-turn and the tools it calls.
  const leadSessionMirror = new LeadSessionMirror(leadChat, () => cryptoId('lc'));
  // The meeting a board's lead chat runs (`lead-chat/meeting.ts`), on the
  // same page-only channel.
  const leadChatMeetings = new LeadChatMeetings({
    dataDir,
    broadcast: (workspaceId, frame) =>
      sse.broadcastTransient(`ws~${workspaceId}`, frame, { skipAgentStreams: true }),
    newId: () => cryptoId('lcm'),
  });
  // The board's lead in that meeting (`lead-chat/meeting-feed.ts`): the
  // start, then the room's lines batched, on the lead's own streams only.
  const leadMeetingFeed = new LeadMeetingFeed({
    leadOf: (workspaceId) => {
      const id = taskStore.getWorkspace(workspaceId)?.leadAgentId;
      if (!id) return null;
      const v = taskStore.listAttachments(workspaceId).find((a) => a.agentId === id)?.pluginVersion;
      return v === undefined ? { id } : { id, pluginVersion: v };
    },
    send: (workspaceId, agentId, frame, transient) =>
      transient
        ? sse.sendToAgentTransient(`ws~${workspaceId}`, agentId, frame)
        : sse.sendToAgent(`ws~${workspaceId}`, agentId, frame),
    schedule: realTickScheduler,
  });
  const spokenEngines = opts.spokenReply ?? {
    listener: null,
    voices: { 1: null, 2: null },
    gemini: null,
  };
  const spokenRelay = new SpokenReplyRelay({
    leads: leadAnswers,
    agentLine: voiceAgentLine,
    conversationLog: {
      turn: (...args) => leadChat.voiceTurn(...args),
      replied: (...args) => leadChat.voiceReply(...args),
      history: (...args) => leadChat.heardHistory(...args),
    },
    // People in the room talking to each other file nothing (`addressed.ts`).
    ...(opts.voiceComplete ? { addressJudge: voiceAddressJudge(opts.voiceComplete) } : {}),
    engines: spokenEngines,
    board: spokenBoard,
    timings: spokenTimings,
    agentCallbacks,
    parseContext: parseVoiceContext,
    ...(opts.spokenKeepaliveMs !== undefined ? { keepaliveMs: opts.spokenKeepaliveMs } : {}),
    // The planning voice: a plan read at each pause, answers written in.
    interview: {
      // Its cursor is also its spot in the board's presence room.
      docs: interviewDocs(
        docStore,
        boardDocIds,
        meetingEars,
        (docId, headingId) => planMinutes.talkedAbout(docId, headingId),
        voicePointer(agentSpots),
      ),
      log: new InterviewLog(join(dataDir, INTERVIEW_TIMINGS_FILE)),
      ...(opts.voiceComplete ? { complete: opts.voiceComplete } : {}),
      ...(opts.planWarmupMs !== undefined ? { warmupMs: opts.planWarmupMs } : {}),
    },
    // A recording meeting: a plan's is heard for its questions, any for
    // "Claude, …" from the owner (`spoken-reply/meeting-ask.ts`).
    meetingEars: (docId) =>
      meetingEars.recording(docId)
        ? {
            engine: meetingEars.engine(docId),
            plan: docStore.peekMeta(docId)?.huddleKind === 'plan',
            note: (markdown, about) => {
              if (!planMinutes.place(docId, markdown, about)) meetingEars.note(docId, markdown);
            },
            recent: () =>
              meetingContext(docStore.readMarkdownBody(docId), meetingEars.recentSpeech(docId)),
          }
        : null,
  });

  return {
    voiceLatency,
    voiceRouter,
    spokenTimings,
    agentCallbacks,
    spokenBoard,
    voiceAgentLine,
    leadChat,
    leadChatFiles,
    leadModels,
    leadSessionMirror,
    leadChatMeetings,
    leadMeetingFeed,
    spokenEngines,
    spokenRelay,
  };
}
