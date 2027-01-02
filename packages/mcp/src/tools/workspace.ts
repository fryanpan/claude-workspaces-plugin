/**
 * The board-and-machine half of the dispatch: everything addressed to a
 * WORKSPACE rather than to a document or a row in it.
 *
 * Minting, renaming and retiring a board; the lead seat; what a board looks
 * like from outside (`get_workspace`); the agent's own attachment, heartbeat
 * and dispatch registrations; and the operator verbs a session runs on the
 * machine rather than on the work — the parallelism cap, the chat audit, the
 * plugin-cache refresh.
 *
 * `setBoardRetired` came with the arms: `archive_workspace` and
 * `unretire_workspace` are one route call with the boolean flipped, and they
 * stay two `case` blocks rather than one fall-through because that is the
 * shape `tool-wiring.test.ts` reads to prove no advertised tool is unhandled.
 *
 * Dependencies arrive in an explicit context rather than captured from
 * `mcp.ts`, following `routes/task-routes-context.ts` in the server.
 * `PLUGIN_VERSION` is read from that context rather than re-spelled here:
 * it stays defined in `mcp.ts`, which is the handshake literal's one site and
 * one of the three the release checklist keeps in step.
 *
 * The handler answers `undefined` for a name it does not know. Every arm is
 * the code that stood in the switch, moved with its comments and dedented one
 * level; no tool's arguments, behaviour or reply changed here.
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { AttachAgentAnswer } from '../../../server/src/routes/contracts.ts';
import type { AgentAuthor } from '../author.ts';
import { boardIdOf } from '../board-path.ts';
import { declareWorkspaceLead } from '../declare-lead.ts';
import { sayRefusal } from '../meeting-feed-line.ts';
import { parseCapArg } from '../parallelism-cap.ts';
import {
  agentMachineClient,
  attachmentsClient,
  dispatchesClient,
  docFileClient,
  leadMeetingClient,
  mountsClient,
  personClient,
  workspaceAgentsClient,
  workspaceBoardClient,
} from '../server-client.ts';
import { readChatAttachment } from './chat-attachment.ts';
import { placeOf, refusalOf } from './person.ts';

/** What the workspace tools read out of `mcp.ts`. */
export interface WorkspaceToolContext {
  /** The REST call to the feedback server; throws on a non-2xx. */
  http: (method: string, path: string, body?: unknown) => Promise<unknown>;
  ok: (data: unknown) => CallToolResult;
  err: (message: string) => CallToolResult;
  /** This process's identity, sent on everything it authors. */
  AUTHOR: AgentAuthor;
  /** The bundle version reported on attach, so the board can say which
   *  sessions are behind. Defined in `mcp.ts`; never re-spelled. */
  PLUGIN_VERSION: string;
  /** One nonce per process, minted at module load and sent on every attach. */
  PROCESS_ID: string;
  /** Whether every peer collapsed into one shared identity. */
  IDENTITY_IS_SHARED: boolean;
  /** Record that this session's attachment on a board is fresh. */
  markAttached: (workspaceId: string) => void;
  /** Record that this session left a board, so its keepalive stops. */
  markDetached: (workspaceId: string) => void;
  /** Drop one watch key, here and on the server — `ws:<id>` for a board. */
  unwatchDoc: (key: string) => Promise<boolean>;
  watchWorkspace: (
    workspaceId: string,
    persist?: boolean,
  ) => Promise<{ open: boolean; persisted: boolean }>;
  /** Send an attach answer's backlog as channel frames, acking each comment
   *  row only after its frame went out (attach-backlog.ts). */
  deliverBacklogOnChannel: (workspaceId: string, answer: AttachAgentAnswer) => void;
}

/**
 * The body of archive_workspace and unretire_workspace, which are one route
 * call with the boolean flipped. Shared here rather than as a fall-through
 * case so each tool keeps its own `case` block — that is the shape
 * `tool-wiring.test.ts` reads to prove no advertised tool is unhandled.
 */
async function setBoardRetired(
  ctx: WorkspaceToolContext,
  workspaceId: string,
  retired: boolean,
  reason?: string,
): Promise<Record<string, unknown>> {
  const { http, AUTHOR } = ctx;
  const res = await (
    await workspaceBoardClient(http).workspaces[':ws'].retired.$put({
      param: { ws: encodeURIComponent(workspaceId) },
      // A reason only rides an archive; undefined is dropped by JSON.
      json: { retired, reason: retired ? reason : undefined, author: AUTHOR },
    })
  ).json();
  return {
    workspaceId,
    name: res.workspace.name,
    retired,
    // False means it was ALREADY in this state — worth reporting rather than
    // flattening to success, because a caller re-running a cleanup wants to
    // know it changed nothing this time.
    changed: res.changed,
    ...(res.workspace.retiredAt !== undefined ? { retiredAt: res.workspace.retiredAt } : {}),
  };
}

