/**
 * The workspace REST block, in the order it is matched.
 *
 * Order is behaviour here, not style. These routes were written as one long
 * if-chain inside `createServer`, and the chain is walked top to bottom, so
 * a route that moves up or down can start answering a path that used to
 * reach a different one. Splitting the chain into files kept the sequence
 * exactly. Nothing in the suite asserts the ORDER on its own — the guard is
 * the per-route HTTP tests (attachments.test.ts, delete-workspace.test.ts,
 * the goal-*.test.ts family and the board-*.test.ts family), each of which
 * fails if its path starts reaching a different handler.
 *
 * FOUR entry points because the block sits in four places, not one. The task
 * routes run between the board's own routes and its goal list; five hundred
 * lines of chat-audit, plugin, push and deploy routes run between the goals
 * and the agent attachments; and the archive routes run between those and
 * the DELETE. Each entry point is called from the position its routes
 * occupied, so nothing overtakes anything.
 */
import { handleAgentConnectRoutes } from './agent-connect.ts';
import { handleDirectMessageRoutes } from './direct-messages.ts';
import { handleWorkspaceAttachments } from './workspace-attachments.ts';
import { handleWorkspaceContent } from './workspace-content.ts';
import { handleWorkspaceDelete } from './workspace-delete.ts';
import { handleWorkspaceEmbeds } from './workspace-embeds.ts';
import { handleWorkspaceGoals } from './workspace-goals.ts';
import { handleWorkspaceHome } from './workspace-home.ts';
import { handleWorkspaceKeepMoving } from './workspace-keep-moving.ts';
import { handleWorkspaceLeadChat } from './workspace-lead-chat.ts';
import { handleWorkspaceManifest } from './workspace-manifest.ts';
import { handleWorkspaceMembers } from './workspace-members.ts';
import { handleWorkspaceNext } from './workspace-next.ts';
import { handleWorkspacePoint } from './workspace-point.ts';
import { handleWorkspaceRelated } from './workspace-related.ts';
import type {
  WorkspaceDeleteRequest,
  WorkspaceRouteRequest,
  WorkspaceRoutesContext,
} from './workspace-routes-context.ts';
import { handleWorkspaceSettings } from './workspace-settings.ts';
import { handleWorkspaceCreateRead } from './workspaces-create-read.ts';

export type {
  MeetingHomeResolution,
  WorkspaceDeleteRequest,
  WorkspaceRouteRequest,
  WorkspaceRoutesContext,
} from './workspace-routes-context.ts';

/**
 * The board's own routes, tried in source order. `undefined` means none of
 * them matched and the caller's chain continues.
 */
export async function handleWorkspaceRoutes(
  ctx: WorkspaceRoutesContext,
  rq: WorkspaceRouteRequest,
): Promise<Response | undefined> {
  return (
    (await handleWorkspaceCreateRead(ctx, rq)) ??
    (await handleWorkspaceHome(ctx, rq)) ??
    // The board's own web-app manifest. Anchored on its one filename, so
    // its position carries no behaviour.
    handleWorkspaceManifest(ctx, rq) ??
    // The keep-moving verdicts. Anchored on its one path segment; position
    // carries no behaviour.
    handleWorkspaceKeepMoving(ctx, rq) ??
    // The board's chat with its lead. Anchored on its one `lead-chat`
    // segment; position carries no behaviour.
    (await handleWorkspaceLeadChat(ctx, rq)) ??
    // One person's messages to another on this board. Anchored on its one
    // `me/dm` path; position carries no behaviour.
    (await handleDirectMessageRoutes(ctx.directMessages, rq)) ??
    // A member's own agent. Anchored on `me/agent-connect` and
    // `agent-connections`; position carries no behaviour.
    (await handleAgentConnectRoutes(ctx.agentConnect, rq)) ??
    // An agent's pointer. Anchored on its one `point` segment; position
    // carries no behaviour.
    (await handleWorkspacePoint(ctx, rq)) ??
    (await handleWorkspaceNext(ctx, rq)) ??
    // Reads the board's goals and plan docs to answer "is somebody already
    // planning this". Above the settings block only because that is where it
    // was added; its path matches nothing else, anchored like every regex
    // here, so its position carries no behaviour.
    (await handleWorkspaceRelated(ctx, rq)) ??
    (await handleWorkspaceSettings(ctx, rq)) ??
    // The embed mapping. Anchored on its own `embeds` segment; position
    // carries no behaviour.
    (await handleWorkspaceEmbeds(ctx, rq)) ??
    // Who has access to this board, and at what level. Anchored on its own
    // `members` segment, which nothing else here matches, so its position
    // carries no behaviour — it sits beside the settings because that is the
    // panel it is read from.
    (await handleWorkspaceMembers(ctx, rq)) ??
    (await handleWorkspaceContent(ctx, rq))
  );
}

/** The band archive/restore pair and the ordered goal list, below the tasks. */
export async function handleWorkspaceGoalRoutes(
  ctx: WorkspaceRoutesContext,
  rq: WorkspaceRouteRequest,
): Promise<Response | undefined> {
  return await handleWorkspaceGoals(ctx, rq);
}

/** Which agents are attached to a board, and the receipts that clear them. */
export async function handleWorkspaceAttachmentRoutes(
  ctx: WorkspaceRoutesContext,
  rq: WorkspaceRouteRequest,
): Promise<Response | undefined> {
  return await handleWorkspaceAttachments(ctx, rq);
}

/** The board delete, which sits below the review and doc archive routes. */
export async function handleWorkspaceDeleteRoute(
  ctx: WorkspaceRoutesContext,
  rq: WorkspaceDeleteRequest,
): Promise<Response | undefined> {
  return await handleWorkspaceDelete(ctx, rq);
}