/** Answers the workspace tools; `undefined` means "not one of mine". */
export async function handleWorkspaceTool(
  name: string,
  a: Record<string, unknown>,
  ctx: WorkspaceToolContext,
): Promise<CallToolResult | undefined> {
  const {
    http,
    ok,
    err,
    AUTHOR,
    PLUGIN_VERSION,
    PROCESS_ID,
    IDENTITY_IS_SHARED,
    markAttached,
    markDetached,
    unwatchDoc,
    watchWorkspace,
  } = ctx;
  /** Typed-client path params: every id is encoded, as the hand-spelled paths did. */
  const wsOf = (workspaceId: string) => ({ ws: encodeURIComponent(workspaceId) });
  /** The board this call is addressed under — see board-path.ts. */
  const here = () => wsOf(boardIdOf(name, a));
  const onBoard = () => workspaceBoardClient(http).workspaces[':ws'];
  const roster = () => workspaceAgentsClient(http).workspaces[':ws'];
  const lanes = () => dispatchesClient(http).workspaces[':ws'];
  const doc = () => docFileClient(http).workspaces[':ws'].docs[':docId'];
  const docOf = (workspaceId: string, docId: string) => ({
    ...wsOf(workspaceId),
    docId: encodeURIComponent(docId),
  });
  const repos = () => agentMachineClient(http).api.repos;
  switch (name) {
    // ── Workspace board tools (plan §3.10). Results are TRIMMED per the
    // edit-interface conventions: an edit returns ids + status, not the
    // full object the caller just wrote. Mutations that carry authorship
    // send AUTHOR — the same identity every other MCP call uses.
    case 'create_workspace': {
      const {
        name: wsName,
        leadAgentId,
        subscribe,
      } = a as {
        name: string;
        leadAgentId?: string;
        subscribe?: boolean;
      };
      const made = await (
        await attachmentsClient(http).workspaces.$post({
          json: {
            name: wsName,
            // The creating agent leads the board unless it says otherwise. A
            // board with no lead has nobody to address its asks to.
            leadAgentId: leadAgentId ?? AUTHOR.id,
          },
        })
      ).json();
      // A body with `name` and no `folderPath` is a board, never a folder bind.
      if (!('workspace' in made)) return err('the server did not return a board');
      const res = made;
      if (subscribe !== false && res.workspace?.id) {
        await watchWorkspace(res.workspace.id);
      }
      return ok({
        workspaceId: res.workspace.id,
        name: res.workspace.name,
        leadAgentId: res.workspace.leadAgentId,
        url: res.url,
      });
    }
    case 'rename_workspace': {
      const { workspaceId, name: nextName } = a as { workspaceId: string; name: string };
      const res = await (
        await onBoard().rename.$post({
          param: wsOf(workspaceId),
          json: { name: nextName, author: AUTHOR },
        })
      ).json();
      return ok({
        workspaceId,
        name: res.workspace.name,
        changed: res.changed,
        // Only present when the rename LANDED on a name another live board
        // already had. Passed through rather than swallowed: a duplicate
        // name is the failure this verb exists to prevent, and the caller
        // is the only party still in a position to fix it cheaply.
        ...(res.sameName ? { sameName: res.sameName } : {}),
      });
    }
    // Archive and un-archive stay two `case` blocks rather than one
    // fall-through, because `tool-wiring.test.ts` reads this switch as
    // SOURCE — `case 'x': {` is how it proves every advertised tool has a
    // handler, and a shared block would hide one of these two from it.
    //
    // COMPAT: `retire_workspace` is the name this had before archiving became
    // the product's word for a reversible stand-down. It is a bare label with
    // no block, so it is not a second advertised tool; it lands here and the
    // log says so once. See deprecated-aliases.ts.
    case 'retire_workspace':
    case 'archive_workspace': {
      const { workspaceId, reason } = a as { workspaceId: string; reason?: string };
      return ok(await setBoardRetired(ctx, workspaceId, true, reason));
    }
    case 'unretire_workspace': {
      const { workspaceId } = a as { workspaceId: string };
      return ok(await setBoardRetired(ctx, workspaceId, false));
    }
    case 'set_workspace_lead': {
      const { workspaceId, leadAgentId, takeover } = a as {
        workspaceId: string;
        leadAgentId?: string;
        takeover?: boolean;
      };
      // Declaring yourself is attach → subscribe → seat, and hands back the
      // backlog the attach drained. Naming somebody else is the seat alone.
      // See declare-lead.ts for why the order is load-bearing.
      const declared = await declareWorkspaceLead(
        {
          workspaceId,
          ...(leadAgentId !== undefined ? { leadAgentId } : {}),
          ...(takeover === true ? { takeover: true } : {}),
        },
        {
          http,
          watchWorkspace,
          self: AUTHOR,
          // A session without CW_AGENT_NAME is refused before any seat
          // change — as a tool error, not a warning on a success.
          identityIsShared: IDENTITY_IS_SHARED,
          runtime: 'claude-code-local',
          pluginVersion: PLUGIN_VERSION,
          processId: PROCESS_ID,
        },
      );
      return declared.isError === true ? err(String(declared.message)) : ok(declared);
    }
    case 'set_review_item_criteria': {
      // `reviewItemId` used to stand IN for the board: pass an item and the
      // tool asked the server which board judged it. That door is gone with
      // the cutover — a board is part of every address now, so the tool that
      // sets a board's setting takes the board, and `workspaceId` is required
      // like it is everywhere else. Nothing is lost that a caller cannot
      // spell: `get_workspace` names the board an item is on.
      const { criteria } = a as { criteria?: string };
      const effectiveWorkspaceId = boardIdOf(name, a);
      const res = await (
        await onBoard().settings.$put({
          param: wsOf(effectiveWorkspaceId),
          json: {
            // `null` is the route's spelling of "back to the default"; an
            // omitted or blank string means the same thing to the caller.
            reviewItemCriteria: criteria !== undefined && criteria.trim() !== '' ? criteria : null,
            author: AUTHOR,
          },
        })
      ).json();
      return ok({
        workspaceId: effectiveWorkspaceId,
        criteria: res.reviewItemCriteria.value,
        isDefault: res.reviewItemCriteria.isDefault,
      });
    }
    case 'attach_doc': {
      // `docs:attach`, not `docs`. Attaching is a custom method on the
      // collection — `docs` is the CREATE, and a create handed nothing but a
      // `docId` either refuses (400 `sourceUrl required`) or, on a board with
      // a notes home, derives a path and makes a NEW empty doc under the name
      // of the one the caller meant to file. See attach-doc-route.test.ts.
      const { workspaceId, docId } = a as { workspaceId: string; docId: string };
      const res = await (
        await onBoard()['docs:attach'].$post({ param: wsOf(workspaceId), json: { docId } })
      ).json();
      return ok({
        ok: true,
        workspaceId,
        docIds: res.workspace?.docIds ?? [],
        ...(res.url !== undefined ? { url: res.url } : {}),
      });
    }
    case 'get_workspace': {
      const { workspaceId } = a as { workspaceId: string };
      // `?format=json`: `/workspaces/<id>` is the board's PAGE as well as its
      // record now that the `/api` prefix is gone.
      const res = await (
        await onBoard().$get({ param: wsOf(workspaceId), query: { format: 'json' } })
      ).json();
      return ok({
        workspaceId: res.workspace.id,
        name: res.workspace.name,
        // How many builders this board may run, how many it is running —
        // and, once somebody has moved the cap, who, when, from what. A
        // lowered cap with no author is a mystery the lead goes looking
        // for; here it is a fact with a name on it.
        ...(res.parallelismCap !== undefined ? { parallelismCap: res.parallelismCap } : {}),
        // Absent means nobody is responsible for this board — its asks
        // have no addressee until someone attaches or takes the seat.
        leadAgentId: res.workspace.leadAgentId,
        // The board's OWN criteria for the review-item quality gate, when
        // somebody has written some; absent means the default applies.
        ...(res.workspace.reviewItemCriteria !== undefined
          ? { reviewItemCriteria: res.workspace.reviewItemCriteria }
          : {}),
        // Present only when this board has been stood down. Carried FIRST
        // in spirit even though it reads last: an agent that got this far
        // is about to decide what to work on, and a retired board's goal
        // list looks exactly like a live one's.
        ...(res.retired ? { retired: res.retired } : {}),
        goals: res.goalSummary,
      });
    }
    // The look-before-you-plan step. A READ, so no AUTHOR and no body: the
    // whole call is a query string, and the server answers with the goals
    // and plan docs that line up plus how many rows it weighed.
    //
    // `considered` is forwarded rather than dropped because it is what makes
    // an empty answer readable. `matches: []` alone cannot tell "this board
    // holds nothing like your request" from "this board holds nothing" — and
    // only the first of those means plan from scratch.
    case 'find_related_work': {
      const { workspaceId, text, docId, limit } = a as {
        workspaceId: string;
        text: string;
        docId?: string;
        limit?: number;
      };
      if (typeof text !== 'string' || text.trim().length === 0) {
        return err('text is required: the plan request in the words it was asked in.');
      }
      const res = await (
        await onBoard()['related-work'].$get({
          param: wsOf(workspaceId),
          query: {
            q: text,
            docId: typeof docId === 'string' && docId.length > 0 ? docId : undefined,
            limit: typeof limit === 'number' && Number.isFinite(limit) ? String(limit) : undefined,
          },
        })
      ).json();
      return ok({
        workspaceId,
        considered: res.considered,
        matches: res.matches,
        // Said in the reply rather than left to the caller's memory of a tool
        // description read once at session start: this verb's whole value is
        // the branch it feeds, and the branch is easy to skip.
        next:
          res.matches.length > 0
            ? 'Something already covers this. File ONE decision review item on the task — options along the lines of "Extend that plan" / "Replace it" / "New plan", each with a cost line, and the matches named as inline relative links in the detail — then WAIT for the answer.'
            : 'Nothing on this board lines up. Plan from scratch, and give the goal you create a description and a link to the doc the request came from.',
      });
    }
    case 'attach_agent': {
      const { workspaceId, agentId, runtime, capabilities, subscribe, claimSeat, backlog } = a as {
        workspaceId: string;
        agentId?: string;
        runtime?: string;
        capabilities?: string[];
        subscribe?: boolean;
        claimSeat?: boolean;
        backlog?: string;
      };
      // `backlog: 'channel'` is the relay's startup attach (relay/auto-attach.ts):
      // nobody reads its answer, so the backlog goes out as channel frames.
      const onChannel = backlog === 'channel';
      const self = agentId === undefined || agentId === AUTHOR.id;
      const res = await (
        await roster().agents.$post({
          param: wsOf(workspaceId),
          json: {
            agentId: agentId ?? AUTHOR.id,
            // Only when attaching as ITSELF: the roster row for somebody
            // else's id must not be named after this session. Undefined is
            // dropped by JSON.
            agentName: self ? AUTHOR.name : undefined,
            runtime: runtime ?? 'claude-code-local',
            capabilities,
            // What this session can actually DO is decided by the bundle it
            // loaded at launch, not by what its machine's cache holds now.
            // Reporting it is what lets the board say a merge never arrived.
            pluginVersion: PLUGIN_VERSION,
            // Same-process re-attaches must not re-hand rows still in
            // flight to this very process — see PROCESS_ID.
            processId: PROCESS_ID,
            ...(claimSeat === false ? { claimSeat: false } : {}),
          },
        })
      ).json();
      // Only when this session attached as ITSELF: the keepalive proves
      // THIS process is alive, and refreshing somebody else's attachment
      // from here would assert liveness for an agent that may be gone.
      if (agentId === undefined || agentId === AUTHOR.id) markAttached(workspaceId);
      if (subscribe !== false) await watchWorkspace(workspaceId);
      // These rows are now in this process's hands — this response is their
      // delivery — so send each receipt. Unlike queuedVoice the server did
      // NOT drain them: a row it holds until this ack is a row a crash
      // between the attach and here re-offers after the grace window,
      // instead of losing with the response body.
      if (onChannel) ctx.deliverBacklogOnChannel(workspaceId, res);
      for (const q of onChannel ? [] : (res.queuedComments ?? [])) {
        if (typeof q?.id !== 'string') continue;
        try {
          await roster()['comment-queue'][':id'].ack.$post(
            { param: { ...wsOf(workspaceId), id: encodeURIComponent(q.id) } },
            // The receipt has always carried an empty JSON body.
            { init: { body: '{}' } },
          );
        } catch {
          // Left on the queue on purpose — redelivered after the grace.
        }
      }
      return ok({
        workspaceId,
        agentId: res.attachment?.agentId ?? agentId ?? AUTHOR.id,
        // THE BOARD YOU JUST ATTACHED TO HAS BEEN STOOD DOWN. It takes no
        // new work and is not ranked; read the notice before you plan
        // anything here. First in the payload because a retired board's
        // gating, queues and untriaged list all read exactly like a live
        // board's, and by the time you reach them you have already decided
        // to work here.
        ...(res.retired ? { retired: res.retired } : {}),
        // YOU LEAD ANOTHER LIVE BOARD WITH THE SAME NAME. Two boards, one
        // name, one lead is how a session works the stale one for a night
        // and misses the goals on the live one — it happened, which is why
        // this field exists. Read both goal lists, then rename or retire
        // whichever is not the live board before doing anything else.
        ...(res.leadNameConflicts ? { leadNameConflicts: res.leadNameConflicts } : {}),
        gating: res.gating,
        // Are you the board's LEAD agent? True if you already held the seat
        // or just claimed an empty one. The lead is the addressee for
        // anything this board needs a responsible party for.
        lead: res.lead ?? false,
        untriaged: res.untriaged ?? [],
        // Voice change-requests that arrived while no agent was live
        // ("agent away — queued"): this attach is their delivery. Act on
        // each transcript, verbatim — EXCEPT for the part named by
        // `applied`, which the voice fast path already did to the board on
        // the speaker's behalf. Pick up only what the utterance asked for
        // beyond it; redoing it posts the same words twice.
        queuedVoice: onChannel ? [] : (res.queuedVoice ?? []),
        // Comments addressed to YOU that arrived while your stream was
        // down — a person (or peer) commented on a task or doc you watch or
        // lead, and nobody was listening. Read each and act on it where it
        // lives (post_reply on the thread / resolve when addressed). This
        // response is their delivery; the receipts are already sent.
        queuedComments: (onChannel ? [] : (res.queuedComments ?? [])).map((q) => ({
          docId: q.docId,
          ...(q.threadId !== undefined ? { threadId: q.threadId } : {}),
          event: q.event,
          ...(q.author !== undefined ? { author: q.author } : {}),
          text: q.text,
          ts: q.ts,
        })),
        // WHAT THIS ATTACH DID NOT GIVE YOU. A session that respawns under
        // a new name attaches successfully and comes up with no watches and
        // no seat, and the success is all it was ever told — which is how a
        // board went four and a half hours with its asks reaching nobody.
        // These three fields are that silence made readable, and `notes`
        // says in words what to do about it. Absent from an older server.
        ...(res.notes !== undefined && res.notes.length > 0 ? { notes: res.notes } : {}),
        ...(res.watching !== undefined ? { watching: res.watching } : {}),
        // The board's lead seat as it stands now, INCLUDING when somebody
        // else holds it: `stale` means its holder has stopped answering, so
        // nothing addressed to the lead is arriving.
        ...(res.seat !== undefined ? { seat: res.seat } : {}),
        // This attach TOOK the seat from a holder that was gone. Say so
        // wherever you report in — a handover is not a detail.
        ...(res.seatTakenFrom !== undefined ? { seatTakenFrom: res.seatTakenFrom } : {}),
        // WHICH SENTRY PROJECTS THIS DEPLOYMENT RAISES INTO. Alarms reach a
        // session only if that session holds the subscription, and it is
        // keyed on the session's LAUNCH path — so a session started
        // somewhere new holds nothing and is never told. Call
        // sentry_watch_project on each slug (idempotent) and check with
        // sentry_list_my_watches. Absent from an older server.
        ...(res.sentry !== undefined ? { sentry: res.sentry } : {}),
        // WHAT THIS BOARD'S PROJECT HAS MOUNTED, and what mounting does when
        // it has nothing. `note` is the part to read: a mount is a
        // filesystem walk, so .gitignore is not a privacy control. Here
        // rather than in a skill because a skill is read once, at session
        // start, and the capability went unused for exactly that reason.
        // Absent from an older server.
        ...(res.mounts !== undefined ? { mounts: res.mounts } : {}),
      });
    }
    case 'heartbeat': {
      const { workspaceId, agentId, toolCallAt } = a as {
        workspaceId: string;
        agentId?: string;
        toolCallAt?: number;
      };
      await roster().agents[':agentId'].heartbeat.$post({
        param: { ...wsOf(workspaceId), agentId: encodeURIComponent(agentId ?? AUTHOR.id) },
        // The heartbeat call is itself a tool call — stamp the work clock
        // too unless the caller reports an explicit (earlier) time.
        json: { toolCallAt: toolCallAt ?? Date.now() },
      });
      if (agentId === undefined || agentId === AUTHOR.id) markAttached(workspaceId);
      // No `state`: the answer's attachment has never carried one, so the
      // field this reply used to name was always undefined.
      return ok({ workspaceId, agentId: agentId ?? AUTHOR.id });
    }
    case 'get_unfiled_ask_count': {
      const { agent } = a as { agent?: string };
      const who = agent?.trim() || AUTHOR.name;
      const res = await lanes()['chat-audit'][':agent'].$get({
        param: { ...here(), agent: encodeURIComponent(who) },
      });
      return ok(await res.json());
    }
    case 'publish_chat_audit': {
      const { day, entries } = a as {
        day?: string;
        entries: Array<{
          agent: string;
          unfiledAsks: number;
          totalAsks?: number;
          sessionId?: string;
          note?: string;
        }>;
      };
      const res = await lanes()['chat-audit'].$post({
        param: here(),
        // An absent day is undefined, and JSON drops it.
        json: { day, auditor: AUTHOR.name, entries },
      });
      return ok(await res.json());
    }
    case 'register_dispatch': {
      const { taskId, worktreePath, reason } = a as {
        taskId: string;
        worktreePath?: string;
        reason?: string;
      };
      // `author` and `reason` ride along for the timing marker the server
      // writes off this call (`dispatch.requested`): who asked for the lane,
      // and why this row now. Neither changes what the dispatch DOES — the
      // server ignores both when deciding whether a slot is free.
      const res = await lanes().dispatches.$post({
        param: here(),
        json: {
          taskId,
          worktreePath,
          author: AUTHOR,
          reason:
            typeof reason === 'string' && reason.trim().length > 0 ? reason.trim() : undefined,
        },
      });
      return ok(await res.json());
    }
    case 'close_dispatch': {
      const { taskId } = a as { taskId: string };
      const res = await lanes().dispatches[':taskId'].$delete({
        param: { ...here(), taskId: encodeURIComponent(taskId) },
      });
      return ok(await res.json());
    }
    case 'report_dispatch': {
      const { taskId, prNumber, headCommit, checks, doneWhen } = a as {
        taskId: string;
        prNumber: unknown;
        headCommit: unknown;
        checks: unknown;
        doneWhen: unknown;
      };
      // Every field goes through unvalidated on purpose: the server owns ONE
      // definition of a usable report (`dispatch-reports.ts`), and a second
      // copy here would be the one that drifts — a builder on an older bundle
      // must hear the same refusal, in the same words, as one on this bundle.
      // `agentName` is this session's own name so the wake can say who
      // reported without the caller having to pass itself.
      const res = await lanes().dispatches[':taskId'].report.$post({
        param: { ...here(), taskId: encodeURIComponent(taskId) },
        json: { prNumber, headCommit, checks, doneWhen, agentName: AUTHOR.name, author: AUTHOR },
      });
      return ok(await res.json());
    }
    case 'set_parallelism_cap': {
      const { workspaceId, cap: rawCap } = a as { workspaceId: string; cap: unknown };
      // Refuse a bad cap here, with a sentence, rather than relaying the
      // route's 400 as a thrown status. Nothing is sent for a value that
      // could never land.
      const parsed = parseCapArg(rawCap);
      if (!parsed.ok) return err(parsed.error);
      // The same PUT the board's panel and Team Lead's REST calls use, so
      // the change is recorded through the one store method with THIS
      // agent as the actor — `author: AUTHOR`, as every write tool sends.
      const res = await (
        await onBoard()['parallelism-cap'].$put({
          param: wsOf(workspaceId),
          json: { cap: parsed.cap, author: AUTHOR },
        })
      ).json();
      return ok({
        workspaceId,
        cap: res.cap,
        isDefault: res.isDefault,
        default: res.default,
        inUse: res.inUse,
        free: res.free,
        holders: res.holders,
        lastChange: res.lastChange,
      });
    }
    case 'set_github_subscriptions': {
      const { workspaceId, subscriptions } = a as { workspaceId: string; subscriptions: unknown };
      // The route checks the list and answers a 400 naming what is wrong.
      const res = await onBoard()['github-subscriptions'].$put({
        param: wsOf(workspaceId),
        json: { subscriptions },
      });
      return ok(await res.json());
    }
    case 'set_board_embeds': {
      const { workspaceId, embeds } = a as { workspaceId: string; embeds: unknown };
      // The route checks the mapping's shape and answers a 400 naming it.
      const res = await onBoard().embeds.$put({ param: wsOf(workspaceId), json: { embeds } });
      return ok(await res.json());
    }
    // --- The repo registry: this machine's checkouts of a project ---
    //
    // Machine verbs, not board verbs, and deliberately without a
    // workspaceId: a checkout is a fact about this box, the same class as
    // `request_plugin_refresh`, and every path they carry is a host path
    // that never belongs to a workspace. The routes behind them are
    // loopback-only for that reason.
    case 'register_worktree': {
      const { path } = a as { path: string };
      return ok(await (await repos().checkouts.$post({ json: { path } })).json());
    }
    case 'list_worktrees': {
      return ok(await (await repos().$get()).json());
    }
    case 'unregister_worktree': {
      const { path } = a as { path: string };
      return ok(await (await repos().checkouts.$delete({ json: { path } })).json());
    }
    // --- Mounted project folders: this project's attachment storage ---
    //
    // Machine verbs beside the checkout ones above, and for the same reason:
    // every path they carry is a host path that belongs to no workspace, and
    // the routes behind them are loopback-only.
    case 'mount_folder': {
      const { path, privacy } = a as { path: string; privacy?: string };
      const res = await mountsClient(http).api.mounts.$post({
        json: { path, ...(privacy === undefined ? {} : { privacy }) },
      });
      return ok(await res.json());
    }
    case 'list_mounts': {
      const { path, mountId, after, limit } = a as {
        path?: string;
        mountId?: string;
        after?: string;
        limit?: number;
      };
      const mounts = mountsClient(http).api.mounts;
      // One mount's FILES, or the whole table — two answers, and which one
      // the caller wanted is said by naming a mount.
      if (mountId === undefined) {
        return ok(await (await mounts.$get({ query: { path } })).json());
      }
      const res = await mounts.files.$get({
        query: {
          // The route answers 400 without a path; the server says so, not this.
          path: path as string,
          mountId,
          after,
          limit: limit === undefined ? undefined : String(limit),
        },
      });
      return ok(await res.json());
    }
    case 'unmount_folder': {
      const { path, mountId } = a as { path: string; mountId: string };
      const res = await mountsClient(http).api.mounts.$delete({ json: { path, mountId } });
      return ok(await res.json());
    }
    case 'set_project_privacy': {
      const { path, privacy, mountId } = a as { path: string; privacy: string; mountId?: string };
      const res = await mountsClient(http).api.mounts.privacy.$put({
        json: { path, privacy, ...(mountId === undefined ? {} : { mountId }) },
      });
      return ok(await res.json());
    }
    case 'set_project_conventions': {
      const { path, conventionsPath } = a as { path: string; conventionsPath: string };
      const res = await mountsClient(http).api.mounts.conventions.$put({
        json: { path, conventionsPath },
      });
      return ok(await res.json());
    }
    case 'read_project_conventions': {
      const { path } = a as { path: string };
      const res = await mountsClient(http).api.mounts.conventions.$get({ query: { path } });
      return ok(await res.json());
    }
    case 'set_project_meetings': {
      const { path, meetingsPath, retention, gitignore } = a as {
        path: string;
        meetingsPath: string;
        retention?: string;
        gitignore?: boolean;
      };
      const res = await mountsClient(http).api.mounts.meetings.$put({
        json: {
          path,
          meetingsPath,
          retention,
          gitignore,
        },
      });
      return ok(await res.json());
    }
    case 'set_doc_title': {
      const { workspaceId, docId, title } = a as {
        workspaceId: string;
        docId: string;
        title: string;
      };
      const res = await doc().title.$put({ param: docOf(workspaceId, docId), json: { title } });
      return ok(await res.json());
    }
    case 'get_doc_metadata':
    case 'set_doc_metadata': {
      const { workspaceId, docId, fields } = a as {
        workspaceId: string;
        docId: string;
        fields?: Record<string, unknown>;
      };
      const param = docOf(workspaceId, docId);
      const res =
        name === 'get_doc_metadata'
          ? await doc().metadata.$get({ param })
          : await doc().metadata.$put({ param, json: { fields: fields ?? {} } });
      return ok(await res.json());
    }
    case 'move_doc_to_project': {
      const { workspaceId, docId, relPath } = a as {
        workspaceId: string;
        docId: string;
        relPath: string;
      };
      const res = await doc().move.$post({ param: docOf(workspaceId, docId), json: { relPath } });
      return ok(await res.json());
    }
    case 'move_doc_file': {
      const { workspaceId, docId, path, mode } = a as {
        workspaceId: string;
        docId: string;
        path: string;
        mode: string;
      };
      const res = await doc()['move-file'].$post({
        param: docOf(workspaceId, docId),
        json: { path, mode },
      });
      return ok(await res.json());
    }
    // Leaving is the server's DELETE plus this process's own half: the board's
    // stream and its keepalive. The server drops the board's watch key with
    // the row, so a restart restores neither; the unwatch here closes the
    // stream this process already holds. A row that is already gone is not
    // an error — the caller wants to be off the board, and it is.
    case 'leave_workspace': {
      const { workspaceId } = a as { workspaceId: string };
      if (typeof workspaceId !== 'string' || workspaceId.length === 0) {
        return err('workspaceId is required: the board to leave.');
      }
      let detached = true;
      try {
        await roster().agents[':agentId'].$delete({
          param: { ...wsOf(workspaceId), agentId: encodeURIComponent(AUTHOR.id) },
        });
      } catch (e) {
        if (!(e instanceof Error) || !e.message.includes(' → 404:')) throw e;
        detached = false;
      }
      markDetached(workspaceId);
      await unwatchDoc(`ws:${workspaceId}`);
      return ok({
        workspaceId,
        agentId: AUTHOR.id,
        detached,
        note: detached
          ? 'Off this board: list_agents no longer shows you, and a restart will not re-attach or re-watch it. attach_agent brings you back.'
          : 'You had no attachment here; the board stream is closed and its watch dropped all the same.',
      });
    }
    case 'read_chat_attachment': {
      const { workspaceId, fileId } = a as { workspaceId?: string; fileId?: string };
      return readChatAttachment(ctx, workspaceId, fileId);
    }
    case 'answer_voice': {
      const { workspaceId, queueId, text, written, minute, silent, more } = a as {
        workspaceId?: string;
        queueId?: string;
        text?: unknown;
        written?: unknown;
        minute?: unknown;
        silent?: unknown;
        more?: unknown;
      };
      const words = typeof text === 'string' ? text.trim() : '';
      const full = typeof written === 'string' ? written.trim() : '';
      const kept = typeof minute === 'string' ? minute.trim() : '';
      const quiet = silent === true;
      const first = more === true;
      if (!workspaceId || !queueId) return err('workspaceId and queueId are required');
      if (quiet && (words !== '' || full !== '' || kept !== ''))
        return err('silent says nothing — leave text, written and minute out');
      if (first && (quiet || kept !== ''))
        return err('more is a first reply — give it text, and the minute with the result');
      if (!quiet && words === '')
        return err('text is empty — say the answer, or pass silent: true to say nothing');
      const res = await (
        await roster()['voice-queue'][':id'].answer.$post({
          param: { ...wsOf(workspaceId), id: encodeURIComponent(queueId) },
          // An empty written or minute is sent as undefined, which JSON drops.
          json: {
            agentId: AUTHOR.id,
            text: words,
            written: full || undefined,
            minute: kept || undefined,
            silent: quiet || undefined,
            more: first || undefined,
          },
        })
      ).json();
      return ok({
        delivered: res.delivered === true,
        ...(res.delivered === true
          ? {}
          : {
              note: first
                ? 'No page is waiting. Do the work, then post the result on the task or a thread.'
                : 'No page is waiting for this answer. Post it on the task or a thread.',
            }),
      });
    }
    case 'point_at': {
      // A pointer and nothing else: whoever follows this agent is taken to
      // the place, and nothing is written there. The server checks every id
      // is on the board; its refusal comes back as an answer, not an error.
      const { workspaceId } = a as { workspaceId?: string };
      if (!workspaceId) return err('workspaceId is required');
      const place = placeOf(a);
      try {
        const res = await (
          await personClient(http).workspaces[':ws'].point.$post({
            param: wsOf(workspaceId),
            json: { agentId: AUTHOR.id, agentName: AUTHOR.name, ...place },
          })
        ).json();
        return ok({
          pointed: true,
          spot: res.spot,
          note: 'Anyone following you is taken there now. Nothing was written.',
        });
      } catch (e) {
        const refused = refusalOf(e, [400, 403, 404]);
        if (!refused) throw e;
        return ok({ pointed: false, ...refused });
      }
    }
    case 'say_in_meeting': {
      // The lead speaks into the meeting its board's chat is running. The
      // server checks that this session is the board's lead and that a
      // meeting runs; either refusal comes back as an answer, not an error.
      const { workspaceId, text } = a as { workspaceId?: string; text?: unknown };
      const words = typeof text === 'string' ? text.trim() : '';
      if (!workspaceId) return err('workspaceId is required');
      if (words === '') return err('text is empty — say the line');
      try {
        const res = await (
          await leadMeetingClient(http).workspaces[':ws']['lead-chat'].meeting.say.$post({
            param: wsOf(workspaceId),
            json: { agentId: AUTHOR.id, text: words },
          })
        ).json();
        // Held until the speaker finished, then dropped: the room moved on.
        if (res.said === false) {
          return ok({ said: false, reason: res.lapsed ?? 'lapsed', note: res.hint ?? '' });
        }
        return ok({
          said: true,
          played: res.played === true,
          ...(res.played === true
            ? {}
            : { note: 'Shown in the meeting but not played: no voice here, or a bot meeting.' }),
        });
      } catch (e) {
        const refusal = sayRefusal(String(e));
        if (!refusal) throw e;
        return ok({ said: false, ...refusal });
      }
    }
    case 'coach_moment': {
      const { goal, matched, observed, line } = a as Record<string, unknown>;
      try {
        // Sent unchecked, each field by name: the server's `checkMoment` judges them.
        const r = await (
          await agentMachineClient(http).coach.moments.$post({
            json: {
              goal: goal as number,
              matched: matched as string,
              observed: observed as string,
              line: line as string,
            },
          })
        ).json();
        return ok({ raised: true, id: r.id });
      } catch (e) {
        // The server's refusal names its reason; hand it back as an answer.
        const m = String(e).match(/→ (409|422): (.*)$/s);
        if (!m) throw e;
        const body = (() => {
          try {
            return JSON.parse(m[2] ?? '') as { error?: string; message?: string };
          } catch {
            return {};
          }
        })();
        return ok({ raised: false, reason: body.error ?? 'refused', message: body.message });
      }
    }
    case 'rank_review_item': {
      // A lead's rank for one item; the server checks by its token that the
      // caller leads the plan board, or the item's own board, and refuses
      // anyone else.
      // A field left out is left as it was, so only the ones sent are posted.
      const { key, rank, goal } = a as { key?: unknown; rank?: unknown; goal?: unknown };
      if (typeof key !== 'string' || key === '') return err('key is required');
      if (rank === undefined && goal === undefined) return err('send a rank, a goal, or both');
      if (rank !== undefined && rank !== null && typeof rank !== 'number') {
        return err('rank is a whole number from 1, or null to clear it');
      }
      if (goal !== undefined && goal !== null && typeof goal !== 'string') {
        return err('goal is a plan goal id, urgent, not-this-week or drop, or null');
      }
      try {
        const sent = await agentMachineClient(http).api['review-queue'].rank.$post({
          // Checked above; a field left out is undefined, which JSON drops.
          json: {
            agentId: AUTHOR.id,
            key,
            rank: rank as number | null | undefined,
            goal: goal as string | null | undefined,
          },
        });
        const res = (await sent.json()) as Record<string, unknown>;
        return ok({ ...res, ranked: true });
      } catch (e) {
        const m = String(e).match(/→ (400|403|404): (.*)$/s);
        if (!m) throw e;
        const body = (() => {
          try {
            return JSON.parse(m[2] ?? '') as { error?: string; message?: string };
          } catch {
            return {};
          }
        })();
        return ok({ ranked: false, reason: body.error ?? 'refused', message: body.message });
      }
    }
    case 'request_plugin_refresh': {
      // No arguments reach the process this runs — the server's argv is
      // fixed. Nothing a caller can send gets spawned.
      return ok(await (await agentMachineClient(http).api.plugin.refresh.$post()).json());
    }
    // COMPAT: `list_attachments` is the name this tool had before the agent
    // roster moved off `attachments` — the noun the glossary spends on docs,
    // mockups, previews and diffs. Same arm, and the log says so once
    // (deprecated-aliases.ts); the tool LIST advertises `list_agents` only.
    case 'list_attachments':
    case 'list_agents': {
      const { workspaceId } = a as { workspaceId: string };
      const res = await roster().agents.$get({ param: wsOf(workspaceId) });
      return ok(await res.json());
    }
  }
  return undefined;
}
